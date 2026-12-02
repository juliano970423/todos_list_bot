// pop3.js - POP3 郵件客戶端 (cloudflare:sockets) + MIME 解碼 + AI 去識別化
// 伺服器連線參數 (host/port/tls/帳密) 全部由呼叫端傳入或 settings 决定，不綁定任何特定郵件服務
import { connect } from "cloudflare:sockets";

const dec = new TextDecoder("utf-8");
const TE = new TextEncoder();

class TcpLine {
  constructor(socket) {
    this.socket = socket;
    this.reader = socket.readable.getReader();
    this.writer = socket.writable.getWriter();
    this.pending = "";
  }
  async readChunk() {
    // 讀取逾時：學校伺服器不回時必須快速失敗，不能讓 Worker 卡到被殺
    let timer = null;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("POP3 讀取逾時 (15s)")), 15000);
    });
    try {
      const { value, done } = await Promise.race([this.reader.read(), timeout]);
      if (done) throw new Error("連線已關閉 (EOF)");
      this.pending += dec.decode(value, { stream: true });
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  // 單行回應 "+OK ..." / "-ERR ..."
  async line(maxBytes = 65536) {
    while (this.pending.indexOf("\r\n") < 0 && this.pending.length < maxBytes) {
      await this.readChunk();
    }
    const i = this.pending.indexOf("\r\n");
    const out = i >= 0 ? this.pending.slice(0, i) : this.pending;
    this.pending = i >= 0 ? this.pending.slice(i + 2) : "";
    return out;
  }
  // 多行回應（O(n) 串流版）：
  // 每讀到一個 chunk 就交給 onData，不在這裡累積整封內容（舊版每輪 indexOf 整封 → O(n²)，
  // 4MB 信在 1KB chunk 下要 4.3 秒 CPU，整批信直接把 Worker 30 秒 CPU 燒爆）。
  // 只保留最後 4 字元處理「終止符跨 chunk」；終止符後的殘留放回 pending 供下一條命令使用。
  async multiStream(onData, hardBytes = 64 * 1024 * 1024) {
    const TERM = "\r\n.\r\n";
    let carry = this.pending; // 讀 status line 時可能已把 body 開頭一起讀進來
    this.pending = "";
    let total = 0;
    while (true) {
      const idx = carry.indexOf(TERM);
      if (idx >= 0) {
        const body = carry.slice(0, idx);
        if (body) onData(body);
        this.pending = carry.slice(idx + TERM.length);
        return;
      }
      // 沒有終止符：先交付「確定不含終止符開頭」的部分，尾巴留著跨界比對
      const keep = TERM.length - 1;
      if (carry.length > keep) {
        const safe = carry.slice(0, carry.length - keep);
        onData(safe);
        carry = carry.slice(carry.length - keep);
      }
      const { value, done } = await this.reader.read();
      if (done) {
        this.poisoned = true;
        throw new Error("連線已關閉 (EOF)");
      }
      const s = dec.decode(value, { stream: true });
      total += s.length;
      if (total > hardBytes) {
        this.poisoned = true;
        throw new Error("多行回應超過硬上限，連線已中毒");
      }
      carry += s;
    }
  }

  // 舊介面（UIDL/LIST/TOP 等小型回應）：用上面的串流實作，維持原本截斷語意
  async multi(maxBytes = 260000, hardBytes = 64 * 1024 * 1024) {
    let out = "";
    await this.multiStream((chunk) => {
      if (out.length >= maxBytes) return;
      out += chunk.slice(0, maxBytes - out.length);
    }, hardBytes);
    return out;
  }
  async cmdSingle(s) { await this.writer.write(TE.encode(s + "\r\n")); return this.line(); }
  async cmdMulti(s) {
    await this.writer.write(TE.encode(s + "\r\n"));
    const st = await this.line();
    // POP3 的 -ERR 是「單行」回應（沒有結尾記號），絕不能去讀 body，
    // 否則會把下一條命令的回應當成這封信的內容 → 整個 session 錯位
    if (st.startsWith("-ERR")) return { st, body: "" };
    const body = await this.multi();
    return { st, body };
  }
  // 串流版 cmdMulti：用於 RETR 大信，邊讀邊交給 collector，不保存整封
  async cmdStream(s, onData, hardBytes = 64 * 1024 * 1024) {
    await this.writer.write(TE.encode(s + "\r\n"));
    const st = await this.line();
    if (st.startsWith("-ERR")) return { st, ok: false };
    await this.multiStream(onData, hardBytes);
    return { st, ok: true };
  }
  async startTls() {
    try { this.reader.releaseLock(); } catch {}
    try { this.writer.releaseLock(); } catch {}
    const upgraded = await this.socket.startTls();
    this.socket = upgraded;
    this.reader = upgraded.readable.getReader();
    this.writer = upgraded.writable.getWriter();
  }
  close() {
    try { this.writer.write(TE.encode("QUIT\r\n")); } catch {}
    try { this.writer.close(); } catch {}
    try { this.socket.close(); } catch {}
  }
}

