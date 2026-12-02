// db.js - 資料庫操作模組
import { Bot, InlineKeyboard } from "grammy";

// email_state migration 每個 isolate 只嘗試一次（initDatabase 在每個 request 都會跑）
let emailStateMigrated = false;

// 資料庫初始化
async function initDatabase(env) {
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS todos (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id TEXT NOT NULL,
        task TEXT NOT NULL,
        remind_at INTEGER NOT NULL,
        cron_rule TEXT,
        all_day INTEGER DEFAULT 0,
        status INTEGER DEFAULT 0,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {
    console.error("資料庫初始化失敗:", e.message);
  }

  // Email digest 狀態表（每個信箱一筆）
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS email_state (
        mailbox_key TEXT PRIMARY KEY,
        processed_uidls TEXT DEFAULT '[]',
        last_digest_date TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {
    console.error("email_state 初始化失敗:", e.message);
  }

  // 每日彙整狀態表（kind: morning/evening；當日防漏發、防重複發送）
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS report_state (
        kind TEXT PRIMARY KEY,
        last_date TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {
    console.error("report_state 初始化失敗:", e.message);
  }

  // 管理模式勾選狀態（callback_data 64-byte 上限放不下 id 清單，改存 DB）
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS pending_delete (
        user_id TEXT PRIMARY KEY,
        ids TEXT DEFAULT '[]',
        context TEXT DEFAULT '',
        updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {
    console.error("pending_delete 初始化失敗:", e.message);
  }

  // Telegram update 去重（webhook 回應慢時 Telegram 會重送同一筆，避免重複存檔）
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS processed_updates (
        update_id INTEGER PRIMARY KEY,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).run();
  } catch (e) {
    console.error("processed_updates 初始化失敗:", e.message);
  }

  // Email 摘要執行紀錄（每次嘗試一筆；被 CPU/逾時殺掉時 ended_at 會是 NULL → 下次可偵測）
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS digest_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        mailbox_key TEXT NOT NULL,
        run_date TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        ok INTEGER DEFAULT 0,
        stage TEXT DEFAULT '',
        error TEXT DEFAULT '',
        mails INTEGER DEFAULT 0,
        items INTEGER DEFAULT 0
      )
    `).run();
  } catch (e) {
    console.error("digest_runs 初始化失敗:", e.message);
  }

  // 系統事件（提醒/每日報告等失敗的持久紀錄；/diag 可查）
  try {
    await env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS bot_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT DEFAULT '',
        stage TEXT DEFAULT '',
        error TEXT DEFAULT '',
        created_at INTEGER NOT NULL
      )
    `).run();
  } catch (e) {
    console.error("bot_events 初始化失敗:", e.message);
  }

  // email_state / digest_runs 新欄位（舊 DB 逐欄 ALTER；重複欄位錯誤屬正常，吞掉）
  // 只在 isolate 第一次初始化時嘗試，避免每個 webhook 都打十幾次失敗寫入
  if (!emailStateMigrated) {
    for (const ddl of [
      "ALTER TABLE email_state ADD COLUMN backlog INTEGER DEFAULT 0",
      "ALTER TABLE email_state ADD COLUMN last_attempt_at INTEGER DEFAULT 0",
      "ALTER TABLE email_state ADD COLUMN last_alert_date TEXT DEFAULT ''",
      // 手動佇列（/email_now 只排隊，cron 才做長流程，避免 waitUntil 30 秒被砍）
      "ALTER TABLE email_state ADD COLUMN force_requested_at INTEGER DEFAULT 0",
      // 跨 isolate 租約：> now 表示有執行在跑，避免 cron tick 與手動請求重複抓信
      "ALTER TABLE email_state ADD COLUMN running_until INTEGER DEFAULT 0",
      "ALTER TABLE email_state ADD COLUMN pending_chat_id TEXT DEFAULT ''",
      "ALTER TABLE email_state ADD COLUMN pending_message_id INTEGER DEFAULT 0",
      // 階段耗時（fetch/ai/send ms），下次變慢時不用再猜
      "ALTER TABLE digest_runs ADD COLUMN detail TEXT DEFAULT ''",
      // 歷史基準：太舊、已失時效的信一次標記，不進摘要（與 processed 分開存，可安全重掃）
      "ALTER TABLE email_state ADD COLUMN baseline_uidls TEXT DEFAULT '[]'",
      "ALTER TABLE email_state ADD COLUMN baseline_at INTEGER DEFAULT 0",
      "ALTER TABLE email_state ADD COLUMN baseline_count INTEGER DEFAULT 0",
    ]) {
      try { await env.DB.prepare(ddl).run(); } catch {}
    }
    emailStateMigrated = true;
  }
}

