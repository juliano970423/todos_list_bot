// router.js - 路由處理模組
import { Bot, InlineKeyboard } from "grammy";
import * as chrono from "chrono-node";
import { getTaskPrompt, getQueryPrompt, callAI, parseTimeLocally, parseQueryLocally, normalizeAIResult, looksLikeBatch } from "./ai.js";
import { sendConfirmation, sendBatchConfirmation, decodeBatchPayload, renderList, refreshListView, renderHistory, renderRecurringTasks, escapeHtml, unescapeHtml, recurringMatchesRange, isMessageNotModified, safeEditMessageText } from "./task.js";
import { addTodo, addTodosBatch, getTodos, deleteTodosByIds, getPendingDeleteIds, getPendingDeleteState, savePendingDeleteIds, clearPendingDelete, markTodosDone, snoozeTodo } from "./db.js";
import { TAIPEI_OFFSET, getTodayAndFutureRangeTaipei, getTodayRangeTaipei, getNowTaipei, localDateToUtcTs, formatShortDateSmart } from "./time.js";

// ============================================
// 時間解析輔助函數
// ============================================

/**
 * 解析 AI 返回的時間字符串，返回 Date 對象
 * @param {string} timeStr - AI 返回的時間字符串
 * @param {Date} refDate - 參考日期（當前時間）
 * @returns {Date|null} 解析後的日期，解析失敗返回 null
 */
function parseAITimeExpression(timeStr, refDate) {
  if (!timeStr || typeof timeStr !== 'string') return null;
  const s = timeStr.trim();
  if (!s) return null;

  const validOrNull = (d) => (d && !isNaN(d.getTime()) ? d : null);

  // 中文明確年份：YYYY年M月D日 [HH:MM]（AI 沒照格式回傳時的兜底）
  const cnYearMatch = s.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日號]?\s*(?:(\d{1,2}):(\d{2}))?/);
  if (cnYearMatch && cnYearMatch[0].length >= 4) {
    const y = parseInt(cnYearMatch[1]), m = parseInt(cnYearMatch[2]), dd = parseInt(cnYearMatch[3]);
    if (m >= 1 && m <= 12 && dd >= 1 && dd <= 31) {
      const hh = cnYearMatch[4] !== undefined ? parseInt(cnYearMatch[4]) : 0;
      const mm = cnYearMatch[5] !== undefined ? parseInt(cnYearMatch[5]) : 0;
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        const date = new Date(refDate);
        date.setFullYear(y, m - 1, dd);
        date.setHours(hh, mm, 0, 0);
        if (date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === dd) {
          return validOrNull(date);
        }
        return null;
      }
    }
  }

  // 中文相對年份：明年/去年/今年/後年/前年 M月D日 [HH:MM]
  const relYearMatch = s.match(/(明年|後年|去年|前年|今年)\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日號]?\s*(?:(\d{1,2}):(\d{2}))?/);
  if (relYearMatch) {
    let y = refDate.getFullYear();
    if (relYearMatch[1] === '明年') y += 1;
    else if (relYearMatch[1] === '後年') y += 2;
    else if (relYearMatch[1] === '去年') y -= 1;
    else if (relYearMatch[1] === '前年') y -= 2;
    const m = parseInt(relYearMatch[2]), dd = parseInt(relYearMatch[3]);
    if (m >= 1 && m <= 12 && dd >= 1 && dd <= 31) {
      const hh = relYearMatch[4] !== undefined ? parseInt(relYearMatch[4]) : 0;
      const mm = relYearMatch[5] !== undefined ? parseInt(relYearMatch[5]) : 0;
      const date = new Date(refDate);
      date.setFullYear(y, m - 1, dd);
      date.setHours(hh, mm, 0, 0);
      if (date.getFullYear() === y && date.getMonth() === m - 1 && date.getDate() === dd) {
        return validOrNull(date);
      }
      return null;
    }
  }

  // 明確年份斜線格式：YYYY/M/D [HH:MM]
  const slashYearMatch = s.match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (slashYearMatch) {
    const y = parseInt(slashYearMatch[1]), m = parseInt(slashYearMatch[2]), d = parseInt(slashYearMatch[3]);
    if (m < 1 || m > 12 || d < 1 || d > 31) return null;
    const hh = slashYearMatch[4] !== undefined ? parseInt(slashYearMatch[4]) : 0;
    const mm = slashYearMatch[5] !== undefined ? parseInt(slashYearMatch[5]) : 0;
    if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
    const date = new Date(refDate);
    date.setFullYear(y, m - 1, d);
    date.setHours(hh, mm, 0, 0);
    if (date.getFullYear() !== y || date.getMonth() !== m - 1 || date.getDate() !== d) return null;
    return validOrNull(date);
  }

  // ISO 格式 (YYYY-MM-DDTHH:mm[:ss] 或 YYYY-MM-DD HH:MM)
  // 注意：只能用「開頭就是日期」的嚴格 regex 判斷。不能用 includes('T')——
  // "Thursday 13:00" 開頭的 T 會誤入此分支 → new Date(...) 得 Invalid → 回 null，
  // chrono 根本沒機會執行（實錘 bug：每週四任務 time "Thursday 13:00" 變「無法解析」）。
  if (/^\d{4}-\d{1,2}-\d{1,2}/.test(s)) {
    // YYYY-MM-DD [HH:MM]（含空格分隔也支援）
    const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
    if (isoMatch) {
      const y = parseInt(isoMatch[1]), m = parseInt(isoMatch[2]), d = parseInt(isoMatch[3]);
      if (m < 1 || m > 12 || d < 1 || d > 31) return null;
      const hh = isoMatch[4] !== undefined ? parseInt(isoMatch[4]) : 0;
      const mm = isoMatch[5] !== undefined ? parseInt(isoMatch[5]) : 0;
      if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return null;
      const date = new Date(refDate);
      date.setFullYear(y, m - 1, d);
      date.setHours(hh, mm, 0, 0);
      // 避免月份溢出（例如 2/30 變成 3/2）：檢查回繞
      if (date.getMonth() !== m - 1 || date.getDate() !== d) return null;
      return validOrNull(date);
    }
    return validOrNull(new Date(s));
  }

  // MM-DD 格式（嚴格匹配才走此分支，避免 "not-a-time" 誤入）
  const mdMatch = s.match(/^(\d{1,2})-(\d{1,2})$/);
  if (mdMatch) {
    const monthNum = parseInt(mdMatch[1]);
    const dayNum = parseInt(mdMatch[2]);
    if (monthNum < 1 || monthNum > 12 || dayNum < 1 || dayNum > 31) return null;
    let date = new Date(refDate);
    date.setMonth(monthNum - 1, dayNum);
    date.setHours(0, 0, 0, 0);
    if (date.getMonth() !== monthNum - 1 || date.getDate() !== dayNum) return null;
    if (date.getTime() <= refDate.getTime()) {
      date = new Date(refDate);
      date.setFullYear(date.getFullYear() + 1, monthNum - 1, dayNum);
      date.setHours(0, 0, 0, 0);
      if (date.getMonth() !== monthNum - 1 || date.getDate() !== dayNum) return null;
    }
    return validOrNull(date);
  }

  let parsedDate = null;

  // today HH:MM
  if (timeStr.includes('today')) {
    const timeMatch = timeStr.match(/today\s*(\d{1,2}):(\d{2})/);
    parsedDate = new Date(refDate);
    if (timeMatch) {
      parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
    } else {
      parsedDate.setHours(0, 0, 0, 0);
    }
  }
  // tomorrow HH:MM
  else if (timeStr.includes('tomorrow')) {
    const timeMatch = timeStr.match(/tomorrow\s*(\d{1,2}):(\d{2})/);
    parsedDate = new Date(refDate);
    parsedDate.setDate(parsedDate.getDate() + 1);
    if (timeMatch) {
      parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
    } else {
      parsedDate.setHours(0, 0, 0, 0);
    }
  }
  // in N days HH:MM
  else if (timeStr.includes('in ') && timeStr.includes(' days')) {
    const dayMatch = timeStr.match(/in (\d+) days/);
    const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})/);
    if (dayMatch) {
      parsedDate = new Date(refDate);
      parsedDate.setDate(parsedDate.getDate() + parseInt(dayMatch[1]));
      if (timeMatch) {
        parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
      } else {
        parsedDate.setHours(0, 0, 0, 0);
      }
    }
  }
  // 今天 HH:MM
  else if (timeStr.includes('今天')) {
    const timeMatch = timeStr.match(/今天\s*(\d{1,2}):(\d{2})/);
    parsedDate = new Date(refDate);
    if (timeMatch) {
      parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
    } else {
      parsedDate.setHours(0, 0, 0, 0);
    }
  }
  // 明天 HH:MM
  else if (timeStr.includes('明天')) {
    const timeMatch = timeStr.match(/明天\s*(\d{1,2}):(\d{2})/);
    parsedDate = new Date(refDate);
    parsedDate.setDate(parsedDate.getDate() + 1);
    if (timeMatch) {
      parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
    } else {
      parsedDate.setHours(0, 0, 0, 0);
    }
  }
  // N 天後 HH:MM
  else if (timeStr.includes('天後')) {
    const dayMatch = timeStr.match(/(\d+) 天後/);
    const timeMatch = timeStr.match(/(\d{1,2}):(\d{2})/);
    if (dayMatch) {
      parsedDate = new Date(refDate);
      parsedDate.setDate(parsedDate.getDate() + parseInt(dayMatch[1]));
      if (timeMatch) {
        parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
      } else {
        parsedDate.setHours(0, 0, 0, 0);
      }
    }
  }
  // 純時間 HH:MM
  else if (/^\d{1,2}:\d{2}$/.test(timeStr.trim())) {
    const [hour, minute] = timeStr.trim().split(':').map(Number);
    parsedDate = new Date(refDate);
    parsedDate.setHours(hour, minute, 0, 0);
    if (parsedDate.getTime() < refDate.getTime()) {
      parsedDate.setDate(parsedDate.getDate() + 1);
    }
  }
  // 英文星期名（可含 next/this 前綴與可選 HH:MM），例："Thursday 13:00"、"Friday"、"next Monday 21:00"
  // （不依賴 chrono：本地直接算下一次該星期幾，與 weekly:X 規則語意一致）
  else if (/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(s)) {
    const wdMatch = s.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
    const timeMatch = s.match(/(\d{1,2}):(\d{2})/);
    const isoMap = { monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6, sunday: 7 };
    const targetISO = isoMap[wdMatch[1].toLowerCase()];
    parsedDate = new Date(refDate);
    const curISO = parsedDate.getDay() === 0 ? 7 : parsedDate.getDay();
    let offset = (targetISO - curISO + 7) % 7;
    if (offset === 0) offset = 7; // 今天就是該星期 → 推到下週（forwardDate 語意）
    parsedDate.setDate(parsedDate.getDate() + offset);
    if (timeMatch) {
      parsedDate.setHours(parseInt(timeMatch[1]), parseInt(timeMatch[2]), 0, 0);
      if (parsedDate.getTime() <= refDate.getTime()) parsedDate.setDate(parsedDate.getDate() + 7);
    }
  }
  // 其他：使用 chrono 解析
  else {
    const results = chrono.parse(timeStr, refDate, { forwardDate: true });
    if (results.length > 0) {
      parsedDate = results[0].date();
    } else {
      parsedDate = new Date(timeStr);
    }
  }

  if (parsedDate && !isNaN(parsedDate.getTime())) {
    return parsedDate;
  }
  return null;
}