// ---------- 串流 MIME 抽取（RETR 用） ----------
// 只保留 text/* part 的原始內容，附件（圖片/PDF/二進位）邊讀邊丟。
// 重點：不保存整封信、不截斷正文、不跳過任何信件；記憶體不會隨附件大小成長。
const MAX_PART_BYTES = 2 * 1024 * 1024; // 單一 text part 保留上限（正常正文遠低於此）
const MAX_LINE_BYTES = 1024 * 1024;     // 單行上限（防畸形信吃爆記憶體）

export class MimeCollector {
  constructor() {
    this.buf = "";
    this.rawHead = "";
    this.bytes = 0;
    this.outerHeaders = null;
    this.outerHdrLines = [];
    this.stack = [];       // multipart boundary 堆疊
    this.partHdr = null;   // null = 不在 part header 區
    this.current = null;   // 目前要收集的 text part
    this.parts = [];
  }

  feed(chunk) {
    this.bytes += chunk.length;
    if (!this.rawHead) this.rawHead = String(chunk).slice(0, 120);
    this.buf += chunk;
    let start = 0;
    let nl;
    while ((nl = this.buf.indexOf("\n", start)) >= 0) {
      const line = this.buf.slice(start, nl).replace(/\r$/, "");
      start = nl + 1;
      this.line(line);
    }
    this.buf = this.buf.slice(start);
    if (this.buf.length > MAX_LINE_BYTES) this.buf = ""; // 畸形超長行：丟棄，避免 OOM
  }

  line(line) {
    // POP3 dot-stuffing：行首 ".." 要還原成 "."
    if (line.startsWith("..")) line = line.slice(1);

    // 1) 外層 header（到第一個空行為止）
    if (this.outerHeaders === null) {
      if (line === "") {
        this.outerHeaders = parseHeaders(this.outerHdrLines.join("\n") + "\n");
        const ct = parseCtype(this.outerHeaders["content-type"] || "text/plain");
        if (ct.type === "multipart" && ct.params.boundary) {
          this.stack.push(ct.params.boundary);
          this.partHdr = []; // 期待第一個 boundary 後的 part header
        } else {
          this.startPart(ct.full, ct.params.charset, this.outerHeaders["content-transfer-encoding"] || "");
        }
        return;
      }
      this.outerHdrLines.push(line);
      return;
    }

    // 2) boundary（只在 multipart 內判定）
    if (this.stack.length && line.startsWith("--")) {
      const rawB = line.slice(2).trim();
      const closing = rawB.endsWith("--");
      const name = (closing ? rawB.slice(0, -2) : rawB).trim();
      if (name === this.stack[this.stack.length - 1]) {
        this.endPart();
        if (closing) {
          this.stack.pop();
          this.partHdr = null; // 回到上層 body（忽略）
        } else {
          this.partHdr = [];   // 下一個 part 的 header
        }
        return;
      }
    }

    // 3) part header
    if (this.partHdr !== null) {
      if (line === "") {
        const hdrs = parseHeaders(this.partHdr.join("\n") + "\n");
        const ct = parseCtype(hdrs["content-type"] || "text/plain");
        if (ct.type === "multipart" && ct.params.boundary) {
          this.stack.push(ct.params.boundary);
          this.partHdr = []; // 巢狀 multipart：等它的 boundary
        } else {
          this.partHdr = null; // 離開 header 區，下一行起是 part body
          this.startPart(ct.full, ct.params.charset, hdrs["content-transfer-encoding"] || "");
        }
        return;
      }
      this.partHdr.push(line);
      return;
    }

    // 4) part body：只收 text/*，其餘（附件）直接丟
    if (this.current && this.current.len < MAX_PART_BYTES) {
      const add = line + "\n";
      this.current.chunks.push(add);
      this.current.len += add.length;
    }
  }

