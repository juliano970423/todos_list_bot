// email_digest.js - 郵件摘要功能
// 設計原則:
// 1. 信箱連線參數 100% 來自 EMAIL_ACCOUNTS (JSON secret) 或扁平設定 (POP3_*)，程式不綁服務商
// 2. 目前支援 POP3；IMAP 保留插槽（於 POP3_EMAIL fetch 分派處加一個 case 即可）
// 3. 送 AI 前內容先去識別化，生成後再複掃一次
// 4. 發現「待辦型」任務自動加入天天待辦清單（報名型只摘要）
// 5. 郵件摘要呼叫強模型 (預設 openai/gpt-6-luna)；一般一句話辨識維持輕量 openai-fast
import * as chrono from "chrono-node";
import { fetchMail, buildRedactor } from "./pop3.js";
import { addTodosBatch, getEmailState, saveEmailState, setEmailBacklog, markDigestAttempt, markDigestAlert, startDigestRun, finishDigestRun, finalizeStaleDigestRuns, getRecentDigestRuns, getRecentBotEvents, requestDigestNow, rearmDigestRequest, consumeForceRequest, clearPendingDigest, saveEmailBaseline, claimDigestLease, releaseDigestLease } from "./db.js";
import { getNowTaipei, localDateToUtcTs, formatDateTimeSmart, formatDateSmart } from "./time.js";
import { callAI } from "./ai.js";
import { parseAITimeExpression } from "./router.js";

const MAX_DIGEST_MAILS = 25;
// 每輪實際處理上限：批次小 → 每次 cron 執行都遠低於 Worker 限制，剩的由下一輪接手
const DEFAULT_DIGEST_BATCH = 5;
// 歷史基準：累積未處理超過門檻時，只保留最新 N 封（預設涵蓋上週五至今 <50 封的範圍）
const DEFAULT_HISTORY_KEEP = 50;
const DEFAULT_BASELINE_TRIGGER = 100;
// 手動佇列的節奏：2 分鐘一輪（cron 週期），比自動的 5 分鐘積極，但仍在友善範圍
const FORCE_GAP_SEC = 90;
// 跨 isolate 租約（> 最壞單輪時間）
const DIGEST_LEASE_SEC = 300;
const LOOKBACK_HOURS_FIRST = 48;
const MAX_MAIL_TEXT = 8000;   // 送 AI 的單信內文上限（抓整信，不再只給片段）
const AI_PARALLEL = 5;        // 一信一呼叫的並行批次大小
const MAX_MSG_CHARS = 3860;

// 每輪處理封數（EMAIL_BATCH 可覆寫；不得超過信箱設定的 max_mails）
export function digestBatchSize(env, mb) {
  const envN = parseInt(env?.EMAIL_BATCH ?? "", 10);
  const want = Number.isFinite(envN) && envN > 0 ? envN : DEFAULT_DIGEST_BATCH;
  const cap = Number(mb?.maxMails) > 0 ? Number(mb.maxMails) : MAX_DIGEST_MAILS;
  return Math.max(1, Math.min(want, cap));
}

// 歷史基準設定（EMAIL_HISTORY_KEEP / EMAIL_BASELINE_TRIGGER 可覆寫）
export function digestBaselineConfig(env) {
  const keep = parseInt(env?.EMAIL_HISTORY_KEEP ?? "", 10);
  const trigger = parseInt(env?.EMAIL_BASELINE_TRIGGER ?? "", 10);
  return {
    keepNewest: Number.isFinite(keep) && keep > 0 ? keep : DEFAULT_HISTORY_KEEP,
    baselineTrigger: Number.isFinite(trigger) && trigger > 0 ? trigger : DEFAULT_BASELINE_TRIGGER,
  };
}

const CATEGORY_EMOJI = {
  "課程": "📚",
  "作業/考試": "📝",
  "行政/系統": "🏛️",
  "社團/活動": "🎪",
  "財務/繳費": "💰",
  "其他": "📌",
};

function esc(s) { return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;"); }
function maskUser(u) { const s = String(u || ""); return s.length <= 2 ? "***" : s.slice(0, 2) + "***"; }

function taipeiTodayStr() {
  return getNowTaipei().toISOString().slice(0, 10);
}

// ============== 信箱設定 (全上游: env/secrets) ==============
export function getMailboxes(env, fallbackChatId = null) {
  let list = [];
  const raw = env.EMAIL_ACCOUNTS;
  if (raw) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const a of arr) {
          if (!a || !a.host || !a.user) continue;
          const name = String(a.name || (maskUser(a.user) + "@" + String(a.host)));
          list.push({
            key: String(a.name || name),
            name,
            protocol: String(a.protocol || "pop3").toLowerCase(),
            host: String(a.host),
            port: parseInt(a.port || 995),
            mode: String(a.mode || "tls").toLowerCase(),
            user: String(a.user),
            pass: String(a.pass || ""),
            chatId: a.chat_id ? String(a.chat_id) : (fallbackChatId || null),
            lookbackHours: a.lookback_hours != null ? parseFloat(a.lookback_hours) : LOOKBACK_HOURS_FIRST,
            maxMails: a.max_mails != null ? parseInt(a.max_mails) : MAX_DIGEST_MAILS,
            redact: Array.isArray(a.redact_patterns) ? a.redact_patterns.map(String) : [],
            emailModel: String(a.email_model || env.EMAIL_AI_MODEL || "openai/gpt-6-luna"),
            enabled: a.enabled !== false,
          });
        }
      }
    } catch (e) {
      console.error("[email_digest] EMAIL_ACCOUNTS 解析失敗:", e.message);
    }
  }
  // 扁平設定 fallback (最少只要 POP3_HOST/POP3_USER/POP3_PASS 三個 secret 就能動)
  if (!list.length && env.POP3_HOST && env.POP3_USER) {
    list.push({
      key: "default",
      name: env.POP3_LABEL || "學校信箱",
      protocol: String(env.POP3_PROTOCOL || "pop3").toLowerCase(),
      host: env.POP3_HOST,
      port: parseInt(env.POP3_PORT || 995),
      mode: String(env.POP3_TLS || "tls").toLowerCase(),
      user: env.POP3_USER,
      pass: env.POP3_PASS || "",
      chatId: fallbackChatId,
      lookbackHours: parseFloat(env.POP3_LOOKBACK_HOURS || LOOKBACK_HOURS_FIRST),
      maxMails: parseInt(env.EMAIL_MAX_MAILS || MAX_DIGEST_MAILS),
      redact: [],
      emailModel: env.EMAIL_AI_MODEL || "openai/gpt-6-luna",
      enabled: true,
    });
  }
  // 目前僅支援 pop3；imap 配置先保留在 EMAIL_ACCOUNTS 裡（未來擴充不需要改設定格式）
  return list.filter((m) => m.enabled && m.protocol === "pop3");
}