// --- email_state 操作 ---

async function getEmailState(env, mailboxKey) {
  const empty = { processed: [], lastDigestDate: "", backlog: 0, lastAttemptAt: 0, lastAlertDate: "", forceRequestedAt: 0, runningUntil: 0, pendingChatId: "", pendingMessageId: 0, baseline: [], baselineAt: 0, baselineCount: 0 };
  try {
    const row = await env.DB.prepare("SELECT * FROM email_state WHERE mailbox_key = ?").bind(mailboxKey).first();
    if (!row) return empty;
    let processed = [];
    try { processed = JSON.parse(row.processed_uidls || "[]"); } catch { processed = []; }
    let baseline = [];
    try { baseline = JSON.parse(row.baseline_uidls || "[]"); } catch { baseline = []; }
    return {
      processed,
      lastDigestDate: row.last_digest_date || "",
      backlog: Number(row.backlog) || 0,
      lastAttemptAt: Number(row.last_attempt_at) || 0,
      lastAlertDate: row.last_alert_date || "",
      forceRequestedAt: Number(row.force_requested_at) || 0,
      runningUntil: Number(row.running_until) || 0,
      pendingChatId: row.pending_chat_id ? String(row.pending_chat_id) : "",
      pendingMessageId: Number(row.pending_message_id) || 0,
      baseline,
      baselineAt: Number(row.baseline_at) || 0,
      baselineCount: Number(row.baseline_count) || 0,
    };
  } catch (e) {
    // 靜默回預設值會讓同一封信被重複處理，必須留下紀錄
    console.error("[email_state] 讀取失敗(回預設值):", e?.message || e);
    return empty;
  }
}

// 手動請求排入佇列（webhook 只寫這筆，不做長流程）
async function requestDigestNow(env, mailboxKey, ts, chatId, messageId) {
  await env.DB.prepare(`
    INSERT INTO email_state (mailbox_key, force_requested_at, pending_chat_id, pending_message_id, updated_at)
    VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(mailbox_key) DO UPDATE SET
      force_requested_at = excluded.force_requested_at,
      pending_chat_id = excluded.pending_chat_id,
      pending_message_id = excluded.pending_message_id,
      updated_at = CURRENT_TIMESTAMP
  `).bind(mailboxKey, Number(ts) || Math.floor(Date.now() / 1000), String(chatId || ""), Number(messageId) || 0).run();
}

// 續跑時只重新掛旗標，保留原本的佔位訊息
async function rearmDigestRequest(env, mailboxKey, ts) {
  try {
    await env.DB.prepare(
      "UPDATE email_state SET force_requested_at = ?, updated_at = CURRENT_TIMESTAMP WHERE mailbox_key = ?"
    ).bind(Number(ts) || Math.floor(Date.now() / 1000), mailboxKey).run();
  } catch (e) {
    console.error("[email_state] 續跑旗標失敗:", e?.message || e);
  }
}

// 開始執行時吃掉旗標（避免同一筆請求被下一個 tick 再跑一次）
async function consumeForceRequest(env, mailboxKey) {
  try {
    await env.DB.prepare(
      "UPDATE email_state SET force_requested_at = 0, updated_at = CURRENT_TIMESTAMP WHERE mailbox_key = ?"
    ).bind(mailboxKey).run();
  } catch (e) {
    console.error("[email_state] 清除旗標失敗:", e?.message || e);
  }
}

async function clearPendingDigest(env, mailboxKey) {
  try {
    await env.DB.prepare(
      "UPDATE email_state SET pending_chat_id = '', pending_message_id = 0, updated_at = CURRENT_TIMESTAMP WHERE mailbox_key = ?"
    ).bind(mailboxKey).run();
  } catch (e) {
    console.error("[email_state] 清除佔位訊息失敗:", e?.message || e);
  }
}