  startPart(fullType, charset, cte) {
    const main = String(fullType || "text/plain").split(";")[0].trim().toLowerCase();
    const [type, sub = "plain"] = main.split("/");
    if (type === "text") {
      this.current = { sub: sub.trim(), cte, charset, chunks: [], len: 0 };
    } else {
      this.current = null;
    }
  }

  endPart() {
    if (this.current) {
      this.parts.push({
        sub: this.current.sub,
        cte: this.current.cte,
        charset: this.current.charset,
        raw: this.current.chunks.join(""),
      });
      this.current = null;
    }
  }

  finish() {
    // 最後一行（沒有換行結尾）
    if (this.buf) {
      const last = this.buf.replace(/\r$/, "");
      this.buf = "";
      this.line(last);
    }
    this.endPart();
    if (this.outerHeaders === null) {
      this.outerHeaders = parseHeaders(this.outerHdrLines.join("\n") + "\n");
    }
    const h = this.outerHeaders || {};
    const subject = decodeHeader(h.subject || "");
    const from = cleanFrom(decodeHeader(h.from || ""));
    const to = cleanFrom(decodeHeader(h.to || ""));
    const dateStr = h.date || "";
    let ts = 0;
    try { const d = new Date(dateStr); if (!isNaN(d.getTime())) ts = Math.floor(d.getTime() / 1000); } catch {}

    const effLen = (t) => String(t || "").replace(/\s+/g, "").length;
    let bestPlain = "", bestHtml = "";
    for (const p of this.parts) {
      let t = decodeByCte(p.raw, p.cte, p.charset);
      if (p.sub === "html") {
        t = htmlToText(t);
        if (effLen(t) > effLen(bestHtml)) bestHtml = t;
      } else if (effLen(t) > effLen(bestPlain)) {
        bestPlain = t;
      }
    }
    let text = effLen(bestPlain) >= 20
      ? bestPlain
      : (effLen(bestHtml) > 0 ? bestHtml : (bestPlain || bestHtml || ""));
    const bodyEmpty = !String(text || "").replace(/\s+/g, "");
    if (bodyEmpty) text = subject; // 與 decodeMail 一致：純圖片/附件信至少保留主旨
    return {
      subject, from, to, date: dateStr, ts,
      text: cleanSnippet(text, 8000),
      bodyEmpty,
      rawLen: this.bytes,
      rawHead: this.rawHead,
    };
  }
}

