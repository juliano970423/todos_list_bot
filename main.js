import { Bot, InlineKeyboard } from "grammy";
import { initDatabase, claimUpdate, cleanupProcessedUpdates, logBotEvent, cleanupBotEvents, hasDigestRequest } from "./db.js";
import { handleMessage, handleCallbackQuery } from "./router.js";
import { processScheduledReminders, isMessageNotModified, logSendError } from "./task.js";
import { handleEmailNow, handleEmailStatus, handleEmailRaw, runEmailDigest } from "./email_digest.js";
import { getNowTaipei } from "./time.js";

let cronDigestBusy = false; // 單飛：同一 isolate 內避免相鄰 tick 並發跑摘要（重複抓信/重複加待辦）

export default {
  async fetch(request, env, ctx) {
    await initDatabase(env);
    const bot = new Bot(env.BOT_TOKEN);
    await bot.init(); // 初始化機器人

    // --- 新增: /start 指令處理（沒有這個，/start 會被當任務文字送去 AI 解析） ---
    bot.command("start", async (ctx) => {
      const startMessage = `🐱 <b>喵～我是你的待辦事項機器人！</b>\n\n` +
`<b>新增任務：</b>直接說「提醒我明天下午3點開會」，或一次多筆：\n` +
`<code>明天買牛奶、麵包、雞蛋</code>\n\n` +
`<b>常用指令：</b>\n` +
`• <code>/list</code> - 查看待辦\n` +
`• <code>/history</code> - 查看完成紀錄\n` +
`• <code>/list 例行</code> - 查看週期任務\n` +
`• <code>/list 明天</code> / <code>/list 本週</code> - 範圍查詢\n` +
`• <code>/email_now</code> 排入摘要佇列（cron 接手，完成會更新訊息）\n• <code>/email_status</code> 查看信箱設定喵\n\n` +
`完整說明請打 <code>/help</code> 喵～ 🐾`;

      await ctx.reply(startMessage, { parse_mode: "HTML" });
    });

    // --- /help 指令處理 ---
    bot.command("help", async (ctx) => {
      const helpMessage = `🐱 <b>喵～待辦事項機器人使用說明</b>

<b>基本指令喵：</b>
• <code>/list</code> - 查看待辦事項清單
• <code>/list [時間範圍]</code> - 查詢特定時間範圍的任務
  • 例如：<code>/list today</code>, <code>/list tomorrow</code>, <code>/list this week</code>
• <code>/history</code> - 查看已完成的任務歷史
• <code>/history [時間範圍]</code> - 查詢特定時間範圍的歷史記錄

 <b>任務建立喵：</b>
• 直接輸入任務描述，例如："提醒我明天下午3點開會"
  • 支援自然語言時間表達：今天、明天、後天、週一、下週、本月、明年等
  • 支援週期性任務：每天、每週一、每月5號、每年1月1號等
• <b>一次新增多筆喵：</b>用「、」「；」換行或「還有」分隔，例如：
  • <code>明天買牛奶、麵包、雞蛋</code>
  • <code>今天下午3點開會，明天早上9點看醫生</code>
  • 系統會逐筆做邏輯檢查（空任務/重複/過去時間/規則格式/全天不一致/與既有任務重複），有問題的會標示 ⛔ 並略過，只儲存有效筆數

<b>例行性任務查詢喵：</b>
• <code>/list 例行</code> 或 <code>/list 重複</code> - 查看所有週期性任務
• <code>/list 每天</code>, <code>/list 每週</code>, <code>/list 每月</code>, <code>/list 每年</code> - 查詢特定類型的週期性任務

<b>互動功能喵：</b>
• 點擊任務旁邊的 ✅ 確認儲存喵 按鈕來保存任務
• 點擊 🤖 AI重新判斷喵 可以讓AI重新解析您的任務描述
• 點擊 🗑️ 管理喵 可以刪除任務

<b>時間格式支援喵：</b>
• 24小時制：21:00, 20:30
• 12小時制：9pm, 8:30am
• 中文時間：9點、晚上8點58分
• 日期格式：1月1號、Jan 1st

 <b>信箱摘要喵（Email Digest）：</b>
 • <code>/email_now</code> - 排入摘要佇列：cron 每 2 分鐘接手一批（預設 5 封，可用 <code>EMAIL_BATCH</code> 調整），跑完直接更新訊息、積壓自動續跑，一封都不漏喵
 • 摘要會自動把「待辦型」信件（繳作業/繳費/回表單等）加入待辦；報名型活動只做摘要
 • <code>/email_status</code> - 查看信箱連線設定、摘要模型與上次摘要時間
 • <code>/email_raw [N]</code> - 診斷：看 AI 實際收到的信件內容喵（預設 5 封，可指定如 <code>/email_raw 15</code>）
 • 每天早上 9 點 (台北時間) 自動推送一次摘要喵
 • 歷史基準：未處理超過 100 封時，只補最新 50 封，其餘標記為歷史（EMAIL_HISTORY_KEEP / EMAIL_BASELINE_TRIGGER 可調）
 • 設定方式 1（最簡單）：在 Cloudflare 設定 secrets
   - <code>POP3_HOST</code> = msa.ntu.edu.tw
   - <code>POP3_PORT</code> = 995
   - <code>POP3_TLS</code> = tls（其他選項：starttls / none）
   - <code>POP3_USER</code> = 你的學號（不用加 @ntu.edu.tw）
    - <code>POP3_PASS</code> = 你的計中密碼
    - <code>DIGEST_CHAT_ID</code> = 可不設（單人使用會自動從資料庫推導你的 chat）；多人群組才需要指定
 • 設定方式 2（進階、支持多信箱）：設定一個 <code>EMAIL_ACCOUNTS</code> secret 放 JSON 陣列，一格一個信箱：
    <code>[{"name":"ntu","protocol":"pop3","host":"msa.ntu.edu.tw","port":995,"mode":"tls","user":"b15xxxxxx","pass":"密碼","lookback_hours":48,"max_mails":25,"email_model":"openai/gpt-6-luna","redact_patterns":["王小華","TA 小明"]}]</code>（<code>chat_id</code> 可選，單人自動推導）
 • 支援的 protocol 目前有 <code>pop3</code>；<code>imap</code> 之後可直接加在 EMAIL_ACCOUNTS 而不必改程式喵
 • AI 模型分工：<b>郵件摘要</b>用 <code>openai/gpt-6-luna</code>（可用 <code>EMAIL_AI_MODEL</code> secret 或 EMAIL_ACCOUNTS 的 <code>email_model</code> 覆寫）；一般<strong>一句話任務辨識</strong>維持輕量 <code>openai-fast</code> 省成本
 • 若要加強去識別化（人名、組織等），可設定 <code>REDACT_PATTERNS</code> secret，一行一個關鍵字或 <code>re:正規式</code>；送 AI 前與 AI 輸出後都會自動遮蔽

💡 喵～小提示：如果AI解析結果不正確，可以點擊「AI重新判斷喵」按鈕讓AI重新分析！`;

      await ctx.reply(helpMessage, { parse_mode: "HTML" });
    });

    // --- 新增: /email_now /email_status 指令處理 ---
    bot.command("email_now", async (ctx) => {
      await handleEmailNow(ctx, env);
    });

    bot.command("email_status", async (ctx) => {
      await handleEmailStatus(ctx, env);
    });

    // 診斷：看 AI 實際收到的信件內容
    bot.command("email_raw", async (ctx) => {
      await handleEmailRaw(ctx, env);
    });

    // --- 1. 訊息接收與分流 ---
    bot.on("message:text", async (ctx) => {
      await handleMessage(ctx, env);
    });

    // --- 7. Callback 互動處理 ---
    bot.on("callback_query:data", async (ctx) => {
      await handleCallbackQuery(ctx, env);
    });

    // --- 全域錯誤處理（之前沒設 → grammy 預設 handler 會 log 後 rethrow → Worker 500 →
    //     Telegram 重送同一筆 update，重跑整個 handler 造成重複存檔/重複編輯）---
    // benign 400（重複編輯成相同內容、callback answer 過期）略過不記；
    // 其餘錯誤只記錄不往外拋 → fetch 回 200，Telegram 不再重送。
    bot.catch((err) => {
      const inner = err?.error ?? err;
      if (isMessageNotModified(inner)) return;
      const desc = String(inner?.response?.description || inner?.description || "");
      if (inner?.error_code === 400 && /query is too old|query ID is invalid/i.test(desc)) return;
      logSendError("bot.catch", `update ${err?.ctx?.update?.update_id}`, inner);
    });

    // 使用 Grammy 的 webhook 适配器
    // 非 JSON 請求（瀏覽器直接開網址等）一律回 OK，避免 500
    let update;
    try {
      update = await request.json();
    } catch (e) {
      return new Response("OK");
    }

    // Telegram 重送防護：AI 解析慢（10-30 秒）時 Telegram 可能併發重送同一筆 update，
    // 同一 update_id 只處理一次；重複直接回 200（不是錯誤，不需要重試）。
    if (update && !(await claimUpdate(env, update.update_id))) {
      return new Response("OK");
    }

    // Telegram webhook 對慢流程（AI 解析/摘要）有超時；先回 200、流程丟背景執行，
    // 避免 Telegram 重送（update_id 去重仍是第二道防線）。
    ctx.waitUntil(bot.handleUpdate(update).catch(async (e) => {
      console.error("[webhook] handleUpdate 失敗:", e);
      await logBotEvent(env, "webhook", "handleUpdate", String(e?.message || e)).catch(() => {});
    }));
    return new Response("OK");
  },

  // --- 9. 定時任務 (Cron Trigger) ---
  async scheduled(event, env, ctx) {
    // cron 不走 fetch()，是唯一不跑 initDatabase 的入口：
    // 表不存在時 getReportState 會回 ""、saveReportState 靜默失敗，
    // 導致每日彙整每個 tick 都重發（09:00-21:00 可灌數百則）——必須先建表。
    await initDatabase(env);
    // update 去重表清理（best-effort，失敗不影響提醒/摘要）
    await cleanupProcessedUpdates(env);
    // 舊系統事件清理（14 天）
    await cleanupBotEvents(env, 14);
    const bot = new Bot(env.BOT_TOKEN);
    await processScheduledReminders(bot, env);

    // --- 每日 Email 摘要 (台北時間早上 9 點) ---
    // 三波嘗試（09:00/09:30/10:30）＋ backlog 續跑（每 5 分鐘）；成功後由 last_digest_date 去重，
    // 失敗會通知且自動重試，不會再靜默整天不發。
    // /email_now 只寫佇列旗標（webhook 不能跑長流程），這裡在任何時段都要接手。
    try {
      const nowTaipei = getNowTaipei();
      const h = nowTaipei.getUTCHours();
      const queued = await hasDigestRequest(env).catch(() => false);
      if (((h >= 9 && h <= 21) || queued) && !cronDigestBusy) {
        cronDigestBusy = true;
        try {
          await runEmailDigest(bot.api, env, { force: false, log: (s) => console.log("[email_digest cron]", s) });
        } finally {
          cronDigestBusy = false;
        }
      }
    } catch (e) {
      cronDigestBusy = false;
      console.error("[email_digest cron] 失敗:", e);
      await logBotEvent(env, "email_digest", "cron", String(e?.message || e)).catch(() => {});
    }
  }
};