/**
 * 把只帶 HH:MM 的時間對齊到 weekly:X 規則指定的星期
 * （例：weekly:4 + "13:00" 在週二解析 → 下個週四 13:00，而不是本週二 13:00）
 * @param {Date} date - 已解析的時間（含 HH:MM）
 * @param {string} rule - weekly:X 格式
 * @param {Date} refDate - 參考時間
 * @returns {Date} 對齊後的時間
 */
function alignDateToWeekly(date, rule, refDate) {
  const days = String((rule.split(':')[1] || '')).split(',').map(Number).filter(n => n >= 1 && n <= 7);
  if (!days.length) return date;
  const d = new Date(date);
  const curISO = d.getDay() === 0 ? 7 : d.getDay();
  // 今天就是規則星期且時刻未過 → 直接用今天
  if (days.includes(curISO) && d.getTime() > refDate.getTime()) return d;
  for (let offset = 1; offset <= 7; offset++) {
    const iso = ((curISO - 1 + offset) % 7) + 1;
    if (days.includes(iso)) {
      d.setDate(d.getDate() + offset);
      return d;
    }
  }
  return d;
}

/**
 * 根據週期規則計算下一個執行時間
 * @param {string} rule - 週期規則 (daily, weekly:1,2,3, monthly:15, yearly:01-01)
 * @param {Date} refDate - 參考日期
 * @returns {Date} 下一個執行時間
 */
function calculateNextFromRule(rule, refDate) {
  let date = new Date(refDate);

  if (rule === 'daily') {
    date.setDate(date.getDate() + 1);
  } else if (rule.startsWith('weekly:')) {
    const days = rule.split(':')[1].split(',').map(Number);
    const currentDayISO = date.getDay() === 0 ? 7 : date.getDay();
    let offset = 1;
    while (offset <= 7) {
      let potentialDay = (currentDayISO + offset) % 7;
      if (potentialDay === 0) potentialDay = 7;
      if (days.includes(potentialDay)) {
        date.setDate(date.getDate() + offset);
        break;
      }
      offset++;
    }
  } else if (rule.startsWith('monthly:')) {
    const dayOfMonth = parseInt(rule.split(':')[1]);
    if (date.getDate() < dayOfMonth) {
      date.setDate(dayOfMonth);
    } else {
      date.setMonth(date.getMonth() + 1);
      date.setDate(dayOfMonth);
    }
  } else if (rule.startsWith('yearly:')) {
    const [month, day] = rule.split(':')[1].split('-').map(Number);
    date.setMonth(month - 1);
    date.setDate(day);
    if (date.getTime() <= refDate.getTime()) {
      date.setFullYear(date.getFullYear() + 1);
    }
  }

  return date;
}

/**
 * 確保週期性任務的時間在未來
 */
function ensureFutureDate(date, rule, refDate) {
  if (!rule) return date;
  if (date.getTime() > refDate.getTime()) return date;

  const newDate = new Date(date);
  if (rule.startsWith('yearly:')) {
    newDate.setFullYear(newDate.getFullYear() + 1);
  } else if (rule.startsWith('monthly:')) {
    newDate.setMonth(newDate.getMonth() + 1);
  } else if (rule.startsWith('weekly:')) {
    newDate.setDate(newDate.getDate() + 7);
  } else if (rule === 'daily') {
    newDate.setDate(newDate.getDate() + 1);
  }
  return newDate;
}

// ============================================
// 批次邏輯驗證 (各種邏輯錯誤檢查)
// ============================================

/**
 * 檢查 rule 格式是否合法
 * @returns {string|null} 錯誤訊息，合法回傳 null
 */
function validateRuleFormat(rule) {
  if (!rule || rule === 'null' || rule === 'none') return null;
  if (rule === 'daily') return null;
  if (rule.startsWith('weekly:')) {
    const part = rule.split(':')[1];
    if (!part) return `週期規則錯誤：${rule}（缺少星期）`;
    const days = part.split(',').map(s => s.trim()).filter(Boolean);
    if (!days.length) return `週期規則錯誤：${rule}（星期為空）`;
    for (const d of days) {
      const n = Number(d);
      if (!Number.isInteger(n) || n < 1 || n > 7) {
        return `週期規則錯誤：${rule}（星期須為 1-7，1=週一..7=週日）`;
      }
    }
    if (new Set(days).size !== days.length) return `週期規則錯誤：${rule}（星期重複）`;
    return null;
  }
  if (rule.startsWith('monthly:')) {
    const day = Number(rule.split(':')[1]);
    if (!Number.isInteger(day) || day < 1 || day > 31) {
      return `週期規則錯誤：${rule}（每月日期須為 1-31）`;
    }
    return null;
  }
  if (rule.startsWith('yearly:')) {
    const md = rule.split(':')[1];
    if (!md || !/^\d{1,2}-\d{1,2}$/.test(md)) {
      return `週期規則錯誤：${rule}（格式應為 yearly:MM-DD，如 yearly:01-01）`;
    }
    const [m, d] = md.split('-').map(Number);
    if (m < 1 || m > 12) return `週期規則錯誤：${rule}（月份須為 1-12）`;
    const maxDay = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];
    if (d < 1 || d > maxDay) return `週期規則錯誤：${rule}（${m}月沒有${d}日）`;
    return null;
  }
  return `不支援的週期規則：${rule}（僅支援 daily / weekly:X / monthly:X / yearly:MM-DD）`;
}