// 取得新郵件清單（快照式：以 UIDL 增量比對 + 回傳信件解碼結果）
// opts:
//   knownUids: Set<string>  已處理過的 UIDL（增量判斷）
//   sinceTs: number|null    只保留 Date >= sinceTs 的信（首次回看用）
//   maxCount: number        最多回傳幾封（最新的優先）
//   topLines: number        每封 TOP 抓幾行內容
//   full: boolean           true = 整信抓回（RETR），摘要品質依賴完整內文時用
//   keepNewest: number      歷史基準：累積未處理太多時，工作隊列只留最新 N 封
//   baselineTrigger: number 未處理超過這個數量才啟用歷史基準（避免正常積壓被跳過）
// 回傳 {ok, count, mails, baselineUids, ...}
export async function fetchMail(inbox, opts = {}) {
  const { knownUids = new Set(), sinceTs = null, maxCount = 25, topLines = 120, full = false, firstRun = false, keepNewest = 0, baselineTrigger = 0 } = opts;
  const host = inbox.host, port = inbox.port || 995, mode = inbox.mode || "tls";
  const steps = [];
  let p = null;
  try {
    p = new TcpLine(connect(`${host}:${port}`, {
      allowHalfOpen: false,
      secureTransport: mode === "tls" ? "on" : (mode === "starttls" ? "starttls" : "off"),
    }));
    const greeting = await p.line();
    steps.push(["greeting", greeting.slice(0, 80)]);
    if (!greeting.startsWith("+OK")) return { ok: false, stage: "greeting", error: greeting, steps };

    if (mode === "starttls") {
      const st = await p.cmdSingle("STLS");
      if (!st.startsWith("+OK")) return { ok: false, stage: "stls", error: st, steps };
      await p.startTls();
      steps.push(["starttls", "upgraded"]);
    }

    const u = await p.cmdSingle(`USER ${inbox.user}`);
    if (!u.startsWith("+OK")) return { ok: false, stage: "user", error: u, steps };
    const pw = await p.cmdSingle(`PASS ${inbox.pass}`);
    if (!pw.startsWith("+OK")) return { ok: false, stage: "pass", error: pw, steps };
    steps.push(["auth", "ok"]);

    const stat = await p.cmdSingle("STAT");
    const sm = stat.match(/^\+OK\s+(\d+)\s+(\d+)/);
    if (!sm) return { ok: false, stage: "stat", error: stat, steps };
    const count = parseInt(sm[1]);
    if (count === 0) { try { p.close(); } catch {} return { ok: true, count: 0, mails: [], remaining: 0, steps }; }

    // UIDL 清單（整份讀回；只解析，不保存）
    const uidl = await p.cmdMulti("UIDL");
    const uidLines = uidl.body.split(/\r?\n/).filter(Boolean)
      .filter(l => l.indexOf(" ") > -1);

    // 解析成 {n, uid}；「所有未處理的」都納入（不再只看最後 80 封，避免積壓被永遠跳過）
    const all = uidLines
      .map(l => { const sp = l.indexOf(" "); return { n: parseInt(l.slice(0, sp)), uid: l.slice(sp + 1).trim() }; })
      .filter(x => Number.isFinite(x.n) && x.uid);

    let unprocessed = all.filter(x => !knownUids.has(x.uid));
    // 首次回看：只看最新的一小段（時間窗由 sinceTs 過濾），避免把整年份古董信算成 backlog
    unprocessed.sort((a, b) => b.n - a.n);

    // 歷史基準（一次性防爆）：未處理量超過門檻時，只保留最新 keepNewest 封，
    // 其餘（幾乎都是 Bot 上線前的舊公告）標記為歷史，不下载、不呼叫 AI。
    // 低於門檻不啟用，避免「出國一週回來 80 封新信」被靜默跳過。
    let baselineUids = [];
    if (!firstRun && keepNewest > 0 && baselineTrigger > 0 && unprocessed.length > baselineTrigger) {
      baselineUids = unprocessed.slice(keepNewest).map(x => x.uid);
      unprocessed = unprocessed.slice(0, keepNewest);
    }

    if (firstRun) unprocessed = unprocessed.slice(0, maxCount * 2);
    // 最新優先消化：每輪最多 maxCount 封，其餘留給下一輪（backlog），一封都不丟
    const batch = unprocessed.slice(0, maxCount);
    const remaining = firstRun ? 0 : Math.max(0, unprocessed.length - batch.length);

    const mails = [];
    // 由舊到新處理（顯示時再依時間排序）
    for (const item of batch.slice().reverse()) {
      if (p.poisoned) { steps.push(["aborted_poisoned", String(item.n)]); break; }
      if (full) {
        // 串流抽取：不保存整封信、不截斷正文、附件邊讀邊丟
        const col = new MimeCollector();
        try {
          const r = await p.cmdStream(`RETR ${item.n}`, (chunk) => col.feed(chunk));
          if (r.ok) {
            const m = col.finish();
            mails.push({ uid: item.uid, n: item.n, ...m });
          } else {
            steps.push(["err_resp", `${item.n}: ${String(r.st).slice(0, 60)}`]);
          }
        } catch (e) {
          if (p.poisoned) { steps.push(["poisoned", `${item.n}: ${String(e).slice(0, 60)}`]); break; }
          steps.push(["fetch_fail", `${item.n}: ${String(e).slice(0, 60)}`]);
        }
        continue;
      }

      // 非 full：TOP 省頻寬（/email_raw 等診斷路徑仍可能用到）
      let raw = null, st = "";
      try {
        const r = await p.cmdMulti(`TOP ${item.n} ${topLines}`);
        st = r.st;
        if (r.st.startsWith("+OK")) raw = r.body;
        else {
          // TOP 被拒絕（-ERR 單行回應）→ 退回 RETR
          const r2 = await p.cmdMulti(`RETR ${item.n}`);
          st = r2.st;
          if (r2.st.startsWith("+OK")) raw = r2.body;
        }
      } catch (e) {
        if (p.poisoned) { steps.push(["poisoned", `${item.n}: ${String(e).slice(0, 60)}`]); break; }
        steps.push(["fetch_fail", `${item.n}: ${String(e).slice(0, 60)}`]);
        continue;
      }
      if (raw == null) {
        steps.push(["err_resp", `${item.n}: ${String(st).slice(0, 60)}`]);
        continue;
      }
      try {
        const m = decodeMail(raw, 1600);
        mails.push({ uid: item.uid, n: item.n, rawLen: raw.length, rawHead: raw.slice(0, 120), ...m });
      } catch (e) { steps.push(["decode_fail", `${item.n}: ${String(e).slice(0, 60)}`]); }
    }
    try { p.close(); } catch {}

    // 過濾時間窗 + 依時間排序（筆數已在上面用 maxCount 控制）
    let list = sinceTs != null ? mails.filter(m => (m.ts || 0) >= sinceTs) : mails;
    list.sort((a, b) => (a.ts || 0) - (b.ts || 0));
    return { ok: true, count, mails: list, remaining, uids: all.map(x => x.uid), baselineUids, steps };
  } catch (e) {
    try { p?.close(); } catch {}
    return { ok: false, stage: "session", error: String(e).slice(0, 300), steps };
  }
}