// 歷史基準：太舊信件一次標記（獨立欄位，之後要重掃只要清掉這個清單）
async function saveEmailBaseline(env, mailboxKey, uids, ts) {
  let arr = Array.isArray(uids) ? uids : [];
  if (arr.length > 5000) arr = arr.slice(-5000);
  try {
    await env.DB.prepare(`
      INSERT INTO email_state (mailbox_key, baseline_uidls, baseline_at, baseline_count, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mailbox_key) DO UPDATE SET
        baseline_uidls = excluded.baseline_uidls,
        baseline_at = excluded.baseline_at,
        baseline_count = excluded.baseline_count,
        updated_at = CURRENT_TIMESTAMP
    `).bind(mailboxKey, JSON.stringify(arr), Number(ts) || Math.floor(Date.now() / 1000), arr.length).run();
  } catch (e) {
    console.error("[email_state] 歷史基準儲存失敗:", e?.message || e);
  }
}

async function clearEmailBaseline(env, mailboxKey) {
  try {
    await env.DB.prepare(
      "UPDATE email_state SET baseline_uidls = '[]', baseline_at = 0, baseline_count = 0, updated_at = CURRENT_TIMESTAMP WHERE mailbox_key = ?"
    ).bind(mailboxKey).run();
  } catch (e) {
    console.error("[email_state] 歷史基準清除失敗:", e?.message || e);
  }
}

// 跨 isolate 租約：原子搶佔，只有一個執行能拿到（重複的 cron tick / 手動請求都靠這個）
async function claimDigestLease(env, mailboxKey, nowTs, leaseSec = 300) {
  try {
    const res = await env.DB.prepare(`
      INSERT INTO email_state (mailbox_key, running_until, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mailbox_key) DO UPDATE SET
        running_until = excluded.running_until,
        updated_at = CURRENT_TIMESTAMP
      WHERE email_state.running_until IS NULL OR email_state.running_until <= ?
    `).bind(mailboxKey, Number(nowTs) + Math.max(60, Number(leaseSec) || 300), Number(nowTs)).run();
    return (res?.meta?.changes || 0) > 0;
  } catch (e) {
    console.error("[email_state] 租約取得失敗:", e?.message || e);
    return false;
  }
}

async function releaseDigestLease(env, mailboxKey) {
  try {
    await env.DB.prepare(
      "UPDATE email_state SET running_until = 0, updated_at = CURRENT_TIMESTAMP WHERE mailbox_key = ?"
    ).bind(mailboxKey).run();
  } catch (e) {
    console.error("[email_state] 租約釋放失敗:", e?.message || e);
  }
}

// 是否有任何信箱正在等手動請求（scheduled 在任何時段都要接手）
async function hasDigestRequest(env) {
  try {
    const row = await env.DB.prepare(
      "SELECT 1 AS x FROM email_state WHERE force_requested_at > 0 LIMIT 1"
    ).first();
    return !!row;
  } catch (e) {
    console.error("[email_state] 佇列查詢失敗:", e?.message || e);
    return false;
  }
}

// 剩餘待處理封數（backlog > 0 時 cron 會繼續消化，不受 9 點窗口限制）
async function setEmailBacklog(env, mailboxKey, n) {
  try {
    const v = Math.max(0, Number(n) || 0);
    await env.DB.prepare(`
      INSERT INTO email_state (mailbox_key, backlog, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mailbox_key) DO UPDATE SET backlog = excluded.backlog, updated_at = CURRENT_TIMESTAMP
    `).bind(mailboxKey, v).run();
  } catch (e) {
    console.error("[email_state] backlog 儲存失敗:", e?.message || e);
  }
}

// 記錄本次嘗試時間（重試至少間隔 5 分鐘，避免對學校伺服器連發）
async function markDigestAttempt(env, mailboxKey, ts) {
  try {
    await env.DB.prepare(`
      INSERT INTO email_state (mailbox_key, last_attempt_at, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mailbox_key) DO UPDATE SET last_attempt_at = excluded.last_attempt_at, updated_at = CURRENT_TIMESTAMP
    `).bind(mailboxKey, Number(ts) || 0).run();
  } catch (e) {
    console.error("[email_state] attempt 儲存失敗:", e?.message || e);
  }
}