function normalizeTaskKey(task) {
  return String(task || "").trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * 對 AI 回傳的原始 tasks 做程式化驗證與正規化，計算 remindTs。
 * 檢查項目：
 * 1.空任務/過長 2.time無法解析 3.過去時間(單次) 4.rule格式錯誤
 * 5.rule與time不一致 6.isAllDay不一致(自動修正) 7.批次內重複 8.與DB重複
 * 9.無期限提醒 10.數量上限 11.任務名殘留時間詞
 */
function validateBatchItems(rawTasks, refDate, existingTodos = []) {
  const nowUtcTs = Math.floor(Date.now() / 1000);
  let list = Array.isArray(rawTasks) ? rawTasks.slice(0, 10) : [];
  const truncated = Array.isArray(rawTasks) && rawTasks.length > 10;

  const validated = list.map((raw, idx) => {
    const errors = [];
    const warnings = [];
    let task = String(raw.task ?? "").trim().replace(/\s+/g, " ");
    if (!task) {
      errors.push("任務內容為空，已略過");
    }
    if (task.length > 200) {
      task = task.slice(0, 200);
      warnings.push("任務名稱過長，已截斷為200字");
    }
    // 任務名殘留時間詞（含年份詞）
    if (task && /明天|今天|後天|昨天|每天|每週|每月|每年|明年|去年|今年|後年|前年|tomorrow|today|daily|weekly|\d{4}年/.test(task)) {
      warnings.push("任務名稱疑似殘留時間詞（含年份），請確認 AI 是否清除乾淨");
    }

    let rule = raw.rule;
    if (rule === 'none' || rule === 'null' || rule === '') rule = null;
    if (typeof rule === 'string') rule = rule.trim();
    else if (rule) rule = String(rule);
    else rule = null;

    const ruleErr = validateRuleFormat(rule);
    if (ruleErr) errors.push(ruleErr);

    let remindTs = -1;
    let allDay = raw.isAllDay ? 1 : 0;
    const timeStr = (raw.time === undefined || raw.time === '') ? null : raw.time;

    if (timeStr === null || timeStr === undefined) {
      if (rule && !ruleErr) {
        try {
          const date = calculateNextFromRule(rule, refDate);
          remindTs = localDateToUtcTs(date);
          if (!raw.isAllDay) allDay = 0; else allDay = 1;
        } catch (e) {
          errors.push(`無法依規則計算下次時間：${e.message}`);
        }
      } else if (!rule) {
        remindTs = -1;
        allDay = 1;
        if (task) warnings.push("無指定時間，將存為無期限任務");
      }
    } else if (typeof timeStr !== 'string') {
      errors.push(`時間格式錯誤（須為字串）：${String(timeStr)}`);
    } else {
      const date = parseAITimeExpression(timeStr, refDate);
      if (!date) {
        errors.push(`時間「${timeStr}」無法解析`);
      } else {
        // isAllDay 一致性：含 HH:MM 必為非全天；無 HH:MM 必為全天
        // （chrono 對純日期預設補 12:00，沒有時刻就不可顯示具體時間；
        //  週期任務也一樣，沒說幾點就是全天）
        const hasHM = /(\d{1,2}):(\d{2})/.test(timeStr);
        if (hasHM && allDay) {
          allDay = 0;
          warnings.push("含具體時刻，已自動改為非全天");
        }
        if (!hasHM && !allDay) {
          allDay = 1;
          warnings.push("無具體時刻，已自動改為全天");
        }
        let finalDate = date;
        if (rule && !ruleErr) {
          // 時間只有 HH:MM（無日期/星期）且規則是 weekly:X → 對齊到規則星期的同時刻
          // （例：週二輸入「每週四下午一點」→ AI 應回 time:"13:00" + rule:"weekly:4"，
          //   第一次提醒必須是週四 13:00，不是本週二 13:00）
          if (rule.startsWith('weekly:') && /^\d{1,2}:\d{2}$/.test(timeStr.trim())) {
            finalDate = alignDateToWeekly(date, rule, refDate);
          } else {
            finalDate = ensureFutureDate(date, rule, refDate);
          }
        }
        if (!finalDate || isNaN(finalDate.getTime())) {
          errors.push(`時間「${timeStr}」計算結果無效`);
        } else {
          remindTs = localDateToUtcTs(finalDate);
          if (!Number.isFinite(remindTs)) {
            errors.push(`時間「${timeStr}」計算結果無效`);
            remindTs = -1;
          }
        }

        // 單次任務過去時間檢查（60 秒寬限）
        // 全天任務（無 HH:MM）的 remindAt 落在當日 00:00（或 chrono 補的 12:00），
        // 「今天」照 0 點判必定過期（例：今天晚上寫 webwork → today 00:00 → 被誤擋）。
        // 全天改用「該日期的 23:59:59」判定：當天還沒結束就不算過去；昨天以前仍擋。
        if (!rule && remindTs !== -1) {
          let checkTs = remindTs;
          if (allDay && finalDate && !isNaN(finalDate.getTime())) {
            const endOfDay = new Date(finalDate);
            endOfDay.setHours(23, 59, 59, 0);
            checkTs = localDateToUtcTs(endOfDay);
          }
          if (checkTs <= nowUtcTs - 60) {
            errors.push("時間已過去（單次任務不可為過去時間）");
          }
        }
        // rule 與 time 週期一致性（warning，不擋存）
        if (rule && !ruleErr && remindTs !== -1) {
          try {
            if (rule.startsWith('weekly:')) {
              const days = rule.split(':')[1].split(',').map(Number);
              const iso = finalDate.getDay() === 0 ? 7 : finalDate.getDay();
              if (!days.includes(iso)) {
                warnings.push(`日期星期(${iso})與週期 ${rule} 不完全相符，已自動順延請確認`);
              }
            } else if (rule.startsWith('monthly:')) {
              const dom = parseInt(rule.split(':')[1]);
              if (finalDate.getDate() !== dom) {
                warnings.push(`日期(${finalDate.getDate()}日)與每月${dom}日不符，請確認`);
              }
            } else if (rule.startsWith('yearly:')) {
              const [mm, dd] = rule.split(':')[1].split('-').map(Number);
              if (finalDate.getMonth() + 1 !== mm || finalDate.getDate() !== dd) {
                warnings.push(`日期與每年 ${mm}-${dd} 不符，請確認`);
              }
            }
          } catch (e) { /* 一致性檢查失敗不擋存 */ }
        }
      }
    }

    return {
      task: task || "未命名任務",
      remindAt: remindTs,
      cronRule: rule,
      allDay,
      rawTime: timeStr,
      errors,
      warnings,
      valid: errors.length === 0 && !!task
    };
  });

  // 批次內重複檢查
  const seen = new Map();
  validated.forEach((it, idx) => {
    if (!it.valid) return;
    const key = `${normalizeTaskKey(it.task)}|${it.remindAt}|${it.cronRule || ''}`;
    if (seen.has(key)) {
      it.errors.push(`與第 ${seen.get(key) + 1} 筆重複`);
      it.valid = false;
    } else {
      seen.set(key, idx);
    }
  });

  // 與 DB 既有任務重複檢查（warning，不擋存）
  if (existingTodos && existingTodos.length) {
    validated.forEach((it) => {
      if (!it.valid) return;
      const dup = existingTodos.find(t =>
        t.status === 0 &&
        normalizeTaskKey(t.task) === normalizeTaskKey(it.task) &&
        Number(t.remind_at) === Number(it.remindAt)
      );
      if (dup) it.warnings.push("與既有未完成任務重複，請確認是否仍要新增");
    });
  }

  if (truncated) {
    validated.push({
      task: "(已截斷)",
      remindAt: -1,
      cronRule: null,
      allDay: 1,
      rawTime: null,
      errors: ["一次最多 10 筆，超過部分已忽略"],
      warnings: [],
      valid: false
    });
  }

  return validated;
}

/**
 * 從批次確認訊息文本中提取 BATCH_DATA payload
 */
function extractBatchDataFromMessage(msgText) {
  if (!msgText) throw new Error("找不到確認訊息");
  const m = msgText.match(/BATCH_DATA:([A-Za-z0-9\-_]+)/);
  if (!m) throw new Error("找不到批次資料 (BATCH_DATA)，訊息可能過舊");
  return decodeBatchPayload(m[1]);
}

// 處理訊息的路由
async function handleMessage(ctx, env) {
  const text = ctx.message.text;

  // 指令分流
  if (text.startsWith('/list')) return await handleQuery(ctx, env, text, "list");
  if (text.startsWith('/history')) return await handleQuery(ctx, env, text, "history");

  // 疑似多筆 -> 直接走 AI 批次流程（避免本地單筆解析只抓到第一筆）
  if (looksLikeBatch(text)) {
    return await processTaskWithAI(ctx, env, text);
  }

  // 優先本地解析（單筆快速路徑）
  const local = parseTimeLocally(text);

  if (local) {
    // 本地解析成功
    await sendConfirmation(ctx, {
      task: local.task,
      remindAt: local.utcTimestamp,
      cronRule: null,
      allDay: 0,
      source: '⚡ 本地快速解析',
      originalText: text
    });
  } else {
    // 本地解析失敗，fallback 到 AI
    return await processTaskWithAI(ctx, env, text);
  }
}

// --- 2. AI 處理核心 (批次版：一次新增多筆 + 邏輯錯誤檢查) ---
async function processTaskWithAI(ctx, env, text, isRejudgment = false) {
  let waitMsg;

  if (!isRejudgment) {
    waitMsg = await ctx.reply("🤖 喵～正在思考與解析中...");
  }

  const refDate = getNowTaipei();

  try {
    const prompt = getTaskPrompt(text, refDate);
    const { json, rawContent } = await callAI(env, prompt);

    // 正規化為陣列（相容舊版單筆）
    let rawTasks = normalizeAIResult(json);
    if (!rawTasks.length) {
      throw new Error(`AI 未回傳任何任務。原始回應：${rawContent?.substring(0, 200) || "無內容"}`);
    }
    // 空任務名 fallback：用原文兜底，避免整批失敗
    rawTasks = rawTasks.map(r => {
      if (!r.task || !String(r.task).trim()) {
        return { ...r, task: text.replace(/提醒我|記得|每週|每天|幫我/g, "").trim().slice(0, 50) || "未命名任務" };
      }
      return r;
    });

    // yearly 特殊修正：沿用舊邏輯，用 chrono 重算 yearly 時間
    rawTasks = rawTasks.map(r => {
      if (r.rule && String(r.rule).startsWith('yearly:') && r.time) {
        const results = chrono.parse(String(r.time), refDate, { forwardDate: true });
        if (results.length > 0) {
          let date = results[0].date();
          if (date.getTime() <= refDate.getTime()) {
            date.setFullYear(date.getFullYear() + 1);
          }
          // 將修正後的日期轉回可解析字串？這裡保留原 time，驗證階段會用 parseAITimeExpression + ensureFutureDate 處理；
          // 若 chrono 解析明顯不同，驗證階段已足夠。此處不強制改寫，避免破壞 AI 的 HH:MM。
        }
      }
      return r;
    });

    // 取既有任務做重複檢查（失敗不擋流程）
    let existingTodos = [];
    try {
      const uid = ctx.from?.id?.toString();
      if (uid) existingTodos = await getTodos(env, uid, 0);
    } catch (e) {
      console.error("[batch] 讀取既有任務失敗，略過重複檢查:", e.message);
    }

    const validated = validateBatchItems(rawTasks, refDate, existingTodos);
    const debugRaw = JSON.stringify(json).slice(0, 1200);

    // 反射重試：輸入含考試/作業/繳交類關鍵字，但有效結果完全沒命中任何一筆
    // → 補一句「你漏了」的加強提示重跑一次（同一模型），拿命中率更高或有效筆數更多的結果
    let finalValidated = validated;
    let finalDebugRaw = debugRaw;
    const CARE_RE = /期中|期末|考試|考卷|小考|隨堂|測驗|quiz|exam|midterm|final|作業|功課|homework|assignment|報告|essay|繳交|繳費|繳納|截止|due\b|deadline/i;
    if (CARE_RE.test(text) && !validated.some(v => v.valid && CARE_RE.test(v.task))) {
      try {
        const retryPrompt = prompt +
          "\n\n# CRITICAL RETRY NOTE:\n" +
          "Your previous answer MISSED at least one exam/homework/deadline item that IS present in USER INPUT.\n" +
          "Re-extract EVERY actionable item (考試/作業/報告/繳交/繳費/截止/簽到), each WITH its date/time from the input.\n" +
          "Do not drop any of them. Output the full tasks array again.";
        const retry = await callAI(env, retryPrompt);
        const retryTasks = normalizeAIResult(retry.json);
        if (retryTasks.length) {
          const retryValidated = validateBatchItems(retryTasks, refDate, existingTodos);
          const retryValid = retryValidated.filter(v => v.valid);
          const origValidCount = validated.filter(v => v.valid).length;
          const retryHasCare = retryValid.some(v => CARE_RE.test(v.task));
          if (retryHasCare || retryValid.length > origValidCount) {
            finalValidated = retryValidated;
            finalDebugRaw = JSON.stringify(retry.json).slice(0, 1200);
          }
        }
      } catch (e) {
        console.error("[batch] 重試失敗，沿用原結果:", e.message);
      }
    }

    // 刪除等待訊息
    if (!isRejudgment && waitMsg) {
      await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});
    }

    const source = isRejudgment ? '🧠 AI (重新判斷)' : '🧠 AI';

    // 單筆且有效 -> 沿用舊版單筆確認 UI（體驗不變）
    if (finalValidated.length === 1 && finalValidated[0].valid) {
      const v = finalValidated[0];
      // 若有 warnings，拼到 source 讓使用者看到（單筆 UI 無警告欄）
      const warnSuffix = v.warnings.length ? ` (${v.warnings.join("；").slice(0, 200)})` : "";
      await sendConfirmation(ctx, {
        task: v.task,
        remindAt: v.remindAt,
        cronRule: v.cronRule,
        allDay: v.allDay,
        source: source + warnSuffix,
        originalText: text,
        debugRaw: finalDebugRaw
      });
      return;
    }

    // 多筆，或單筆但有錯誤 -> 批次確認 UI（含各種邏輯錯誤顯示）
    await sendBatchConfirmation(ctx, finalValidated, {
      source,
      originalText: text,
      debugRaw: finalDebugRaw
    });

  } catch (e) {
    console.error("AI 處理錯誤:", e);
    // 發生錯誤時，回傳完整的錯誤訊息與原始資料供排查
    const errorMsg = `⚠️ <b>喵嗚～解析發生錯誤了</b>\n\n` +
                     `❌ <b>錯誤原因：</b> ${escapeHtml(e.message).slice(0, 1500)}\n` +
                     `📄 <b>原始回應：</b>\n<pre>${escapeHtml(String(e.rawContent || "無內容")).slice(0, 3000)}</pre>`;

    // Handle error message based on context
    if (isRejudgment) {
      // If this is a re-judgment from callback, edit the current message
      await safeEditMessageText(ctx, errorMsg, { parse_mode: "HTML" });
    } else {
      // Otherwise, edit the wait message
      if (waitMsg) {
        try {
          await ctx.api.editMessageText(ctx.chat.id, waitMsg.message_id, errorMsg, { parse_mode: "HTML" });
        } catch (e) {
          // not-modified = 畫面已是這段錯誤（重試/重複編輯），不補發新訊息
          if (isMessageNotModified(e)) return;
          // 其他編輯失敗（訊息不存在）：補發新訊息，確保使用者看得到錯誤
          await ctx.reply(errorMsg, { parse_mode: "HTML" }).catch(() => {});
        }
      }
    }
  }
}