// ---------- MIME 解碼 ----------

export function decodeMail(raw, textCap = 1600) {
  const sep = findHeaderEnd(raw);
  const headRaw = raw.slice(0, sep);
  let body = raw.slice(sep);
  if (!body.endsWith("\n")) body += "\n";

  const headers = parseHeaders(headRaw);
  const ctype = headers["content-type"] || "";
  const cte = (headers["content-transfer-encoding"] || "").trim().toLowerCase();
  const meta = { ...parseCtype(ctype), cte };

  const extracted = extractPart(body, meta);
  // bodyEmpty：信件本體解不出任何文字（純圖片/附件信或解碼失敗）。
  // text 仍退回主旨，讓 AI 至少看得到主旨；但摘要層靠 bodyEmpty 把這類信合併處理。
  const bodyEmpty = !String(extracted || "").replace(/\s+/g, "");
  let text = extracted || (headers.subject || "");

  // 標題、寄件者正規化
  const subject = decodeHeader(headers.subject || "");
  const from = cleanFrom(decodeHeader(headers.from || ""));
  const to = cleanFrom(decodeHeader(headers.to || ""));
  const dateStr = headers.date || "";
  let ts = 0;
  try { const d = new Date(dateStr); if (!isNaN(d.getTime())) ts = Math.floor(d.getTime() / 1000); } catch {}
  // 沒有 Date 時保持 0（排最前）。舊版 fallback 成 now 會讓「解不出 header 的垃圾」
  // 被排成最新信，霸佔顯示範圍。

  // 對純文字內容做深度去噪：重複空行、腳註；textCap 控制保留長度（摘要用全文時給大值）
  const cleaned = cleanSnippet(text, textCap);
  return { subject, from, to, date: dateStr, ts, text: cleaned, bodyEmpty };
}

function findHeaderEnd(raw) {
  let off = 0;
  while (true) {
    const nl = raw.indexOf("\n", off);
    if (nl === -1) { off = raw.length; break; }
    const line = raw.slice(off, nl);
    const trimmed = line.replace(/\r$/, "");
    if (trimmed === "") { off = nl + 1; break; }
    off = nl + 1;
  }
  return off; // body 起點（回傳 headerEnd=separator 的位置）
}