// 今日已發過失敗通知（每信箱每天最多一次）
async function markDigestAlert(env, mailboxKey, date) {
  try {
    await env.DB.prepare(`
      INSERT INTO email_state (mailbox_key, last_alert_date, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(mailbox_key) DO UPDATE SET last_alert_date = excluded.last_alert_date, updated_at = CURRENT_TIMESTAMP
    `).bind(mailboxKey, String(date || "")).run();
  } catch (e) {
    console.error("[email_state] alert 儲存失敗:", e?.message || e);
  }
}

// --- digest_runs（每次摘要嘗試的生命週期） ---
async function startDigestRun(env, mailboxKey, runDate, startedAt) {
  try {
    const res = await env.DB.prepare(
      "INSERT INTO digest_runs (mailbox_key, run_date, started_at) VALUES (?, ?, ?)"
    ).bind(mailboxKey, String(runDate || ""), Number(startedAt) || Math.floor(Date.now() / 1000)).run();
    return res?.meta?.last_row_id ?? null;
  } catch (e) {
    console.error("[digest_runs] 開始紀錄失敗:", e?.message || e);
    return null;
  }
}

async function finishDigestRun(env, id, { ok = false, stage = "", error = "", mails = 0, items = 0, detail = "" } = {}) {
  if (!id) return;
  try {
    await env.DB.prepare(
      "UPDATE digest_runs SET ended_at = ?, ok = ?, stage = ?, error = ?, mails = ?, items = ?, detail = ? WHERE id = ?"
    ).bind(
      Math.floor(Date.now() / 1000), ok ? 1 : 0, String(stage || ""),
      String(error || "").slice(0, 300), Number(mails) || 0, Number(items) || 0,
      String(detail || "").slice(0, 500), id
    ).run();
  } catch (e) {
    console.error("[digest_runs] 結束紀錄失敗:", e?.message || e);
  }
}

// 被 CPU/逾時殺掉的執行沒有 ended_at：下次啟動時收尾並回報筆數（用於通知「上一輪被中止」）
async function finalizeStaleDigestRuns(env, mailboxKey, olderThanTs) {
  try {
    const res = await env.DB.prepare(
      "UPDATE digest_runs SET ended_at = ?, ok = 0, stage = 'killed', error = '執行未收尾（CPU/逾時）' WHERE mailbox_key = ? AND ended_at IS NULL AND started_at < ?"
    ).bind(Math.floor(Date.now() / 1000), mailboxKey, Number(olderThanTs) || 0).run();
    return res?.meta?.changes || 0;
  } catch (e) {
    console.error("[digest_runs] 收尾失敗:", e?.message || e);
    return 0;
  }
}

async function getRecentDigestRuns(env, mailboxKey, limit = 3) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT run_date, started_at, ended_at, ok, stage, error, mails, items, detail FROM digest_runs WHERE mailbox_key = ? ORDER BY id DESC LIMIT ?"
    ).bind(mailboxKey, Math.max(1, Number(limit) || 3)).all();
    return results || [];
  } catch (e) {
    console.error("[digest_runs] 查詢失敗:", e?.message || e);
    return [];
  }
}

// --- bot_events（提醒/每日報告失敗的持久紀錄） ---
async function logBotEvent(env, kind, stage, error) {
  if (!env?.DB) return;
  try {
    await env.DB.prepare(
      "INSERT INTO bot_events (kind, stage, error, created_at) VALUES (?, ?, ?, ?)"
    ).bind(String(kind || ""), String(stage || ""), String(error || "").slice(0, 300), Math.floor(Date.now() / 1000)).run();
  } catch {}
}

async function getRecentBotEvents(env, limit = 5) {
  try {
    const { results } = await env.DB.prepare(
      "SELECT kind, stage, error, created_at FROM bot_events ORDER BY id DESC LIMIT ?"
    ).bind(Math.max(1, Number(limit) || 5)).all();
    return results || [];
  } catch {
    return [];
  }
}