// --- 3. 查詢處理 (List/History) ---
async function handleQuery(ctx, env, text, mode) {
  const queryText = text.replace(/^\/(list|history)\s*/, "").trim();

  // 新增 history 清空功能
  if (mode === "history" && queryText.toLowerCase() === "clear") {
    const userId = ctx.from.id.toString();
    try {
      await deleteTodosByStatus(env, userId, 1); // 刪除 status=1 的歷史記錄
      return await ctx.reply("🗑️ 喵～已清空所有歷史記錄！", { parse_mode: "HTML" });
    } catch (e) {
      return await ctx.reply(`❌ 喵嗚～清空歷史記錄失敗：${e.message}`, { parse_mode: "HTML" });
    }
  }

  if (!queryText) {
      if (mode === "list") {
          // 無參數時顯示今天及未來 7 天的待辦事項
          const { start, end } = getTodayAndFutureRangeTaipei(7);
          return await renderList(ctx, env, "近期一週", start, end, null);
      } else {
          return await renderHistory(ctx, env, "最近");
      }
  }

  // 特殊處理例行性任務查詢
  if (queryText.toLowerCase().includes('例行') ||
      queryText.toLowerCase().includes('重複') ||
      queryText.toLowerCase().includes('每') ||
      queryText.toLowerCase().includes('daily') ||
      queryText.toLowerCase().includes('weekly') ||
      queryText.toLowerCase().includes('monthly') ||
      queryText.toLowerCase().includes('yearly')) {

    const userId = ctx.from.id.toString();
    const results = await getTodos(env, userId, 0);
    const recurringTasks = results.filter(t => t.cron_rule && t.cron_rule !== 'none' && t.cron_rule !== null);

    return await renderRecurringTasks(ctx, env, recurringTasks);
  }

  // 嘗試本地解析（混合架構）
  const localQuery = parseQueryLocally(queryText);

  if (localQuery) {
    // 本地解析成功，直接使用
    if (mode === "list") {
      // 創建一個包含時間範圍信息的對象
      const timeRangeInfo = {
        label: localQuery.label,
        start: localQuery.start,
        end: localQuery.end,
        source: '⚡ 本地快速解析',
        originalQuery: queryText
      };
      return await renderList(ctx, env, localQuery.label, localQuery.start, localQuery.end, timeRangeInfo);
    } else {
      return await renderHistory(ctx, env, localQuery.label, localQuery.start, localQuery.end);
    }
  }

  // 本地解析失敗，使用 AI
  const waitMsg = await ctx.reply("🔍 喵～查詢範圍中...");
  const now = getNowTaipei();

  try {
    const prompt = getQueryPrompt(queryText, now);
    const { json, rawContent } = await callAI(env, prompt);

    await ctx.api.deleteMessage(ctx.chat.id, waitMsg.message_id).catch(() => {});

    // 使用本地解析函數計算 AI 提取的 timeExpression
    const parsedRange = parseQueryLocally(json.timeExpression);

    if (parsedRange) {
      if (mode === "list") {
        // 創建一個包含時間範圍信息的對象
        const timeRangeInfo = {
          label: json.label,
          start: parsedRange.start,
          end: parsedRange.end,
          source: '🧠 AI 解析',
          originalQuery: queryText,
          aiExtracted: json.timeExpression,
          aiRaw: rawContent
        };
        await renderList(ctx, env, json.label, parsedRange.start, parsedRange.end, timeRangeInfo);
      } else {
        await renderHistory(ctx, env, json.label, parsedRange.start, parsedRange.end);
      }
    } else {
      // 如果本地解析也失敗，回退到顯示錯誤
      await ctx.reply(`❌ 喵嗚～無法解析時間範圍：${escapeHtml(json.timeExpression || "(空)")}`, { parse_mode: "HTML" });
    }
  } catch (e) {
    // 直接報告錯誤，不進行任何包裝
    console.error("AI Query Error:", e);

    // 直接顯示原始錯誤資訊（技術性）
    const errorMsg = `❌ 喵嗚～查詢出錯了\n\n` +
                     `<code>${escapeHtml(e.name || "Error")}: ${escapeHtml(e.message || "未知錯誤")}</code>\n` +
                     `${e.stack ? `\nStack:\n<code>${escapeHtml(String(e.stack)).slice(0, 1500)}</code>` : ''}\n` +
                     `${e.rawContent ? `\nRaw response (first 200 chars):\n<code>${escapeHtml(String(e.rawContent).substring(0, 200))}</code>` : ''}`;

    // 如果是 re-judgment context，編輯當前訊息；否則編輯等待訊息
    if (waitMsg) {
      try {
        await ctx.api.editMessageText(ctx.chat.id, waitMsg.message_id, errorMsg, { parse_mode: "HTML" });
      } catch (e) {
        // not-modified = 畫面已是這段錯誤，不補發新訊息
        if (!isMessageNotModified(e)) await ctx.reply(errorMsg, { parse_mode: "HTML" });
      }
    } else {
      await ctx.reply(errorMsg, { parse_mode: "HTML" });
    }
  }
}

// 解析 pending_delete.context 裡存的「來源清單」資訊（mg:<start>|<end>|<pid>|<label>）
// 進入管理模式時寫入；刪除/標完成後用它把原本的 list 訊息就地重畫
function parseMgContext(context) {
  if (!context || typeof context !== "string" || !context.startsWith("mg:")) return null;
  const parts = context.slice(3).split("|");
  const start = parseInt(parts[0]) || null;
  const end = parseInt(parts[1]) || null;
  const pid = parseInt(parts[2]) || null;
  let label = "任務清單";
  if (parts[3]) {
    try { label = decodeURIComponent(parts[3]) || "任務清單"; } catch { label = "任務清單"; }
  }
  return { start, end, pid, label };
}

// 提醒訊息改成「任務（已完成）／（明天再提醒）」並移除按鈕
async function markReminderDone(ctx, suffix) {
  const orig = ctx.callbackQuery?.message?.text || "";
  let taskHtml = "";
  const m = orig.match(/👉\s*([\s\S]*)$/);
  if (m) {
    taskHtml = m[1].trim();
  } else {
    // 兼容更舊格式：去掉標頭與時間行
    taskHtml = orig.replace(/^🔔\s*<b>提醒時間到！<\/b>\s*/i, "").replace(/^📅[^\n]*\n?/, "").trim();
  }
  const text = taskHtml ? `${taskHtml}（${suffix}）` : `✅ ${suffix}`;
  await safeEditMessageText(ctx, text, { parse_mode: "HTML", reply_markup: { inline_keyboard: [] } });
}