// ============== AI 摘要 prompt（一信一呼叫） ==============

// 主旨清理：展開折行、壓縮空白、去 [Image N] 佔位
//（信件 header 折行常把單字切斷，如 "Progra\r\nmming" → 原樣顯示變 "Progra mming"）
export function cleanSubject(s) {
  return String(s || "")
    .replace(/\[Image\s*\d+\]/gi, "")
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildMailPrompt(mail, idx, total, nowStr) {
  return `
# SYSTEM ROLE: Email digest assistant (Traditional Chinese output)
# CURRENT TIME (Taipei, UTC+8): ${nowStr}
# 你這次只處理第 ${idx}/${total} 封信，專注把這封讀完整。

# 信件內容:
寄件者: ${mail.from}
主旨: ${mail.subject}
時間: ${mail.sent}
內文:
"""
${mail.text}
"""

# 輸出欄位:
1. category: 只能選一個："課程", "作業/考試", "行政/系統", "社團/活動", "財務/繳費", "其他"
2. title: 繁中短標題 ≤16 字（例：「程設作業8發布」「註冊費繳納通知」），不要照抄英文主旨
3. summary: 繁中 1 句 ≤40 字。把內文裡所有「截止/期限/due/以前/前繳交/必須於…前/last date」的日期時間逐段掃過，
   有期限就必須明確寫出（例：「11/24(二) 08:00 前繳交程式作業」）。學生只看摘要就要知道幾號前要做完。不得發明信中沒有的資訊。
4. should_todo: 布林值。
   - true = 「待辦型」：不需要報名/出席，只要在某時間前「主動完成某動作」（繳作業/報告、繳費、回填表單、領文件、體檢…）。
   - false = 「報名型/參考型」：要先報名才生效的活動講座、純宣導、純參考公告。
   判斷不確定 → false（寧可只摘要不自動加待辦）。
5. deadline: 要主動完成的期限。should_todo=true 時原則上必填——把內文裡出現的每一個日期時間都檢查一遍，
   取與「要完成的動作」綁定的那個（多個時取最終截止）。格式例："2026-11-24 08:00"、"Friday 23:59"、"tomorrow"。
   硬規則：內文若出現「截止日期／截止時間／繳交期限／Due date／deadline」任一字樣，
   必須提取緊接其後的日期時間填入 deadline，此情況下 summary 必須寫出該日期，
   禁止輸出「期限未見於文字內容」。
   只有整封信真的完全找不到任何期限資訊才允許 null，此時 summary 結尾寫「期限未見於文字內容（可能在圖片或附件）」。
   禁止捏造：期限必須真的出現在信件內容中。
6. task_hint: 只在 should_todo=true 且能一句話明確敘述時寫（繁中、≤25字、動賓結構、不含時間詞，例："繳交程式作業"）。否則 null。

# OUTPUT FORMAT (JSON Only，不要 markdown 圍籬):
{"category":"作業/考試","title":"...","summary":"...","should_todo":true,"deadline":"2026-11-24 08:00","task_hint":"繳交程式作業"}`;
}

// deadline 文字 → { ts, allDay }
export function parseDeadlineText(text, refClockLocal) {
  if (!text || typeof text !== "string") return null;
  const s = text.trim();
  if (!s) return null;
  let d = null;
  try { d = parseAITimeExpression(s, refClockLocal); } catch { d = null; }
  if (!d) { try { const c = chrono.parse(s, refClockLocal); d = c.length ? c[0].date() : null; } catch { d = null; } }
  if (!d || isNaN(d.getTime())) return null;
  const hasTime = /\d{1,2}:\d{2}/.test(s);
  if (!hasTime) {
    d.setHours(23, 59, 0, 0);
    return { ts: localDateToUtcTs(d), allDay: 1 };
  }
  return { ts: localDateToUtcTs(d), allDay: 0 };
}

// ============== 摘要後 items ==============

export async function buildDigestItems(env, mails, aiDigest, redactor, nowTs) {
  const refClock = getNowTaipei();
  let existing = [];
  try {
    const { results } = await env.DB.prepare(
      "SELECT task, remind_at FROM todos WHERE status IN (0, 2) AND remind_at > 0 ORDER BY remind_at DESC LIMIT 500"
    ).all();
    existing = results || [];
  } catch {}

  const items = [];
  for (let i = 0; i < aiDigest.length; i++) {
    const row = aiDigest[i] || {};
    let mailIdx = i;
    const idNum = parseInt(String(row.id || "").replace(/\D/g, ""), 10) - 1;
    if (Number.isInteger(idNum) && idNum >= 0 && idNum < mails.length) mailIdx = idNum;
    const mail = mails[mailIdx];
    if (!mail) continue;
    if (!row.category && !row.summary && !row.deadline && !row.task_hint) continue;

    // AI 輸出的內容再過一次去識別化（AI 重寫進來的文字）
    const summary = redactor(String(row.summary || "")).slice(0, 120);
    const hint = row.task_hint ? redactor(String(row.task_hint)).slice(0, 60) : "";
    // 報名型/參考型 (should_todo=false) 一律只摘要，不自動加待辦
    const shouldTodo = row.should_todo === undefined ? true : !!row.should_todo;
    const dl = row.deadline ? parseDeadlineText(String(row.deadline), refClock) : null;

    const item = {
      mailId: String(mailIdx + 1).padStart(3, "0"),
      category: CATEGORY_EMOJI[row.category] ? String(row.category) : "其他",
      title: redactor(String(row.title || "")).slice(0, 24),
      summary: summary || "(無摘要)",
      subject: mail.subject || "",
      from: mail.from || "",
      sent: mail.sent || "",
      deadlineText: row.deadline ? String(row.deadline) : null,
      shouldTodo,
      task: null,
      remindAt: -1,
      cronRule: null,
      allDay: 0,
      valid: false,
    };
    // 自動加入條件：待辦型 + 有明確期限 + 有明確行動句 + 未來合理時間 + 不與既有重複
    if (dl && dl.ts > nowTs - 3600 && shouldTodo && hint) {
      item.task = hint.trim();
      item.remindAt = dl.ts;
      item.allDay = dl.allDay;
      const dup = existing.some((t) => t.task === item.task && Number(t.remind_at) === item.remindAt);
      if (item.task && !dup) item.valid = true;
    } else if (dl) {
      // 報名型/參考型但有期限 → 保留期限顯示做摘要用途
      item.deadlineTs = dl.ts;
      item.deadlineAllDay = dl.allDay;
    }
    items.push(item);
  }
  return items;
}

// ============== 訊息渲染 ==============

// 分類權重：有期限的條目之間，作業/考試 永遠排在 行政/系統 前面（使用者指定）
const CATEGORY_ORDER = { "作業/考試": 0, "課程": 1, "財務/繳費": 2, "社團/活動": 3, "行政/系統": 4, "其他": 5 };
const catRank = (c) => (CATEGORY_ORDER[c] !== undefined ? CATEGORY_ORDER[c] : 5);

export function renderDigestMessage(mailboxName, todayStr, items) {
  // 排序：有期限的排前面（無期限墊後）→ 同為有期限時依分類權重（作業/考試優先）
  // → 同分類內依期限時間 → 最後照原順序。分組標題跟著第一個條目出現，組間順序因此固定。
  const deadlineTs = (it) => (it.valid && it.remindAt > 0 ? it.remindAt : (it.deadlineTs > 0 ? it.deadlineTs : 0));
  const sorted = items.map((it, idx) => ({ it, idx })).sort((a, b) => {
    const da = deadlineTs(a.it), db = deadlineTs(b.it);
    const ha = da > 0 ? 0 : 1, hb = db > 0 ? 0 : 1; // 有期限在前、無期限墊後
    if (ha !== hb) return ha - hb;
    const ra = catRank(a.it.category), rb = catRank(b.it.category);
    if (ra !== rb) return ra - rb;
    if (da > 0 && db > 0 && da !== db) return da - db;
    return a.idx - b.idx;
  }).map((x) => x.it);
  const catTotal = new Map();
  for (const it of sorted) catTotal.set(it.category, (catTotal.get(it.category) || 0) + 1);
  let msg = `📬 <b>${esc(mailboxName)} ・ Email 摘要</b>\n🗓 ${esc(todayStr)} ・ ${items.length} 封\n`;
  let n = 0;
  let lastCat = null;
  for (const it of sorted) {
    // 分類「首次出現」或「中斷後再現」都要開標題：同分類的有期限/無期限條目
    // 會被排進不同區塊，不重開標題會黏到別組下面
    if (it.category !== lastCat) {
      lastCat = it.category;
      const emoji = CATEGORY_EMOJI[it.category] || "📌";
      msg += `\n${emoji} <b>${esc(it.category)} (${catTotal.get(it.category)})</b>\n`;
    }
    n++;
      const title = it.title || cleanSubject(it.subject) || "(無主旨)";
      msg += `${n}. <b>${esc(title)}</b>\n`;
      msg += `   ${esc(it.summary)}\n`;
      msg += `   ✉ ${esc(it.from || "")}${it.sent ? " · " + esc(it.sent) : ""}\n`;
      if (it.valid && it.remindAt > 0 && it.added !== false) {
        const timeStr = it.allDay ? `${formatDateSmart(it.remindAt)} (全天)` : formatDateTimeSmart(it.remindAt);
        msg += `   ✅ 已自動加入待辦：<b>${esc(it.task)}</b>\n`;
        msg += `      到期：${esc(timeStr)}\n`;
      } else if (it.valid && it.remindAt > 0) {
        const timeStr = it.allDay ? `${formatDateSmart(it.remindAt)} (全天)` : formatDateTimeSmart(it.remindAt);
        msg += `   ⚠️ 待辦加入失敗：<b>${esc(it.task)}</b>\n`;
        msg += `      到期：${esc(timeStr)}\n`;
      } else if (it.deadlineText) {
        const tag = it.shouldTodo === false ? "報名/參考型，僅摘要" : "無法轉待辦，僅摘要";
        msg += `   ⏰ 期限：<b>${esc(it.deadlineText)}</b>（${tag}）\n`;
      }
  }
  // 安全截斷：只能整行切，避免把 <b>...</b> 切一半導致 Telegram 400
  if (msg.length > MAX_MSG_CHARS) {
    let out = "", cut = false;
    for (const line of msg.split("\n")) {
      if (out.length + line.length + 1 > MAX_MSG_CHARS) { cut = true; break; }
      out += (out ? "\n" : "") + line;
    }
    msg = out + (cut ? "\n…（以下略）" : "");
  }
  return msg;
}

// 內文解不出文字的信（純圖片/附件/解碼失敗）分流：不進 AI，合併成一行提示
// 回傳 { content, blank, note } — note 為空時表示沒有空白信
export function splitBlankMails(mails) {
  const content = mails.filter((m) => !m.bodyEmpty);
  const blank = mails.filter((m) => m.bodyEmpty);
  const note = blank.length
    ? `\n\n⚠️ ${blank.length} 封內文為空（可能只有圖片/附件）：` +
      blank.map((m) => esc(cleanSubject(m.subject) || "(無主旨)")).join("、")
    : "";
  return { content, blank, note };
}

// ============== 單一信箱流程 ==============

const STAGE_LABEL = {
  greeting: "伺服器連線成功但問候語異常",
  user: "使用者名稱被拒",
  pass: "驗證失敗（帳號或密碼）",
  stat: "STAT 失敗",
  session: "連線中斷或協定錯誤",
  cancelled: "執行被執行環境中止",
};

// 佔位訊息 edit：HTML 失敗退純文字；訊息被刪/過期回 false，由呼叫端改送新訊息
async function tryEditDigestMessage(api, chatId, messageId, text) {
  try {
    await api.editMessageText(chatId, messageId, text, { parse_mode: "HTML" });
    return true;
  } catch {}
  try {
    await api.editMessageText(chatId, messageId, String(text).replace(/<[^>]+>/g, ""));
    return true;
  } catch {}
  return false;
}

// 手動請求失敗的收尾：佔位訊息改成失敗原因並清掉 pending，避免使用者一直等一則不會動的訊息
async function editPendingDigest(env, api, mb, state, text) {
  const chatId = String(state?.pendingChatId || "");
  const messageId = Number(state?.pendingMessageId) || 0;
  if (!api || !chatId || !messageId) return false;
  const ok = await tryEditDigestMessage(api, chatId, messageId, text);
  if (ok) await clearPendingDigest(env, mb.key);
  return ok;
}

// 重試/續跑節流：至少間隔 5 分鐘（對學校伺服器友善，避免看起來像攻擊）
const RETRY_GAP_SEC = 300;
// 超過 10 分鐘還沒收尾 = 被 CPU/逾時殺掉
const STALE_RUN_SEC = 600;

// 三波嘗試（台北時間）：09:00-09:04、09:30-09:34、10:30-10:34。
// 搭配 5 分鐘節流，每天最多 3 次；backlog>0 時不受此限（每 5 分鐘續跑直到消化完）。
export function isDigestWave(h, m) {
  return (h === 9 && m < 4) || (h === 9 && m >= 28 && m < 34) || (h === 10 && m >= 28 && m < 34);
}

// 失敗通知：每信箱每天最多一次（不洗版），但絕不靜默
async function notifyDigestFailure(env, api, target, mb, stage, error, today) {
  try {
    const st = await getEmailState(env, mb.key);
    if (st.lastAlertDate === today) return;
    if (!target || !api) return;
    const detail = String(error?.message || error || "").slice(0, 160);
    const label = STAGE_LABEL[stage] || stage || "未知錯誤";
    await api.sendMessage(target,
      `⚠️ <b>${esc(mb.name)}</b> 今日摘要失敗喵\n` +
      `階段：${esc(label)}\n` +
      `原因：<code>${esc(detail)}</code>\n` +
      `最後成功：${esc(st.lastDigestDate || "還沒成功過")}\n` +
      `系統會自動重試；也可以手動 /email_now`,
      { parse_mode: "HTML" });
    await markDigestAlert(env, mb.key, today);
  } catch (e) {
    console.error(`[email_digest][${mb.key}] 失敗通知送不出去:`, e?.message || e);
  }
}

async function processOneMailbox(api, env, mb, { force = false, log = () => {} } = {}) {
  const state = await getEmailState(env, mb.key);
  const today = taipeiTodayStr();
  const nowTs = Math.floor(Date.now() / 1000);
  const nowTaipei = getNowTaipei();
  const target = mb.chatId || env.DIGEST_CHAT_ID || null;
  const backlog = Number(state.backlog) || 0;
  const isFirstRun = state.processed.length === 0 && (state.baseline || []).length === 0;
  const sinceTs = isFirstRun ? nowTs - Math.round(mb.lookbackHours * 3600) : null;
  // 手動請求可能來自另一個 isolate（webhook 只寫 DB 旗標），所以不能只看參數
  const requested = Number(state.forceRequestedAt) > 0;
  const forced = force || requested;
  // 歷史基準的信視為已處理（不下载、不呼叫 AI）
  const knownUids = new Set([...state.processed, ...(state.baseline || [])]);

  // 排程節流：backlog>0 時續跑（每 5 分鐘），否則只在三波內且今天還沒成功過
  if (forced) {
    if (nowTs - (Number(state.lastAttemptAt) || 0) < FORCE_GAP_SEC) {
      log(`[${mb.key}] 手動佇列剛跑過（<${FORCE_GAP_SEC}s），跳過`);
      return { key: mb.key, name: mb.name, skipped: true, count: 0 };
    }
  } else {
    const h = nowTaipei.getUTCHours();
    const m = nowTaipei.getUTCMinutes();
    const want = backlog > 0 ? true : (state.lastDigestDate !== today && isDigestWave(h, m));
    if (!want) return { key: mb.key, name: mb.name, skipped: true, count: 0 };
    if (nowTs - (Number(state.lastAttemptAt) || 0) < RETRY_GAP_SEC) {
      log(`[${mb.key}] 距上次嘗試未滿 5 分鐘，跳過`);
      return { key: mb.key, name: mb.name, skipped: true, count: 0 };
    }
  }

  log(`[${mb.key}] processed=${state.processed.length} lastDate=${state.lastDigestDate} backlog=${backlog} firstRun=${isFirstRun} requested=${requested}`);

  if (!target) {
    log(`[${mb.key}] 沒有 chat 目標（DB 沒有任何 user_id，也沒設 DIGEST_CHAT_ID）`);
    return { key: mb.key, name: mb.name, skipped: true, count: 0 };
  }

  // 跨 isolate 租約：cron tick 與手動請求同時醒來時，只有一個能真的抓信
  if (!(await claimDigestLease(env, mb.key, nowTs, DIGEST_LEASE_SEC))) {
    log(`[${mb.key}] 另一個執行持有租約，跳過`);
    return { key: mb.key, name: mb.name, skipped: true, count: 0 };
  }

  try {
    if (requested) await consumeForceRequest(env, mb.key);
    await markDigestAttempt(env, mb.key, nowTs);

    // 上一輪若被 CPU/逾時殺掉（ended_at=NULL）→ 收尾並通知（不會靜默）
    const stale = await finalizeStaleDigestRuns(env, mb.key, nowTs - STALE_RUN_SEC);
    if (stale > 0) {
      await notifyDigestFailure(env, api, target, mb, "killed", "上一輪執行未收尾（CPU/逾時）", today);
    }

    const runId = await startDigestRun(env, mb.key, today, nowTs);
    try {
      return await processMailboxInner(api, env, mb, { log, sinceTs, knownUids, target, state, today, nowTs, runId, requested });
    } catch (e) {
      await finishDigestRun(env, runId, { ok: false, stage: "exception", error: String(e?.message || e) });
      await notifyDigestFailure(env, api, target, mb, "exception", e, today);
      if (requested) {
        await editPendingDigest(env, api, mb, state,
          `❌ <b>${esc(mb.name)}</b> 摘要流程異常喵\n<code>${esc(String(e?.message || e).slice(0, 120))}</code>\n可以再打 /email_now 重試`);
      }
      console.error(`[email_digest][${mb.key}] 摘要例外:`, e);
      return { key: mb.key, name: mb.name, skipped: false, ok: false, stage: "exception", error: String(e?.message || e) };
    }
  } finally {
    // 無論成功/失敗/例外都要放掉租約，否則要等 5 分鐘過期
    await releaseDigestLease(env, mb.key);
  }
}

async function processMailboxInner(api, env, mb, { log, sinceTs, knownUids, target, state, today, nowTs, runId, requested = false }) {
  const batchSize = digestBatchSize(env, mb);
  const { keepNewest, baselineTrigger } = digestBaselineConfig(env);
  const t0 = Date.now();
  const res = await fetchMail(mb, {
    knownUids, sinceTs, maxCount: batchSize, full: true,
    firstRun: state.processed.length === 0 && (state.baseline || []).length === 0,
    keepNewest, baselineTrigger,
  });
  const fetchMs = Date.now() - t0;
  if (!res.ok) {
    const stageMsg = STAGE_LABEL[res.stage] || res.stage || "未知錯誤";
    await finishDigestRun(env, runId, { ok: false, stage: res.stage || "fetch", error: res.error, detail: JSON.stringify({ fetch_ms: fetchMs, batch: batchSize }) });
    await notifyDigestFailure(env, api, target, mb, res.stage || "fetch", `${stageMsg}｜${res.error || ""}`, today);
    if (requested) {
      await editPendingDigest(env, api, mb, state,
        `❌ <b>${esc(mb.name)}</b> 摘要失敗喵（${esc(stageMsg)}）\n<code>${esc(String(res.error || "").slice(0, 120))}</code>\n稍後自動重試，也可以再打 /email_now`);
    }
    return { key: mb.key, name: mb.name, skipped: false, ok: false, stage: res.stage, error: String(res.error || "") };
  }

  // 歷史基準：太舊的信一次標記（不下载、不呼叫 AI），只通知一次
  if (Array.isArray(res.baselineUids) && res.baselineUids.length) {
    const merged = Array.from(new Set([...(state.baseline || []), ...res.baselineUids]));
    await saveEmailBaseline(env, mb.key, merged, nowTs);
    log(`[${mb.key}] 歷史基準：新增 ${res.baselineUids.length} 封（累計 ${merged.length}）`);
    if (target && api) {
      try {
        await api.sendMessage(target,
          `🗂 <b>${esc(mb.name)}</b> 歷史基準已建立喵\n` +
          `較舊的 ${res.baselineUids.length} 封已標記為歷史（不列入摘要，仍留在信箱）。\n` +
          `接下來只補最新 ${keepNewest} 封，之後的新信一封都不漏。`,
          { parse_mode: "HTML" });
      } catch (e) {
        console.error(`[email_digest][${mb.key}] 歷史基準通知失敗:`, e?.message || e);
      }
    }
  }

  const remaining = Number(res.remaining) || 0;

  if (!res.mails.length) {
    // 首次回看若時間窗內沒有信，把目前信箱的 UID 全部記為已處理，避免每次都被當成 firstRun
    const mark = (state.processed.length === 0 && Array.isArray(res.uids)) ? res.uids : [...knownUids];
    await saveEmailState(env, mb.key, mark, today);
    await setEmailBacklog(env, mb.key, 0);
    // 手動請求要有回音：把佔位訊息更新成「沒有新信」，不然使用者會一直等
    if (requested) {
      await editPendingDigest(env, api, mb, state,
        `📭 <b>${esc(mb.name)}</b> 沒有新信喵～\n🗓 ${esc(today)}\n（若剛才有信，可能已經在上一輪處理過了）`);
      await clearPendingDigest(env, mb.key);
    }
    await finishDigestRun(env, runId, { ok: true, mails: 0, items: 0, detail: JSON.stringify({ fetch_ms: fetchMs, batch: 0, remaining: 0 }) });
    return { key: mb.key, name: mb.name, skipped: false, ok: true, count: 0, remaining: 0 };
  }

  // 去識別化: 全域 REDACT_PATTERNS (換行分隔) + 信箱設定內的 patterns
  const extraPatterns = [
    ...(env.REDACT_PATTERNS ? String(env.REDACT_PATTERNS).split(/\r?\n/) : []),
    ...mb.redact,
  ];
  const redactor = buildRedactor(extraPatterns);

  // 內文解不出文字的信（純圖片/附件/解碼失敗）不進 AI：合併成一行提示，省下 N 次呼叫，
  // 也避免摘要被「空白郵件/空白信件」這類垃圾條目佔滿
  const { content: contentMails, blank: blankMails, note: blankNote } = splitBlankMails(res.mails);

  const aiMails = contentMails.map((m) => ({
    from: redactor(m.from),
    subject: redactor(cleanSubject(m.subject)),
    sent: m.ts ? new Date(m.ts * 1000).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).replace(/\//g, "-") : "",
    text: redactor(m.text || "").slice(0, MAX_MAIL_TEXT),
  }));

  const nowStr = new Date(nowTs * 1000).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false }).replace(/\//g, "-");

  // 一信一呼叫（AI_PARALLEL 封一批並行）：每封信拿到完整內文與完整注意力，
  // 單封失敗只影響該封（標記 AI 摘要失敗），不再像舊版 25 封擠一個 prompt 集體降質
  const rows = new Array(aiMails.length).fill(null);
  const tAi = Date.now();
  for (let i = 0; i < aiMails.length; i += AI_PARALLEL) {
    const chunk = aiMails.slice(i, i + AI_PARALLEL);
    const settled = await Promise.allSettled(chunk.map((m, j) =>
      callAI(env, buildMailPrompt(m, i + j + 1, aiMails.length, nowStr), { model: mb.emailModel })
    ));
    settled.forEach((r, j) => {
      const idx = i + j;
      if (r.status === "fulfilled" && r.value?.json && typeof r.value.json === "object") {
        rows[idx] = { id: String(idx + 1).padStart(3, "0"), ...r.value.json };
      } else {
        const reason = r.status === "rejected" ? (r.reason?.message || String(r.reason || "")) : "無 JSON 回覆";
        console.error(`[email_digest][${mb.key}] 信件#${idx + 1} AI 失敗: ${reason}`);
      }
    });
  }
  const aiJson = rows.filter(Boolean);
  const failedCount = rows.length - aiJson.length;
  const aiMs = Date.now() - tAi;

  const items = aiJson.length ? await buildDigestItems(env, contentMails, aiJson, redactor, nowTs) : [];

  // 先把待辦寫進 DB，再渲染訊息 — 這樣訊息裡的 ✅ 才反映真實結果
  // addTodosBatch 冪等：重跑同一批（上次被砍在存 UID 之前）不會長出重複待辦
  const validItems = items.filter((i) => i.valid);
  let addErrMsg = null;
  let addedCount = 0;
  if (validItems.length) {
    try {
      addedCount = await addTodosBatch(env, String(target), validItems.map((v) => ({ task: v.task, remindAt: v.remindAt, cronRule: null, allDay: v.allDay })));
      validItems.forEach((v) => { v.added = true; });
    } catch (e) {
      console.error(`[email_digest][${mb.key}] 自動加入待辦失敗:`, e);
      addErrMsg = String(e?.message || e);
      validItems.forEach((v) => { v.added = false; });
    }
  }

  //組訊息
  let msg;
  if (items.length) {
    msg = renderDigestMessage(mb.name, today, items);
    if (failedCount > 0) msg += `\n\n⚠️ ${failedCount} 封 AI 解析失敗`;
    if (blankNote) msg += blankNote;
    if (validItems.length && addErrMsg === null) {
      msg += addedCount > 0
        ? `\n\n✅ <b>已自動加入 ${addedCount} 筆待辦喵～</b>（之後可用 /list 檢視，🗑️ 認定誤植可刪除）`
        : `\n\n✅ 這些待辦原本就在清單裡，沒有重複加入喵`;
    } else if (addErrMsg !== null) {
      msg += `\n\n⚠️ 自動加入待辦失敗喵：<code>${esc(addErrMsg).slice(0, 120)}</code>`;
    }
  } else if (!contentMails.length && blankMails.length) {
    // 全是空白信：只送合併提示（不送「AI 摘要無回覆」的原始清單）
    msg = `📬 <b>${esc(mb.name)} ・ Email 摘要</b>\n🗓 ${esc(today)} ・ ${res.mails.length} 封` + blankNote;
  } else {
    msg = `📬 <b>${esc(mb.name)} ・ Email 摘要</b>\n🗓 ${esc(today)} ・ ${res.mails.length} 封 (AI 摘要無回覆，附原始清單)\n\n` +
      res.mails.map((m, i) => `${i + 1}. ${esc(cleanSubject(m.subject)) || "(無主旨)"}\n   ✉ ${esc(m.from)}`).join("\n");
    if (blankNote) msg += blankNote;
  }

  // 這一輪還有沒消化的信 → 明講，下一輪自動接手（不是「未列入」，一封都不丟）
  if (remaining > 0) {
    msg += `\n\n⏳ 還有 ${remaining} 封，下一輪自動接續喵（不會漏掉）`;
  }

  const tSend = Date.now();
  const pendingChat = requested ? String(state.pendingChatId || "") : "";
  const pendingMsg = requested ? (Number(state.pendingMessageId) || 0) : 0;
  const isFinalBatch = remaining === 0;
  let delivered = false;
  let sendErr = null;

  if (target && api) {
    if (pendingMsg && pendingChat) {
      if (isFinalBatch) {
        // 單批（或最後一批）：佔位訊息直接變成結果，不多送一則
        delivered = await tryEditDigestMessage(api, pendingChat, pendingMsg, msg);
      } else {
        // 還有多批：佔位訊息顯示進度，本批摘要另發
        await tryEditDigestMessage(api, pendingChat, pendingMsg,
          `📥 <b>${esc(mb.name)}</b> 摘要進行中喵\n` +
          `本輪 ${res.mails.length} 封已摘要，剩餘 ${remaining} 封\n` +
          `下一輪（約 2 分鐘）自動接續，全部完成後會更新這則訊息。`);
      }
    }
    if (!delivered) {
      // HTML 解析失敗的保險：改送純文字（剝掉標籤），確保使用者至少收得到內容
      try {
        await api.sendMessage(target, msg, { parse_mode: "HTML" });
        delivered = true;
      } catch (e) {
        console.error(`[email_digest][${mb.key}] HTML 送出失敗，改純文字重送:`, e.message);
        try {
          await api.sendMessage(target, msg.replace(/<[^>]+>/g, ""));
          delivered = true;
        } catch (e2) {
          sendErr = e2;
        }
      }
    }
  }

  if (sendErr) {
    console.error(`[email_digest][${mb.key}] 送出摘要失敗:`, sendErr);
    await finishDigestRun(env, runId, { ok: false, stage: "send", error: String(sendErr?.message || sendErr), detail: JSON.stringify({ fetch_ms: fetchMs, ai_ms: aiMs }) });
    await notifyDigestFailure(env, api, target, mb, "send", sendErr, today);
    if (requested) {
      await editPendingDigest(env, api, mb, state,
        `❌ <b>${esc(mb.name)}</b> 摘要已產生但送出失敗喵\n<code>${esc(String(sendErr?.message || sendErr).slice(0, 120))}</code>\n可以再打 /email_now 重試`);
    }
    return { key: mb.key, name: mb.name, skipped: false, ok: false, stage: "send", error: String(sendErr?.message || sendErr) };
  }

  // 送出成功後才寫狀態；剩餘封數寫入 backlog，下一輪自動續跑
  const newUids = res.mails.map((m) => m.uid);
  await saveEmailState(env, mb.key, [...state.processed, ...newUids], today);
  await setEmailBacklog(env, mb.key, remaining);

  // 手動佇列：還有剩就重新掛旗標（下一輪 2 分鐘內接手）；全部完成就收掉佔位訊息狀態
  if (requested) {
    if (isFinalBatch) await clearPendingDigest(env, mb.key);
    else await rearmDigestRequest(env, mb.key, Math.floor(Date.now() / 1000));
  }

  const sendMs = Date.now() - tSend;
  await finishDigestRun(env, runId, {
    ok: true, mails: res.mails.length, items: items.length,
    detail: JSON.stringify({ fetch_ms: fetchMs, ai_ms: aiMs, send_ms: sendMs, batch: res.mails.length, remaining, added: addedCount }),
  });
  return { key: mb.key, name: mb.name, skipped: false, ok: true, count: res.mails.length, remaining, digestItems: items.length, autoAdded: addedCount, addErrMsg };
}