async function cleanupBotEvents(env, days = 14) {
  try {
    await env.DB.prepare("DELETE FROM bot_events WHERE created_at < ?")
      .bind(Math.floor(Date.now() / 1000) - days * 86400).run();
  } catch (e) {
    console.error("[bot_events] 清理失敗:", e?.message || e);
  }
}

async function saveEmailState(env, mailboxKey, processed, lastDigestDate) {
  // processed 上限 5000（約 100KB）：UID 太少會讓「所有未處理」把古董信翻出來重抓
  let arr = Array.isArray(processed) ? processed : [];
  if (arr.length > 5000) arr = arr.slice(-5000);
  await env.DB.prepare(`
    INSERT INTO email_state (mailbox_key, processed_uidls, last_digest_date, updated_at)
    VALUES (?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(mailbox_key) DO UPDATE SET
      processed_uidls = excluded.processed_uidls,
      last_digest_date = excluded.last_digest_date,
      updated_at = CURRENT_TIMESTAMP
  `).bind(mailboxKey, JSON.stringify(arr), String(lastDigestDate || "")).run();
}

// --- report_state 操作（每日彙整狀態：kind 當天最後成功發送日） ---

async function getReportState(env, kind) {
  try {
    const row = await env.DB.prepare("SELECT last_date FROM report_state WHERE kind = ?").bind(kind).first();
    return row ? (row.last_date || "") : "";
  } catch (e) {
    // 靜默回 "" 會讓每日彙整重發，必須留下紀錄
    console.error("[report_state] 讀取失敗(回空字串):", e?.message || e);
    return "";
  }
}

async function saveReportState(env, kind, lastDate) {
  try {
    await env.DB.prepare(`
      INSERT INTO report_state (kind, last_date, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(kind) DO UPDATE SET
        last_date = excluded.last_date,
        updated_at = CURRENT_TIMESTAMP
    `).bind(kind, String(lastDate || "")).run();
  } catch (e) {
    console.error("report_state 儲存失敗:", e.message);
  }
}

// 新增待辦事項
async function addTodo(env, userId, task, remindAt, cronRule, allDay) {
  await env.DB.prepare("INSERT INTO todos (user_id, task, remind_at, cron_rule, all_day, status) VALUES (?, ?, ?, ?, ?, 0)")
    .bind(userId, task, parseInt(remindAt), cronRule === 'n' ? null : cronRule, parseInt(allDay)).run();
}

// 批次新增待辦事項 (一次新增多筆)
// items: [{task, remindAt, cronRule, allDay}]
// 冪等：同 user + task + remind_at 已存在就不重複插入。
// 摘要流程可能在「寫完待辦、還沒存 UID 狀態」時被逾時砍掉，下一輪重跑同一批；
// 沒有這道守衛就會長出重複待辦。
async function addTodosBatch(env, userId, items) {
  if (!items || !items.length) return 0;
  const uid = String(userId);
  const stmts = items.map(it => {
    const task = String(it.task).slice(0, 200);
    const remindAt = parseInt(it.remindAt);
    const cronRule = (!it.cronRule || it.cronRule === 'n' || it.cronRule === 'null') ? null : it.cronRule;
    const allDay = parseInt(it.allDay) ? 1 : 0;
    return env.DB.prepare(`
      INSERT INTO todos (user_id, task, remind_at, cron_rule, all_day, status)
      SELECT ?, ?, ?, ?, ?, 0
      WHERE NOT EXISTS (
        SELECT 1 FROM todos WHERE user_id = ? AND task = ? AND remind_at = ? AND status IN (0, 2)
      )
    `).bind(uid, task, remindAt, cronRule, allDay, uid, task, remindAt);
  });
  // D1 batch 原子寫入；非 D1 環境 fallback 逐筆
  let added = 0;
  if (env.DB.batch) {
    const res = await env.DB.batch(stmts);
    for (const r of (res || [])) added += Number(r?.meta?.changes) || 0;
    return added;
  }
  for (const s of stmts) {
    const r = await s.run();
    added += Number(r?.meta?.changes) || 0;
  }
  return added;
}