// 處理回調查詢的路由
async function handleCallbackQuery(ctx, env) {
  const data = ctx.callbackQuery.data;
  const userId = ctx.from.id.toString();

  // 先回應 callback，避免使用者端轉圈圈；之後再重複 answer 也會被 catch 吞掉
  const answerCb = (text) => ctx.answerCallbackQuery(text).catch(() => {});
  await answerCb();

  // 就地編輯的安全版（not-modified 靜默略過、其餘記錄不中斷 handler）
  const editMsg = (text, options) => safeEditMessageText(ctx, text, options);

  if (data === "cancel") {
    await clearPendingDelete(env, userId).catch(() => {});
    return editMsg("喵～已取消操作。");
  }

  // 儲存邏輯
  if (data.startsWith("sv|")) {
    const [_, ts, rule, allDay] = data.split("|");
    // 從原始訊息中提取任務名稱 (使用 Regex 抓取 "📝 內容：" 後面的字)
    const match = ctx.callbackQuery.message.text.match(/內容：(.+)/);
    // 冪等守衛：確認訊息已被處理過（文字已不是確認 UI）→ 不重複存檔。
    // 否則會插入一筆「未命名任務」垃圾資料並誤報「資料庫錯誤」
    if (!match) return answerCb("喵～這個確認已處理過了喵");
    // 訊息中的任務文字已 escapeHtml，回存前先還原
    const taskName = unescapeHtml(match[1].trim()).slice(0, 200);

    try {
      await addTodo(env, userId, taskName, ts, rule, allDay);
      return editMsg(`✅ 喵～已儲存任務：<b>${escapeHtml(taskName)}</b>`, { parse_mode: "HTML" });
    } catch (e) {
      return editMsg(`❌ 喵嗚～資料庫錯誤：${e.message}`);
    }
  }

  // 批次儲存：全部有效任務一次寫入
  if (data === "svall") {
    const msgText = ctx.callbackQuery.message.text || ctx.callbackQuery.message.caption || "";
    // 冪等守衛：確認訊息已被處理過（無 BATCH_DATA）→ 不重複存檔、不誤報失敗
    if (!/BATCH_DATA:/.test(msgText)) return answerCb("喵～這個確認已處理過了喵");
    try {
      const items = extractBatchDataFromMessage(msgText);
      if (!items.length) return answerCb("喵～沒有可儲存的任務");
      await addTodosBatch(env, userId, items);
      const names = items.map((t, i) => `${i + 1}. ${t.task}`).join("\n");
      return editMsg(`✅ 喵～已批次儲存 ${items.length} 筆任務：\n${names}`.slice(0, 3500));
    } catch (e) {
      console.error("[svall] error:", e);
      return editMsg(`❌ 喵嗚～批次儲存失敗：${e.message}`);
    }
  }

  // 批次儲存：只存其中一筆（valid 索引）
  if (data.startsWith("svone|")) {
    const idx = parseInt(data.split("|")[1]);
    const msgText = ctx.callbackQuery.message.text || ctx.callbackQuery.message.caption || "";
    // 冪等守衛：確認訊息已被處理過 → 不重複存檔、不誤報失敗
    if (!/BATCH_DATA:/.test(msgText)) return answerCb("喵～這個確認已處理過了喵");
    try {
      const items = extractBatchDataFromMessage(msgText);
      if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
        return answerCb("喵～索引無效");
      }
      await addTodosBatch(env, userId, [items[idx]]);
      return editMsg(`✅ 喵～已儲存第 ${idx + 1} 筆：<b>${escapeHtml(items[idx].task)}</b>`, { parse_mode: "HTML" });
    } catch (e) {
      console.error("[svone] error:", e);
      return editMsg(`❌ 喵嗚～儲存失敗：${e.message}`);
    }
  }

  // ---- 信箱摘要批次轉待辦 (EMAIL_BATCH_DATA) ----
  function extractEmailBatchData(msgText) {
    if (!msgText) throw new Error("找不到確認訊息");
    const m = msgText.match(/EMAIL_BATCH_DATA:([A-Za-z0-9\-_]+)/);
    if (!m) throw new Error("找不到批次資料 (EMAIL_BATCH_DATA)，訊息可能過舊");
    return decodeBatchPayload(m[1]);
  }

  if (data === "emsvall") {
    const msgText = ctx.callbackQuery.message.text || ctx.callbackQuery.message.caption || "";
    // 冪等守衛：確認訊息已被處理過 → 不重複存檔、不誤報失敗
    if (!/EMAIL_BATCH_DATA:/.test(msgText)) return answerCb("喵～這個確認已處理過了喵");
    try {
      const items = extractEmailBatchData(msgText);
      if (!items.length) return answerCb("喵～沒有可儲存的待辦");
      await addTodosBatch(env, userId, items);
      const names = items.map((t, i) => `${i + 1}. ${t.task}`).join("\n");
      return editMsg(`✅ 喵～已把信件待辦儲存 ${items.length} 筆：\n${names}`.slice(0, 3500));
    } catch (e) {
      console.error("[emsvall] error:", e);
      return editMsg(`❌ 喵嗚～信件待辦批次儲存失敗：${e.message}`);
    }
  }

  if (data.startsWith("emsvone|")) {
    const idx = parseInt(data.split("|")[1]);
    const msgText = ctx.callbackQuery.message.text || ctx.callbackQuery.message.caption || "";
    // 冪等守衛：確認訊息已被處理過 → 不重複存檔、不誤報失敗
    if (!/EMAIL_BATCH_DATA:/.test(msgText)) return answerCb("喵～這個確認已處理過了喵");
    try {
      const items = extractEmailBatchData(msgText);
      if (!Number.isInteger(idx) || idx < 0 || idx >= items.length) {
        return answerCb("喵～索引無效");
      }
      await addTodosBatch(env, userId, [items[idx]]);
      return editMsg(`✅ 喵～已儲存信件待辦 第 ${idx + 1} 筆：<b>${items[idx].task}</b>`, { parse_mode: "HTML" });
    } catch (e) {
      console.error("[emsvone] error:", e);
      return editMsg(`❌ 喵嗚～信件待辦儲存失敗：${e.message}`);
    }
  }

  if (data === "rejudge") {
    const msgText = ctx.callbackQuery.message.text || "";

    // 優先從「原始輸入」欄位提取完整輸入
    let originalInput = null;

    // 匹配 <code> 標籤內的內容（內容已被 escapeHtml，需要還原）
    const codeMatch = msgText.match(/原始輸入：\s*<code>([\s\S]+?)<\/code>/);
    if (codeMatch) {
      originalInput = unescapeHtml(codeMatch[1]).trim();
    }

    // 如果沒有找到，嘗試另一種格式（可能被截斷，去掉最後的 …）
    if (!originalInput) {
      const altMatch = msgText.match(/原始輸入：(.+?)(?:\n|🛠|$)/);
      if (altMatch) {
        originalInput = unescapeHtml(altMatch[1].replace(/<[^>]+>/g, "").trim()).replace(/…$/, "");
      }
    }

    // 如果仍然沒有，從任務內容提取
    const taskMatch = msgText.match(/內容：(.+?)\n/);
    const taskContent = originalInput || (taskMatch ? unescapeHtml(taskMatch[1].trim()) : "未命名任務");

    console.log("[DEBUG] rejudge - originalInput:", originalInput);
    console.log("[DEBUG] rejudge - taskContent:", taskContent);

    // Answer the callback query to prevent timeout
    await answerCb("喵～正在重新分析...");

    // Edit the message to show processing status
    await editMsg("🤖 喵～正在重新分析您的請求...");

    // Process the task content again with AI
    return await processTaskWithAI(ctx, env, taskContent, true);
  }

  // 管理模式 - 帶範圍（從 /list 觸發）
  if (data.startsWith("mg|")) {
    const parts = data.split("|");
    const start = parts[1] ? parseInt(parts[1]) : null;
    const end = parts[2] ? parseInt(parts[2]) : null;
    const pid = parts[3] ? (parseInt(parts[3]) || null) : null;
    let label = "任務清單";
    if (parts[4]) {
      try { label = decodeURIComponent(parts[4]) || "任務清單"; } catch { label = "任務清單"; }
    }

    const results = await getTodos(env, userId, 0);
    if (!results.length) return editMsg("😿 喵～目前沒有待辦事項呢～");

    // 進入管理模式就重設勾選狀態；同時記住來源清單（範圍/照片/label），刪除後才能就地重畫
    await savePendingDeleteIds(env, userId, [], `mg:${start || 0}|${end || 0}|${pid || 0}|${encodeURIComponent(label)}`).catch(() => {});

    // 根據範圍篩選任務
    let filtered = results;
    if (start && end) {
      filtered = results.filter(t => {
        if (t.cron_rule) return recurringMatchesRange(t.cron_rule, start, end);
        return t.remind_at === -1 || (t.remind_at >= start && t.remind_at <= end);
      });
    }

    if (!filtered.length) return editMsg("😿 喵～該範圍沒有待辦事項呢～");

    // 排序：先發生的在前面，無期限(-1)放最後
    filtered.sort((a, b) => {
      if (a.remind_at === -1) return 1;
      if (b.remind_at === -1) return -1;
      return a.remind_at - b.remind_at;
    });

    const kb = new InlineKeyboard();
    filtered.forEach(t => {
      // 顯示日期 + 任務名稱
      let displayText = t.task;
      if (t.remind_at > 0) {
        const dateStr = formatShortDateSmart(t.remind_at);
        displayText = `${dateStr} ${t.task}`;
      } else if (t.remind_at === -1) {
        displayText = `無期限 ${t.task}`;
      }
      kb.text(`⬜️ ${displayText}`, `tog_f|${t.id}|${start || 0}|${end || 0}`).row();
    });
    kb.text("❌ 關閉", "cancel").text("🗑️ 刪除選取", `conf_del_f|${start || 0}|${end || 0}`).text("✅ 標完成", `conf_done_f|${start || 0}|${end || 0}`).row();

    const manageText = "🗑️ <b>管理喵～</b>\n請勾選要處理的任務：";
    if (ctx.callbackQuery?.message?.photo) {
      // 舊版照片訊息上的管理喵：照片不能就地編輯成文字，改發一則新訊息
      return ctx.reply(manageText, { parse_mode: "HTML", reply_markup: kb });
    }
    return editMsg(manageText, { parse_mode: "HTML", reply_markup: kb });
  }

  // 範圍管理模式的勾選邏輯
  if (data.startsWith("tog_f|")) {
    const parts = data.split("|");
    const tid = parts[1];
    const start = parseInt(parts[2]) || null;
    const end = parseInt(parts[3]) || null;

    // 勾選狀態存 DB（callback_data 上限 64 bytes，塞不下整串 id）
    // 兼容舊訊息：舊版把 id 清單藏在 parts[4]
    const legacyIds = parts[4] ? parts[4].split(",").filter(x => x) : [];
    const st = await getPendingDeleteState(env, userId);
    const sSet = new Set(legacyIds.length ? legacyIds : st.ids);
    sSet.has(tid) ? sSet.delete(tid) : sSet.add(tid);
    // 保留進入管理模式時存的來源清單資訊（不要覆蓋成 "mg"，否則刪除後不知道要重畫哪份清單）
    await savePendingDeleteIds(env, userId, [...sSet], st.context || "mg").catch(() => {});

    const results = await getTodos(env, userId, 0);

    // 根據範圍篩選任務
    let filtered = results;
    if (start && end) {
      filtered = results.filter(t => {
        if (t.cron_rule) return recurringMatchesRange(t.cron_rule, start, end);
        return t.remind_at === -1 || (t.remind_at >= start && t.remind_at <= end);
      });
    }

    const kb = new InlineKeyboard();
    filtered.slice(0, 98).forEach(t => {
      // 顯示日期 + 任務名稱
      let displayText = t.task;
      if (t.remind_at > 0) {
        const dateStr = formatShortDateSmart(t.remind_at);
        displayText = `${dateStr} ${t.task}`;
      } else if (t.remind_at === -1) {
        displayText = `無期限 ${t.task}`;
      }
      kb.text(`${sSet.has(t.id.toString())?"✅":"⬜️"} ${displayText}`, `tog_f|${t.id}|${start || 0}|${end || 0}`).row();
    });
    kb.text("❌ 關閉", "cancel").text(`🗑️ 確認刪除 (${sSet.size})`, `conf_del_f|${start || 0}|${end || 0}`).text(`✅ 標完成 (${sSet.size})`, `conf_done_f|${start || 0}|${end || 0}`).row();

    await editMsg("🗑️ <b>管理喵～</b>\n請勾選要處理的任務：", { parse_mode: "HTML", reply_markup: kb });
  }

  // 範圍管理模式的確認刪除
  if (data.startsWith("conf_del_f|")) {
    const parts = data.split("|");
    // 兼容舊訊息：舊版 ids 在 parts[3]；新版從 DB 取勾選清單
    const legacyIds = (parts[3] || "").split(",").filter(x => x);
    const st = await getPendingDeleteState(env, userId);
    const ids = legacyIds.length ? legacyIds : st.ids;
    if (!ids.length) return answerCb("喵～未選擇任何任務");

    await deleteTodosByIds(env, ids, userId);
    await clearPendingDelete(env, userId).catch(() => {});
    // 有記住來源清單 → 直接把原本的 list 訊息重畫（含上方照片），不用再 /list
    const mgInfo = parseMgContext(st.context);
    if (mgInfo) {
      answerCb(`🗑️ 已刪除 ${ids.length} 筆`);
      return await refreshListView(ctx, env, userId, mgInfo.label, mgInfo.start, mgInfo.end, mgInfo.pid);
    }
    await editMsg(`🗑️ 喵～已刪除 ${ids.length} 個任務！`);
  }

  // 管理模式勾選 -> 標完成（進 /history，不刪資料）
  if (data.startsWith("conf_done_f|")) {
    const st = await getPendingDeleteState(env, userId);
    const ids = st.ids;
    if (!ids.length) return answerCb("喵～未選擇任何任務");
    await markTodosDone(env, ids, userId);
    await clearPendingDelete(env, userId).catch(() => {});
    // 有記住來源清單 → 就地重畫（完成的任務會從清單消失）
    const mgInfo = parseMgContext(st.context);
    if (mgInfo) {
      answerCb(`✅ 已標完成 ${ids.length} 筆`);
      return await refreshListView(ctx, env, userId, mgInfo.label, mgInfo.start, mgInfo.end, mgInfo.pid);
    }
    await editMsg(`✅ 已標完成 ${ids.length} 筆喵！/history 裡找得到～`);
  }

  // 提醒訊息「✅ 做完了」：標完成（進 /history）並把訊息改成「任務（已完成）」
  if (data.startsWith("rdone|")) {
    const tid = data.split("|")[1];
    await markTodosDone(env, [tid], userId);
    await markReminderDone(ctx, "已完成");
    return answerCb("✅ 已標完成喵！");
  }

  // 循環任務提醒「✅ 做完了」：完成「本次」→ 以提醒時的發生時間寫一筆 history，
  // 排程本體不動（status 保持 0、remind_at 已推進），下次照排程提醒。
  // 不能走 markTodosDone——那會把 status 打成 1，循環排程直接被殺掉
  if (data.startsWith("rdone2|")) {
    const parts = data.split("|");
    const tid = parts[1];
    const occTs = parseInt(parts[2]) || Math.floor(Date.now() / 1000);
    const row = await env.DB.prepare("SELECT task FROM todos WHERE id = ? AND user_id = ?").bind(tid, userId).first();
    if (row) {
      // NOT EXISTS 去重：舊訊息重按 / Telegram 重送都不會寫出第二筆
      await env.DB.prepare(`
        INSERT INTO todos (user_id, task, remind_at, status)
        SELECT ?, ?, ?, 1
        WHERE NOT EXISTS (
          SELECT 1 FROM todos WHERE user_id = ? AND task = ? AND remind_at = ? AND status = 1
        )
      `).bind(userId, row.task, occTs, userId, row.task, occTs).run();
    }
    await markReminderDone(ctx, "已完成");
    return answerCb("✅ 本次已標完成喵！");
  }

  // 提醒訊息「還沒」：侀眠，明天同一時刻再提醒（全日任務落明天 00:00 -> 9 點後照樣靜音規則）
  if (data.startsWith("rsnooze|")) {
    const tid = data.split("|")[1];
    await snoozeTodo(env, tid, userId);
    await markReminderDone(ctx, "明天再提醒");
    return answerCb("⏰ 好～明天這時候再提醒你喵");
  }

  // 早報「昨日以前未完成」一鍵掃掉：重查「當下」的逾期單次任務（同早報定義）逐筆標完成
  if (data.startsWith("odone|")) {
    const todayStart = getTodayRangeTaipei().start;
    const { results: odRows } = await env.DB.prepare(
      "SELECT id FROM todos WHERE user_id = ? AND status IN (0, 2) AND remind_at > 0 AND remind_at < ? AND (cron_rule IS NULL OR cron_rule = '' OR cron_rule = 'none' OR cron_rule = 'null') ORDER BY remind_at ASC LIMIT 20"
    ).bind(userId, todayStart).all();
    if (odRows.length) await markTodosDone(env, odRows.map(r => r.id), userId);
    await ctx.editMessageReplyMarkup().catch(() => {});
    return answerCb(odRows.length ? `🧹 已把 ${odRows.length} 筆標完成喵！` : "沒有逾期的了喵");
  }

  // /list 每筆任務「✅ N」：標完成並就地更新（文字清單改字 + 上方照片換新圖）
  // 新版 callback：doneone|id|start|end|label|photoMsgId（label 可能含 |，photoMsgId 恆為最後一段）
  // 舊版 callback（部署前發出的訊息）：doneone|id|start|end|label
  if (data.startsWith("doneone|")) {
    const parts = data.split("|");
    const tid = parts[1];
    const start = parseInt(parts[2]) || null;
    const end = parseInt(parts[3]) || null;
    const isNew = parts.length >= 6;
    const photoMsgId = isNew ? (parseInt(parts[parts.length - 1]) || null) : null;
    const label = isNew ? (parts.slice(4, -1).join("|") || "任務清單") : (parts[4] || "任務清單");
    await markTodosDone(env, [tid], userId);
    answerCb("✅ 已標完成喵！");
    await refreshListView(ctx, env, userId, label, start, end, photoMsgId);
    return;
  }

  // 管理模式 - 主選單（全局）
  if (data === "manage_mode") {
    const results = await getTodos(env, userId, 0);
    if (!results.length) return editMsg("😿 喵～目前沒有待辦事項呢～");

    const kb = new InlineKeyboard();
    kb.text("📋 全部任務", "manage_all|").row();
    kb.text("📅 按日期篩選", "manage_date|").row();
    kb.text("🔄 按規則篩選", "manage_rule|").row();
    kb.text("❌ 關閉", "cancel");

    await editMsg("🗑️ <b>管理喵～</b>\n請選擇篩選方式：", { parse_mode: "HTML", reply_markup: kb });
  }

  // 管理模式 - 全部任務
  if (data === "manage_all|") {
    const results = await getTodos(env, userId, 0);
    if (!results.length) return editMsg("😿 喵～目前沒有待辦事項呢～");

    // 進入管理模式就重設勾選狀態
    await savePendingDeleteIds(env, userId, [], `all`).catch(() => {});

    // 排序：先發生的在前面，無期限(-1)放最後
    results.sort((a, b) => {
      if (a.remind_at === -1) return 1;
      if (b.remind_at === -1) return -1;
      return a.remind_at - b.remind_at;
    });

    const kb = new InlineKeyboard();
    results.slice(0, 97).forEach(t => {
      let displayText = t.task;
      if (t.remind_at > 0) {
        const dateStr = formatShortDateSmart(t.remind_at);
        displayText = `${dateStr} ${t.task}`;
      } else if (t.remind_at === -1) {
        displayText = `無期限 ${t.task}`;
      }
      kb.text(`⬜️ ${displayText}`, `tog_a|${t.id}`).row();
    });
    kb.text("⬅️ 返回", "manage_mode").text("🗑️ 刪除選取", "conf_del_a|").row();
    kb.text("❌ 關閉", "cancel");

    await editMsg("📋 <b>全部任務喵～</b>\n請勾選要刪除的任務：", { parse_mode: "HTML", reply_markup: kb });
  }

  // 全部任務視圖下的勾選邏輯 (Toggle with All context)
  if (data.startsWith("tog_a|")) {
      const parts = data.split("|");
      const tid = parts[1];

      const sSet = new Set(await getPendingDeleteIds(env, userId));
      sSet.has(tid) ? sSet.delete(tid) : sSet.add(tid);
      await savePendingDeleteIds(env, userId, [...sSet], "all").catch(() => {});

      const results = await getTodos(env, userId, 0);
      const kb = new InlineKeyboard();
      results.slice(0, 97).forEach(t => {
        let displayText = t.task;
        if (t.remind_at > 0) {
          const dateStr = formatShortDateSmart(t.remind_at);
          displayText = `${dateStr} ${t.task}`;
        } else if (t.remind_at === -1) {
          displayText = `無期限 ${t.task}`;
        }
        kb.text(`${sSet.has(t.id.toString())?"✅":"⬜️"} ${displayText}`, `tog_a|${t.id}`).row();
      });
      kb.text("⬅️ 返回", "manage_mode").text(`🗑️ 確認刪除 (${sSet.size})`, "conf_del_a|").row();
      kb.text("❌ 關閉", "cancel");

      await editMsg("📋 <b>全部任務喵～</b>\n請勾選要刪除的任務：", { parse_mode: "HTML", reply_markup: kb });
  }

  // 全部任務視圖下的確認刪除
  if (data.startsWith("conf_del_a|")) {
      const ids = await getPendingDeleteIds(env, userId);
      if (!ids.length) return answerCb("喵～未選擇任何任務");

      await deleteTodosByIds(env, ids, userId);
      await clearPendingDelete(env, userId).catch(() => {});
      await editMsg(`🗑️ 喵～已刪除 ${ids.length} 個任務！`);
  }

  // 管理模式 - 按日期篩選
  if (data === "manage_date|") {
    const results = await getTodos(env, userId, 0);
    if (!results.length) return editMsg("😿 喵～目前沒有待辦事項呢～");

    // 進入管理模式就重設勾選狀態
    await savePendingDeleteIds(env, userId, [], `date`).catch(() => {});

    // 按日期分組（智慧日期鍵：當年 M/D，非當年 YYYY/M/D）
    const dateGroups = {};
    results.forEach(t => {
      let dateKey;
      if (t.remind_at === -1) {
        dateKey = "無期限";
      } else {
        dateKey = formatShortDateSmart(t.remind_at);
      }
      if (!dateGroups[dateKey]) dateGroups[dateKey] = [];
      dateGroups[dateKey].push(t);
    });

    const kb = new InlineKeyboard();
    Object.keys(dateGroups).sort().forEach(dateKey => {
      kb.text(`📅 ${dateKey} (${dateGroups[dateKey].length})`, `md|${dateKey}`).row();
    });
    kb.text("⬅️ 返回", "manage_mode").text("❌ 關閉", "cancel");

    await editMsg("📅 <b>按日期篩選喵～</b>\n請選擇日期：", { parse_mode: "HTML", reply_markup: kb });
  }

  // 管理模式 - 顯示特定日期的任務
  if (data.startsWith("md|")) {
    const dateKey = data.substring(3);
    const results = await getTodos(env, userId, 0);

    // 進入該日期視圖就重設勾選狀態
    await savePendingDeleteIds(env, userId, [], `date:${dateKey}`).catch(() => {});

    // 篩選該日期的任務
    const filtered = results.filter(t => {
      if (dateKey === "無期限") return t.remind_at === -1;
      const taskDate = formatShortDateSmart(t.remind_at);
      return taskDate === dateKey;
    });

    if (!filtered.length) {
      return editMsg("😿 喵～該日期無任務。", { reply_markup: new InlineKeyboard().text("⬅️ 返回", "manage_date|") });
    }

    // 排序
    filtered.sort((a, b) => {
      if (a.remind_at === -1) return 1;
      if (b.remind_at === -1) return -1;
      return a.remind_at - b.remind_at;
    });

    const kb = new InlineKeyboard();
    filtered.slice(0, 97).forEach(t => {
      let displayText = t.task;
      if (t.remind_at > 0) {
        const dateStr = formatShortDateSmart(t.remind_at);
        displayText = `${dateStr} ${t.task}`;
      } else if (t.remind_at === -1) {
        displayText = `無期限 ${t.task}`;
      }
      kb.text(`⬜️ ${displayText}`, `tog_d|${t.id}|${dateKey}`).row();
    });

    kb.text("⬅️ 返回", "manage_date|").text("🗑️ 刪除選取", `conf_del_d|${dateKey}`).row();
    kb.text("❌ 關閉", "cancel");

    await editMsg(`📅 <b>${dateKey} 的任務喵～</b>\n請勾選要刪除的任務：`, { parse_mode: "HTML", reply_markup: kb });
  }

  // 日期視圖下的勾選邏輯 (Toggle with Date context)
  if (data.startsWith("tog_d|")) {
      const parts = data.split("|");
      const tid = parts[1];
      // 新版：tog_d|id|dateKey；舊版：tog_d|id|ids|dateKey
      const isLegacy = parts.length >= 4;
      const sIds = isLegacy ? parts[2] : "";
      const dateKey = isLegacy ? parts[3] : parts[2];

      const sSet = new Set(sIds ? sIds.split(",").filter(x => x) : (isLegacy ? [] : await getPendingDeleteIds(env, userId)));
      sSet.has(tid) ? sSet.delete(tid) : sSet.add(tid);
      await savePendingDeleteIds(env, userId, [...sSet], `date:${dateKey}`).catch(() => {});

      const results = await getTodos(env, userId, 0);

      // 篩選該日期的任務
      const filtered = results.filter(t => {
        if (dateKey === "無期限") return t.remind_at === -1;
        const taskDate = formatShortDateSmart(t.remind_at);
        return taskDate === dateKey;
      });

      const kb = new InlineKeyboard();
      filtered.slice(0, 97).forEach(t => {
        let displayText = t.task;
        if (t.remind_at > 0) {
          const dateStr = formatShortDateSmart(t.remind_at);
          displayText = `${dateStr} ${t.task}`;
        } else if (t.remind_at === -1) {
          displayText = `無期限 ${t.task}`;
        }
        kb.text(`${sSet.has(t.id.toString())?"✅":"⬜️"} ${displayText}`, `tog_d|${t.id}|${dateKey}`).row();
      });

      kb.text("⬅️ 返回", "manage_date|").text(`🗑️ 確認刪除 (${sSet.size})`, `conf_del_d|${dateKey}`).row();
      kb.text("❌ 關閉", "cancel");

      await editMsg(`📅 <b>${dateKey} 的任務喵～</b>\n請勾選要刪除的任務：`, { parse_mode: "HTML", reply_markup: kb });
  }

  // 日期視圖下的確認刪除
  if (data.startsWith("conf_del_d|")) {
      const parts = data.split("|");
      // 新版：conf_del_d|dateKey（ids 從 DB 取）；舊版：conf_del_d|ids|dateKey
      const isLegacy = parts.length >= 3;
      const ids = isLegacy
        ? parts[1].split(",").filter(x => x)
        : await getPendingDeleteIds(env, userId);
      if (!ids.length) return answerCb("喵～未選擇任何任務");

      await deleteTodosByIds(env, ids, userId);
      await clearPendingDelete(env, userId).catch(() => {});
      await editMsg(`🗑️ 喵～已刪除 ${ids.length} 個任務！`);
  }

  // 管理模式 - 按規則篩選
  if (data === "manage_rule|") {
    const results = await getTodos(env, userId, 0);
    if (!results.length) return editMsg("😿 喵～目前沒有待辦事項呢～");

    // 進入管理模式就重設勾選狀態
    await savePendingDeleteIds(env, userId, [], `rule`).catch(() => {});

    // 按規則分組
    const ruleGroups = { "單次": [], "每天": [], "每週": [], "每月": [], "每年": [], "其他": [] };

    results.forEach(t => {
      const rule = t.cron_rule;
      if (!rule || rule === 'none' || rule === 'null') {
        ruleGroups["單次"].push(t);
      } else if (rule === 'daily') {
        ruleGroups["每天"].push(t);
      } else if (rule.startsWith('weekly:')) {
        ruleGroups["每週"].push(t);
      } else if (rule.startsWith('monthly:')) {
        ruleGroups["每月"].push(t);
      } else if (rule.startsWith('yearly:')) {
        ruleGroups["每年"].push(t);
      } else {
        ruleGroups["其他"].push(t);
      }
    });

    const kb = new InlineKeyboard();
    Object.keys(ruleGroups).forEach(ruleKey => {
      if (ruleGroups[ruleKey].length > 0) {
        kb.text(`🔄 ${ruleKey} (${ruleGroups[ruleKey].length})`, `mr|${ruleKey}`).row();
      }
    });
    kb.text("⬅️ 返回", "manage_mode").text("❌ 關閉", "cancel");

    await editMsg("🔄 <b>按規則篩選喵～</b>\n請選擇規則類型：", { parse_mode: "HTML", reply_markup: kb });
  }

  // 管理模式 - 顯示特定規則的任務
  if (data.startsWith("mr|")) {
    const ruleKey = data.substring(3);
    const results = await getTodos(env, userId, 0);

    // 進入該規則視圖就重設勾選狀態
    await savePendingDeleteIds(env, userId, [], `rule:${ruleKey}`).catch(() => {});

    // 篩選該規則的任務
    const filtered = results.filter(t => {
      const rule = t.cron_rule;
      if (ruleKey === "單次") return !rule || rule === 'none' || rule === 'null';
      if (ruleKey === "每天") return rule === 'daily';
      if (ruleKey === "每週") return rule && rule.startsWith('weekly:');
      if (ruleKey === "每月") return rule && rule.startsWith('monthly:');
      if (ruleKey === "每年") return rule && rule.startsWith('yearly:');
      if (ruleKey === "其他") return rule && !['daily'].includes(rule) && !rule.startsWith('weekly:') && !rule.startsWith('monthly:') && !rule.startsWith('yearly:');
      return false;
    });

    if (!filtered.length) {
      return editMsg("😿 喵～該規則無任務。", { reply_markup: new InlineKeyboard().text("⬅️ 返回", "manage_rule|") });
    }

    // 排序
    filtered.sort((a, b) => {
      if (a.remind_at === -1) return 1;
      if (b.remind_at === -1) return -1;
      return a.remind_at - b.remind_at;
    });

    const kb = new InlineKeyboard();
    filtered.slice(0, 95).forEach(t => {
      let displayText = t.task;
      if (t.remind_at > 0) {
        const dateStr = formatShortDateSmart(t.remind_at);
        displayText = `${dateStr} ${t.task}`;
      } else if (t.remind_at === -1) {
        displayText = `無期限 ${t.task}`;
      }
      kb.text(`⬜️ ${displayText}`, `tog_r|${t.id}|${ruleKey}`).row();
    });

    // 如果是週期性任務，顯示特殊刪除選項
    if (ruleKey !== "單次" && ruleKey !== "其他") {
      kb.text("🗑️ 刪除此時間點", `del_time|r|${ruleKey}`).row();
      kb.text("🗑️ 刪除整個規則", `del_rule|r|${ruleKey}`).row();
    } else {
      kb.text("🗑️ 刪除選取", `conf_del_r|r|${ruleKey}`).row();
    }
    kb.text("⬅️ 返回", "manage_rule|").text("❌ 關閉", "cancel");

    await editMsg(`🔄 <b>${ruleKey}任務喵～</b>\n請選擇操作：`, { parse_mode: "HTML", reply_markup: kb });
  }

  // 規則視圖下的勾選邏輯 (Toggle with Rule context)
  if (data.startsWith("tog_r|")) {
      const parts = data.split("|");
      const tid = parts[1];
      // 新版：tog_r|id|ruleKey；舊版：tog_r|id|ids|ruleKey
      const isLegacy = parts.length >= 4;
      const sIds = isLegacy ? parts[2] : "";
      const ruleKey = isLegacy ? parts[3] : parts[2];

      const sSet = new Set(sIds ? sIds.split(",").filter(x => x) : (isLegacy ? [] : await getPendingDeleteIds(env, userId)));
      sSet.has(tid) ? sSet.delete(tid) : sSet.add(tid);
      await savePendingDeleteIds(env, userId, [...sSet], `rule:${ruleKey}`).catch(() => {});

      const results = await getTodos(env, userId, 0);

      // 篩選該規則的任務
      const filtered = results.filter(t => {
        const rule = t.cron_rule;
        if (ruleKey === "單次") return !rule || rule === 'none' || rule === 'null';
        if (ruleKey === "每天") return rule === 'daily';
        if (ruleKey === "每週") return rule && rule.startsWith('weekly:');
        if (ruleKey === "每月") return rule && rule.startsWith('monthly:');
        if (ruleKey === "每年") return rule && rule.startsWith('yearly:');
        if (ruleKey === "其他") return rule && !['daily'].includes(rule) && !rule.startsWith('weekly:') && !rule.startsWith('monthly:') && !rule.startsWith('yearly:');
        return false;
      });

      const kb = new InlineKeyboard();
      filtered.slice(0, 95).forEach(t => {
        let displayText = t.task;
        if (t.remind_at > 0) {
          const dateStr = formatShortDateSmart(t.remind_at);
          displayText = `${dateStr} ${t.task}`;
        } else if (t.remind_at === -1) {
          displayText = `無期限 ${t.task}`;
        }
        kb.text(`${sSet.has(t.id.toString())?"✅":"⬜️"} ${displayText}`, `tog_r|${t.id}|${ruleKey}`).row();
      });

      // 如果是週期性任務，顯示特殊刪除選項
      if (ruleKey !== "單次" && ruleKey !== "其他") {
        kb.text("🗑️ 刪除此時間點", `del_time|r|${ruleKey}`).row();
        kb.text("🗑️ 刪除整個規則", `del_rule|r|${ruleKey}`).row();
      } else {
        kb.text("🗑️ 刪除選取", `conf_del_r|r|${ruleKey}`).row();
      }
      kb.text("⬅️ 返回", "manage_rule|").text("❌ 關閉", "cancel");

      await editMsg(`🔄 <b>${ruleKey}任務喵～</b>\n請勾選要刪除的任務：`, { parse_mode: "HTML", reply_markup: kb });
  }

  // 刪除此時間點（針對週期性任務）
  if (data.startsWith("del_time|")) {
    const parts = data.split("|");
    // 新版：del_time|r|ruleKey（ids 從 DB 取）；舊版：del_time|ids|ruleKey
    const selectedIds = (parts.length >= 3 && parts[1] === "r")
      ? await getPendingDeleteIds(env, userId)
      : (parts[1] ? parts[1].split(",").filter(x => x) : []);

    if (!selectedIds.length) {
      return answerCb("喵～請先勾選任務");
    }

    // 只刪除選中的任務（單次刪除，不影響週期規則）
    await deleteTodosByIds(env, selectedIds, userId);
    await clearPendingDelete(env, userId).catch(() => {});
    await editMsg(`🗑️ 喵～已刪除 ${selectedIds.length} 個任務（僅此時間點）！`, { parse_mode: "HTML" });
  }

  // 刪除整個規則（針對週期性任務）
  if (data.startsWith("del_rule|")) {
    const parts = data.split("|");
    // 新版：del_rule|r|ruleKey；舊版：del_rule|ids|ruleKey
    const selectedIds = (parts.length >= 3 && parts[1] === "r")
      ? await getPendingDeleteIds(env, userId)
      : (parts[1] ? parts[1].split(",").filter(x => x) : []);

    if (!selectedIds.length) {
      return answerCb("喵～請先勾選任務");
    }

    const results = await getTodos(env, userId, 0);

    // 獲取選中任務的規則，並刪除所有相同規則的任務
    const selectedTasks = results.filter(t => selectedIds.includes(t.id.toString()));
    const rulesToDelete = [...new Set(selectedTasks.map(t => t.cron_rule).filter(r => r && r !== 'none' && r !== 'null'))];

    if (!rulesToDelete.length) {
      // 如果沒有週期規則，就只刪除選中的
      await deleteTodosByIds(env, selectedIds, userId);
      await editMsg(`🗑️ 喵～已刪除 ${selectedIds.length} 個任務！`, { parse_mode: "HTML" });
    } else {
      // 刪除所有符合這些規則的任務
      const tasksWithSameRule = results.filter(t => rulesToDelete.includes(t.cron_rule));
      const idsToDelete = tasksWithSameRule.map(t => t.id);
      await deleteTodosByIds(env, idsToDelete, userId);
      await editMsg(`🗑️ 喵～已刪除 ${idsToDelete.length} 個任務（整個規則）！`, { parse_mode: "HTML" });
    }
    await clearPendingDelete(env, userId).catch(() => {});
  }

  // 規則視圖下的確認刪除
  if (data.startsWith("conf_del_r|")) {
      const parts = data.split("|");
      // 新版：conf_del_r|r|ruleKey；舊版：conf_del_r|ids|ruleKey
      const ids = (parts.length >= 3 && parts[1] === "r")
        ? await getPendingDeleteIds(env, userId)
        : (parts[1] ? parts[1].split(",").filter(x => x) : []);
      if (!ids.length) return answerCb("喵～未選擇任何任務");

      await deleteTodosByIds(env, ids, userId);
      await clearPendingDelete(env, userId).catch(() => {});
      await editMsg(`🗑️ 喵～已刪除 ${ids.length} 個任務！`);
  }

  // 勾選邏輯 (Toggle)
  if (data.startsWith("tog|")) {
      const [_, tid, legacyIdsStr] = data.split("|");
      // 新版：tog|id；舊版：tog|id|ids
      const sSet = new Set(legacyIdsStr ? legacyIdsStr.split(",") : await getPendingDeleteIds(env, userId));
      sSet.has(tid) ? sSet.delete(tid) : sSet.add(tid);
      await savePendingDeleteIds(env, userId, [...sSet], "basic").catch(() => {});

      const results = await getTodos(env, userId, 0);
      const kb = new InlineKeyboard();
      results.slice(0, 97).forEach(t => kb.text(`${sSet.has(t.id.toString())?"✅":"⬜️"} ${t.task}`, `tog|${t.id}`).row());
      kb.text("❌ 關閉", "cancel").text(`🗑️ 確認刪除 (${sSet.size})`, "conf_del|r");

      await editMsg("喵～請勾選要刪除的任務：", { reply_markup: kb });
  }

  // 確認刪除
  if (data.startsWith("conf_del|")) {
      // 新版：conf_del|r（ids 從 DB 取）；舊版：conf_del|ids
      const marker = data.split("|")[1];
      const ids = marker === "r"
        ? await getPendingDeleteIds(env, userId)
        : (marker ? marker.split(",").filter(x => x) : []);
      if (!ids.length) return answerCb("喵～未選擇任何任務");

      await deleteTodosByIds(env, ids, userId);
      await clearPendingDelete(env, userId).catch(() => {});
      await editMsg(`🗑️ 喵～已刪除 ${ids.length} 個任務！`);
  }
}

export {
  handleMessage,
  handleCallbackQuery,
  validateRuleFormat,
  validateBatchItems,
  extractBatchDataFromMessage,
  parseAITimeExpression,
  calculateNextFromRule,
  ensureFutureDate,
  alignDateToWeekly
};