// ============== 排程 / 手動入口 ==============

export async function runEmailDigest(api, env, { force = false, log = () => {}, chatId = null } = {}) {
  // 單人使用情境：cron 觸發時沒有訊息來源，自動從 DB 推導 chat 目標
  // （私人聊天中 chat_id == user_id，提醒/每日報告也是這樣推導的）
  let effectiveChatId = chatId;
  if (!effectiveChatId) {
    try {
      const { results } = await env.DB.prepare("SELECT DISTINCT user_id FROM todos LIMIT 1").all();
      if (results && results.length) {
        effectiveChatId = String(results[0].user_id);
        log(`chat 目標自動推導：${effectiveChatId}`);
      }
    } catch (e) {
      log(`chat 目標自動推導失敗：${e.message}`);
    }
  }
  const mbs = getMailboxes(env, effectiveChatId);
  if (!mbs.length) return { results: [], note: "no mailboxes configured" };
  const results = [];
  for (const mb of mbs) {
    try {
      results.push(await processOneMailbox(api, env, mb, { force, log }));
    } catch (e) {
      console.error(`[email_digest][${mb.key}]`, e);
      results.push({ key: mb.key, name: mb.name, skipped: false, ok: false, stage: "unknown", error: String(e?.message || e) });
    }
  }
  return { results };
}