// 獲取待辦清單
async function getTodos(env, userId, status = 0, limit = 200) {
  // status 0 = 未完成（含 2「已提醒待確認」）：清單/管理/報告一律視為活躍任務；
  // status 1 = 已完成（歷史）。提醒觸發查詢另行寫死 status=0（已提醒過的不重敲）。
  const sql = status === 0
    ? "SELECT * FROM todos WHERE user_id = ? AND status IN (0, 2) LIMIT ?"
    : "SELECT * FROM todos WHERE user_id = ? AND status = ? LIMIT ?";
  const { results } = await env.DB.prepare(sql).bind(...(status === 0 ? [userId, limit] : [userId, status, limit])).all();
  return results;
}

// 獲取指定時間範圍內的待辦
async function getTodosByTimeRange(env, userId, startTs, endTs, status = 0) {
  const sql = status === 0
    ? "SELECT * FROM todos WHERE user_id = ? AND status IN (0, 2) AND remind_at BETWEEN ? AND ?"
    : "SELECT * FROM todos WHERE user_id = ? AND status = ? AND remind_at BETWEEN ? AND ?";
  const { results } = await env.DB.prepare(sql).bind(...(status === 0 ? [userId, startTs, endTs] : [userId, status, startTs, endTs])).all();
  return results;
}

// 更新待辦狀態
async function updateTodoStatus(env, todoId, status) {
  await env.DB.prepare("UPDATE todos SET status = ? WHERE id = ?").bind(status, todoId).run();
}

// 刪除待辦
async function deleteTodosByIds(env, ids, userId) {
  const placeholders = ids.map(()=>'?').join(',');
  await env.DB.prepare(`DELETE FROM todos WHERE id IN (${placeholders}) AND user_id = ?`).bind(...ids, userId).run();
}

// 刪除指定狀態的待辦
async function deleteTodosByStatus(env, userId, status) {
  await env.DB.prepare("DELETE FROM todos WHERE user_id = ? AND status = ?").bind(userId, status).run();
}

// 更新循環任務的下次提醒時間
async function updateCronTodoNextTime(env, todoId, nextTs) {
  await env.DB.prepare("UPDATE todos SET remind_at = ? WHERE id = ?").bind(nextTs, todoId).run();
}