function parseHeaders(headRaw) {
  const headers = {};
  let last = null;
  for (const rawLine of headRaw.split(/\r?\n/)) {
    if (!rawLine) continue;
    if (/^[ \t]/.test(rawLine)) {
      if (last) headers[last] += " " + rawLine.trim();
      continue;
    }
    const i = rawLine.indexOf(":");
    if (i < 1) continue;
    const key = rawLine.slice(0, i).trim().toLowerCase();
    headers[key] = rawLine.slice(i + 1).trim();
    last = key;
  }
  return headers;
}

// RFC2047 decode + 換行修復
function decodeHeader(h) {
  if (!h) return "";
  return String(h)
    .replace(/=\?([^?]+)\?([BbQq])\?([^?\s]*)\?=/g,
      (m, cs, q, txt) => tryDecodeCharset(cs, q.toLowerCase(), txt))
    .replace(/\r?\n[ \t]+/g, " ").trim();
}

function tryDecodeCharset(charset, enc, txt) {
  try {
    let bytes;
    if (enc === "b") {
      let b64 = txt.replace(/-/g, "+").replace(/_/g, "/");
      while (b64.length % 4) b64 += "=";
      const bin = atob(b64);
      bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    } else {
      const s = txt.replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
      bytes = new Uint8Array(s.length);
      for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
    }
    return new TextDecoder(normalizeCharset(charset)).decode(bytes);
  } catch { return txt; }
}

function normalizeCharset(cs) {
  const c = String(cs || "utf-8").toLowerCase();
  if (c === "big5" || c === "x-big5" || c.startsWith("big5")) return "big5";
  if (c.startsWith("gb") || c.includes("chinese")) return "gb18030";
  if (c.includes("shift") || c.includes("sjis")) return "shift_jis";
  return c;
}

function cleanFrom(s) {
  let out = String(s || "").replace(/[\r\n]/g, " ").replace(/"<>/g, "").trim();
  // 取「名 <mail>」組合或 mail
  return out.slice(0, 120);
}

// multipart 展開：收集所有 leaf 文字 part（支援巢狀 multipart，深度上限 3）
// 舊版兩個致命缺陷（造成「空白郵件」+「期限未見於文字內容」）：
//  1. 比對 pm.type === "text/plain" —— parseCtype 回傳 type="text"、sub 才是 "plain"，
//     永遠不命中 → multipart 信一律解出空字串（NTU COOL 全是 multipart/alternative）
//  2. 只認 \r\n\r\n 分隔 —— LF-only 行尾的信每個 section 都切不出 header/body
function collectLeafParts(body, meta, depth, out) {
  if (depth > 3) return;
  if (meta.type === "multipart" && meta.params.boundary) {
    const b = `--${meta.params.boundary}`;
    const secs = body.split(b);
    for (const sec of secs.slice(1)) {
      if (/^\s*--/.test(sec)) break; // 結束 boundary
      const m = /\r?\n\r?\n/.exec(sec);
      if (!m) continue;
      const head = sec.slice(0, m.index);
      const rest = sec.slice(m.index + m[0].length);
      const hdrs = parseHeaders(head + "\n");
      const pm = parseCtype(hdrs["content-type"] || "text/plain");
      const cte = hdrs["content-transfer-encoding"] || "";
      if (pm.type === "multipart") {
        collectLeafParts(rest, pm, depth + 1, out); // 巢狀（mixed > alternative）
      } else if (pm.type === "text") {
        out.push({ sub: pm.sub || "plain", raw: rest, cte, charset: pm.params.charset });
      }
      // 非文字 part（附件、image/*、message/rfc822）一律跳過
    }
    return;
  }
  // 非 multipart：最外層即內容
  out.push({ sub: meta.sub || "plain", raw: body, cte: meta.cte, charset: meta.params.charset });
}

function extractPart(body, meta) {
  const parts = [];
  collectLeafParts(body, meta, 0, parts);
  const effLen = (t) => String(t || "").replace(/\s+/g, "").length;

  let bestPlain = "", bestHtml = "";
  for (const p of parts) {
    let t = decodeByCte(p.raw, p.cte, p.charset);
    if (p.sub === "html") t = htmlToText(t);
    if (p.sub === "html") { if (effLen(t) > effLen(bestHtml)) bestHtml = t; }
    else if (effLen(t) > effLen(bestPlain)) bestPlain = t;
  }
  // plain 有實質內容（≥20 非空白字）→ 用 plain（乾淨）；
  // plain 是空殼/太短（alternative 裡 plain 常是空的，完整內容在 html）→ 退 html
  if (effLen(bestPlain) >= 20) return bestPlain;
  if (effLen(bestHtml) > 0) return bestHtml;
  return bestPlain || bestHtml || "";
}

function decodeByCte(raw, cte, charset) {
  try {
    const cteLow = String(cte || "").toLowerCase().trim();
    if (cteLow === "base64") return b64Decode(raw, charset);
    if (cteLow === "quoted-printable") return qpDecode(raw, charset);
    return String(raw || "");
  } catch { return String(raw || ""); }
}

function b64Decode(raw, charset) {
  let b64 = String(raw).replace(/\s+/g, "");
  while (b64.length % 4) b64 += "=";
  try {
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder(normalizeCharset(charset)).decode(bytes);
  } catch { return ""; }
}

function qpDecode(raw, charset) {
  try {
    const s = String(raw).replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
    const bytes = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) bytes[i] = s.charCodeAt(i) & 0xff;
    return new TextDecoder(normalizeCharset(charset)).decode(bytes);
  } catch { return String(raw); }
}