// /email_now：只排隊，不做長流程。
// 原因：fetch handler 的 ctx.waitUntil 只有「回應後約 30 秒」壽命，
// 舊版在這裡直接跑 25 封 POP3 + 25 次 AI，會被 Cloudflare 直接取消（連 catch 都沒有）。
// 現在由 cron（每 2 分鐘）接手，一輪只做 EMAIL_BATCH 封，跑完 edit 這則佔位訊息。
export async function handleEmailNow(ctx, env) {
  const chatId = String(ctx.chat.id);
  const mbs = getMailboxes(env, chatId);
  if (!mbs.length) {
    return ctx.reply(`📭 尚未設定任何 Email 信箱喵。\n\n<b>設定方式（二選一）：</b>\n1. 簡單版 secrets：<code>POP3_HOST</code> / <code>POP3_PORT</code> / <code>POP3_TLS</code> / <code>POP3_USER</code> / <code>POP3_PASS</code>\n2. 進階版：<code>EMAIL_ACCOUNTS</code> secret 放 JSON，可設定多個信箱`, { parse_mode: "HTML" });
  }

  const nowTs = Math.floor(Date.now() / 1000);
  // 租約中的信箱 = 還在跑，不要重複排隊（租約存在 D1，跨 isolate 也有效）
  for (const mb of mbs) {
    const st = await getEmailState(env, mb.key);
    if (Number(st.runningUntil) > nowTs) {
      return ctx.reply(
        `⏳ <b>${esc(mb.name)}</b> 上一輪還在跑喵（剩餘 ${Number(st.backlog) || 0} 封），約 2 分鐘內會繼續，先不用重按。`,
        { parse_mode: "HTML" }
      );
    }
  }

  const first = mbs[0];
  const st0 = await getEmailState(env, first.key);
  const wait = await ctx.reply(
    `📥 已排入佇列喵～\n` +
    `📬 <b>${esc(first.name)}</b>${mbs.length > 1 ? ` 等 ${mbs.length} 個信箱` : ""}\n` +
    `⏳ 剩餘待處理：${Number(st0.backlog) || 0} 封 · 每輪 ${digestBatchSize(env, first)} 封\n\n` +
    `cron 每 2 分鐘接手；積壓會分批續跑，全部完成後這則訊息會直接變成摘要結果。`,
    { parse_mode: "HTML" }
  );

  try {
    // 舊的佔位訊息（上一次 /email_now 留下的）收掉，避免兩則「已排入」互相打架
    if (st0.pendingMessageId && st0.pendingChatId && Number(st0.pendingMessageId) !== Number(wait.message_id)) {
      await tryEditDigestMessage(ctx.api, st0.pendingChatId, st0.pendingMessageId,
        "🔁 這則請求已被新的 /email_now 取代，請看最新那則喵");
    }
    for (let i = 0; i < mbs.length; i++) {
      // 只有第一個信箱共用這則佔位訊息，其餘摘要另外發
      await requestDigestNow(env, mbs[i].key, nowTs, i === 0 ? chatId : "", i === 0 ? wait.message_id : 0);
    }
  } catch (e) {
    console.error("[email_now] 排入佇列失敗:", e);
    const ok = await tryEditDigestMessage(ctx.api, chatId, wait.message_id,
      `❌ 排入佇列失敗喵：<code>${esc(String(e?.message || e)).slice(0, 120)}</code>\n請再打一次 /email_now`);
    if (!ok) await ctx.reply(`❌ 排入佇列失敗喵，請再打一次 /email_now`);
  }
}