// --- pending_delete（管理模式勾選清單，DB 端保存避免 callback_data 超長） ---
async function getPendingDeleteIds(env, userId) {
  try {
    const row = await env.DB.prepare("SELECT ids FROM pending_delete WHERE user_id = ?").bind(userId).first();
    if (!row) return [];
    const arr = JSON.parse(row.ids || "[]");
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch (e) {
    // 靜默回 [] 會讓勾選狀態莫名消失，必須留下紀錄
    console.error("[pendingDelete] 讀取失敗(回空清單):", e?.message || e);
    return [];
  }
}

// 一次取勾選清單 + context（進入管理模式時把來源清單的 range/照片/label 存在 context，
// 刪除/標完成後就能直接重畫原本那份清單）
async function getPendingDeleteState(env, userId) {
  try {
    const row = await env.DB.prepare("SELECT ids, context FROM pending_delete WHERE user_id = ?").bind(userId).first();
    if (!row) return { ids: [], context: "" };
    let arr = [];
    try { arr = JSON.parse(row.ids || "[]"); } catch { arr = []; }
    return {
      ids: Array.isArray(arr) ? arr.map(String) : [],
      context: row.context || "",
    };
  } catch (e) {
    console.error("[pendingDelete] 讀取失敗(回空狀態):", e?.message || e);
    return { ids: [], context: "" };
  }
}

async function savePendingDeleteIds(env, userId, ids, context = "") {
  const arr = Array.isArray(ids) ? ids.map(String) : [];
  try {
    await env.DB.prepare(`
      INSERT INTO pending_delete (user_id, ids, context, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET
        ids = excluded.ids,
        context = excluded.context,
        updated_at = CURRENT_TIMESTAMP
    `).bind(String(userId), JSON.stringify(arr), String(context || "")).run();
  } catch (e) {
    // best-effort：寫入失敗不阻斷按鈕操作，但不能靜默吞掉（勾選狀態會默默錯位）
    console.error(`[pendingDelete] 儲存失敗 context=${context || "-"}:`, e?.message || e);
  }
}

async function clearPendingDelete(env, userId) {
  try {
    await env.DB.prepare("DELETE FROM pending_delete WHERE user_id = ?").bind(String(userId)).run();
  } catch (e) {
    console.error("[pendingDelete] 清除失敗:", e?.message || e);
  }
}

// --- Telegram update 去重 ---
// 回傳 true = 第一次看到這筆 update（照常處理）；false = 重複 update（直接回 200 跳過）。
// INSERT OR IGNORE 本身是原子的：兩個併發請求只會有一個 changes=1。
// 任何異常都 fail-open（回 true）——去重表掛掉不該讓正常訊息被吃掉。
async function claimUpdate(env, updateId) {
  const id = Number(updateId);
  if (!Number.isInteger(id)) return true;
  try {
    const res = await env.DB.prepare("INSERT OR IGNORE INTO processed_updates (update_id) VALUES (?)").bind(id).run();
    const changes = res?.meta?.changes;
    if (typeof changes === "number") {
      if (changes === 0) console.log(`[dedupe] 重複 update_id=${id}，略過`);
      return changes > 0;
    }
    return true; // 拿不到 changes 時放行（寧可重複也不要漏訊）
  } catch (e) {
    console.error("[dedupe] claimUpdate 失敗(放行):", e?.message || e);
    return true;
  }
}

// 清掉 1 天前的去重紀錄（cron 每 2 分鐘跑，表不會無限長）
async function cleanupProcessedUpdates(env) {
  try {
    const res = await env.DB.prepare("DELETE FROM processed_updates WHERE created_at < datetime('now', '-1 day')").run();
    const n = res?.meta?.changes;
    if (typeof n === "number" && n > 0) console.log(`[dedupe] 清除 ${n} 筆舊 update_id`);
  } catch (e) {
    console.error("[dedupe] cleanupProcessedUpdates 失敗:", e?.message || e);
  }
}

// 標完成（批次、限本人）：status 2（已提醒待確認）或 0 -> 1（進 /history）
async function markTodosDone(env, ids, userId) {
  let n = 0;
  for (const id of ids) {
    await env.DB.prepare("UPDATE todos SET status = 1 WHERE id = ? AND user_id = ? AND status IN (0, 2)").bind(id, String(userId)).run();
    n += 1;
  }
  return n;
}

// 「還沒」= 侀眠：推到明天同一時刻再提醒（status 回 0；全日任務落明天 00:00，夜間靜音規則照樣適用）
async function snoozeTodo(env, todoId, userId) {
  await env.DB.prepare("UPDATE todos SET status = 0, remind_at = remind_at + 86400 WHERE id = ? AND user_id = ? AND status = 2").bind(todoId, String(userId)).run();
}

// 添加歷史記錄
async function addHistory(env, userId, task, remindAt) {
  await env.DB.prepare("INSERT INTO todos (user_id, task, remind_at, status) VALUES (?, ?, ?, 1)").bind(userId, task, remindAt).run();
}

export {
  initDatabase,
  addTodo,
  addTodosBatch,
  getTodos,
  getTodosByTimeRange,
  updateTodoStatus,
  markTodosDone,
  snoozeTodo,
  deleteTodosByIds,
  deleteTodosByStatus,
  updateCronTodoNextTime,
  addHistory,
  getEmailState,
  saveEmailState,
  getReportState,
  saveReportState,
  getPendingDeleteIds,
  getPendingDeleteState,
  savePendingDeleteIds,
  clearPendingDelete,
  claimUpdate,
  cleanupProcessedUpdates,
  setEmailBacklog,
  markDigestAttempt,
  markDigestAlert,
  requestDigestNow,
  rearmDigestRequest,
  consumeForceRequest,
  clearPendingDigest,
  saveEmailBaseline,
  clearEmailBaseline,
  claimDigestLease,
  releaseDigestLease,
  hasDigestRequest,
  startDigestRun,
  finishDigestRun,
  finalizeStaleDigestRuns,
  getRecentDigestRuns,
  logBotEvent,
  getRecentBotEvents,
  cleanupBotEvents
};