function parseCtype(ctypeHeader) {
  const s = String(ctypeHeader || "text/plain");
  const main = s.split(";")[0].trim().toLowerCase();
  const type = main.split("/")[0];
  const sub = main.split("/")[1] || "";
  const params = {};
  for (const kv of s.split(";").slice(1)) {
    const m = kv.match(/\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)(?:\s|$)/);
    if (m) params[m[1].toLowerCase()] = String(m[2]).replace(/^"|"$/g, "");
  }
  return { type, sub, full: main, params };
}

// 把 html 轉成可讀文字（淺層去標籤）
function htmlToText(h) {
  return String(h)
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function cleanSnippet(t, maxLen = 1600) {
  return String(t || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\r/g, "")
    .split("\n").map(l => l.trim()).filter(Boolean)
    .join("\n")
    .replace(/\n{2,}/g, "\n")
    .trim()
    .slice(0, maxLen);
}

// ---------- AI 去識別化 ----------

// 內建預設模式（學校信箱常見的可識別資訊）
const DEFAULT_REDACT_PATTERNS = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // email
  /\b[A-HD-KPRSTU][0-9]{8,9}\b/g,                    // 學號（台大常見：B/9 開頭英數字串）
  /\b09[0-9]{2}[- ]?[0-9]{3}[- ]?[0-9]{3}\b/g,        // 手機（0912-345-678 / 0912345678）
  /\b0[0-9]{1,2}[- ]?[0-9]{7,8}\b/g,                  // 市話/長途
];

// 把文字中的敏感片段替換成穩定的代碼（同一原文 -> 同一代碼）
// extraPatterns: 從 secret / 郵箱設定自加的正規式組（ 例如 ["王小華", "TA 小明", "re:B\\d{8,9}"] ）
export function buildRedactor(extraPatterns) {
  const pats = [...DEFAULT_REDACT_PATTERNS];
  for (const raw of extraPatterns || []) {
    const s = String(raw || "").trim();
    if (!s || s.startsWith("#")) continue;
    if (s.startsWith("re:")) {
      try { pats.push(new RegExp(s.slice(3), "g")); } catch {}
    } else {
      pats.push(new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"));
    }
  }
  const map = new Map();
  const fn = (text) => {
    let t = String(text ?? "");
    for (const re of pats) {
      t = t.replace(re, (m) => {
        if (!map.has(m)) map.set(m, `⟨私${String(map.size + 1).padStart(2, "0")}⟩`);
        return map.get(m);
      });
    }
    return t;
  };
  fn.map = map;
  return fn;
}