// /email_status 狀態檢視
export async function handleEmailStatus(ctx, env) {
  const mbs = getMailboxes(env, null);
  if (!mbs.length) {
    return ctx.reply("📭 喵～目前還沒有設定 Email 信箱。\n\n設定請見 /help 的「信箱摘要」段落。", { parse_mode: "HTML" });
  }
  const lines = [];
  for (const mb of mbs) {
    const st = await getEmailState(env, mb.key);
    const runs = await getRecentDigestRuns(env, mb.key, 3);
    lines.push(`📪 <b>${esc(mb.name)}</b> (key 先別管)\n   ⚙️ ${esc(mb.protocol)}://${esc(maskUser(mb.user))}@${esc(mb.host)}:${mb.port} (${esc(mb.mode)})\n   🕐 上次摘要：${esc(st.lastDigestDate || "還沒跑過")}\n   📂 已追蹤 UID：${st.processed.length}${st.baselineCount > 0 ? `\n   🗂 歷史基準：${st.baselineCount} 封${st.baselineAt ? `（${new Date(st.baselineAt * 1000).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" })}）` : ""}` : ""}\n   📥 剩餘待處理：${Number(st.backlog) || 0} 封\n   🧾 每輪上限：${digestBatchSize(env, mb)} 封\n   🔒 執行中：${Number(st.runningUntil) > Math.floor(Date.now() / 1000) ? "是" : "否"}\n   📥 手動佇列：${Number(st.forceRequestedAt) > 0 ? "排隊中（下一輪接手）" : "無"}`);
    if (runs.length) {
      const runLines = runs.map((r) => {
        const t = new Date((r.started_at || 0) * 1000).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
        const status = r.ok ? "✅" : (r.ended_at ? "❌" : "⏱ 中斷");
        const parts = [status, t];
        if (r.stage) parts.push(esc(r.stage));
        if (r.mails) parts.push(`${r.mails} 封`);
        if (!r.ok && r.error) parts.push(esc(String(r.error).slice(0, 40)));
        let timings = "";
        try {
          const d = r.detail ? JSON.parse(r.detail) : null;
          if (d && (d.fetch_ms != null || d.ai_ms != null)) {
            const seg = [];
            if (d.fetch_ms != null) seg.push(`抓${Math.round(d.fetch_ms)}ms`);
            if (d.ai_ms != null) seg.push(`AI${Math.round(d.ai_ms)}ms`);
            if (d.send_ms != null) seg.push(`送${Math.round(d.send_ms)}ms`);
            if (seg.length) timings = ` · ${seg.join("/")}`;
          }
        } catch {}
        return "      " + parts.join(" · ") + timings;
      });
      lines.push(`   📜 最近執行：\n${runLines.join("\n")}`);
    } else {
      lines.push("   📜 最近執行：尚無紀錄");
    }
  }
  const events = await getRecentBotEvents(env, 3);
  const eventText = events.length
    ? `\n\n🩺 最近系統事件：\n${events.map((e) => `   • ${esc(e.kind)}/${esc(e.stage)}：${esc(String(e.error || "").slice(0, 60))}`).join("\n")}`
    : "";
  const redNote = env.REDACT_PATTERNS ? `有設定` : "使用內建預設";
  return ctx.reply(`📬 <b>Email 摘要狀態喵～</b>\n\n${lines.join("\n")}\n\n🗄 設定來源：${env.EMAIL_ACCOUNTS ? "<code>EMAIL_ACCOUNTS</code> (JSON)" : "扁平設定 (POP3_*)"}\n🤖 摘要模型：${esc(mbs[0].emailModel)}\n🈸 去識別化：${redNote}${eventText}`, { parse_mode: "HTML" });
}

// /email_raw 診斷：把 AI 實際吃到的主旨+內文原樣貼出來（不寫狀態、不影響 processed UIDs）
// 用法：/email_raw [N] — N 抓幾封（預設 5、上限 15）
export async function handleEmailRaw(ctx, env) {
  const mbs = getMailboxes(env, String(ctx.chat.id));
  if (!mbs.length) {
    return ctx.reply("📭 喵～還沒設定信箱，設定方式見 /help 的「信箱摘要」段落。");
  }
  const mb = mbs[0];
  // ctx.match 是指令後面的參數字串（grammy）；沒給就用預設 5
  const argN = parseInt(String(ctx.match || "").trim(), 10);
  const maxCount = Number.isInteger(argN) && argN > 0 ? Math.min(argN, 15) : 5;
  const wait = await ctx.reply(`🔍 <b>${esc(mb.name)}</b> 抓最近 ${maxCount} 封信，看 AI 實際收到的內容…`, { parse_mode: "HTML" });
  try {
    const res = await fetchMail(mb, { knownUids: new Set(), maxCount, full: true });
    if (!res.ok) {
      const t = `❌ 抓信失敗喵：${esc(String(res.error || "")).slice(0, 280)}`;
      await ctx.api.editMessageText(ctx.chat.id, wait.message_id, t).catch(() => {});
      return;
    }
    if (!res.mails.length) {
      await ctx.api.editMessageText(ctx.chat.id, wait.message_id, "📭 信箱裡沒有信喵").catch(() => {});
      return;
    }
    for (let i = 0; i < res.mails.length; i++) {
      const m = res.mails[i];
      const body = String(m.text || "").slice(0, 900);
      const total = String(m.text || "").length;
      const emptyMark = m.bodyEmpty ? " ⚠️<b>信件本體解不出文字</b>（以下僅主旨）" : "";
      // 診斷：rawLen=0 → 伺服器回空；rawLen 大但 header 全空 → 解析/錯位問題
      const diag = `🆔 #${m.n} ・ raw ${m.rawLen ?? "?"} 字節` +
        (m.rawHead ? `\n<code>${esc(String(m.rawHead).replace(/\s+/g, " ").slice(0, 120))}</code>` : "");
      const msg = `📥 <b>信件 ${i + 1}/${res.mails.length}</b>（AI 實際輸入，去噪後 ${total} 字）${emptyMark}\n` +
        `主旨：${esc(cleanSubject(m.subject)) || "(無主旨)"}\n寄件：${esc(m.from)}\n時間：${esc(m.date || "")}\n` +
        `${diag}\n` +
        `─────────────\n<code>${esc(body) || "(空的！這就是摘要抓不到資訊的原因)"}</code>`;
      try {
        await ctx.reply(msg, { parse_mode: "HTML" });
      } catch {
        await ctx.reply(`信件 ${i + 1}（純文字）\n主旨：${cleanSubject(m.subject)}\n\n${body}`).catch(() => {});
      }
    }
    try { await ctx.api.deleteMessage(ctx.chat.id, wait.message_id); } catch {}
  } catch (e) {
    await ctx.api.editMessageText(ctx.chat.id, wait.message_id, `❌ 診斷失敗：${esc(String(e?.message || e)).slice(0, 200)}`).catch(() => {});
  }
}
