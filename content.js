(() => {
  const isTop = window === window.top;
  const VALIDITY_DAYS = 365; // Amazon Pay's default validity for expiring credits (fixed)
  const DEFAULT_WINDOW_DAYS = 30; // "show money expiring within N days" (editable in the panel)
  const REFRESH_DEBOUNCE_MS = 800; // rescan this long after the page stops changing
  const STORE_KEY = "apx-window-days";
  const PANEL_ID = "apx-expiry-panel";
  const DAY_MS = 86400000;
  const HISTORY_PATH = /^\/(pay\/history|gc\/balance)/;
  const AMAZON_ORIGIN = /^https:\/\/([a-z0-9-]+\.)*amazon\.in$/;
  const SKIP_TAGS = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "TEMPLATE", "HEAD", "LINK", "META", "SVG", "svg"]);
  const MAX_TEXT = 500; // a transaction row is short; bigger blocks are page containers

  let windowDays = (() => {
    try { const v = parseInt(localStorage.getItem(STORE_KEY), 10); return v > 0 ? v : DEFAULT_WINDOW_DAYS; }
    catch { return DEFAULT_WINDOW_DAYS; }
  })();

  const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const MON = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*";
  const DATE_RE = new RegExp(`\\b(\\d{1,2})\\s+${MON}\\.?,?\\s+(\\d{4})\\b|\\b${MON}\\.?\\s+(\\d{1,2}),?\\s+(\\d{4})\\b`, "i");
  const TIME_RE = /\b(\d{1,2}):(\d{2})\s*(AM|PM)?/i;
  const AMT_RE = /([+\-−]?)\s?₹\s?([\d,]+(?:\.\d{1,2})?)/;
  const CREDIT_WORDS = /gift\s?card|added|received|refund|cashback|reward|top.?up|credited|promo/i;
  const STRONG_DEBIT = /\bpaid\b|payment to|purchase|debited|sent to/i;
  const FROM_BALANCE = /balance|gift\s?card/i; // debits only count when paid from Amazon Pay balance / gift card
  const OWN_TOPUP = /added money/i; // your own top-up, doesn't expire
  const EXPLICIT_RE = new RegExp(`expir\\w*[^\\d\\n]{0,25}(${DATE_RE.source})`, "i");

  const state = { scans: 0, lastScan: null, lastMs: 0, lastReason: "page load" };
  const frames = new Map(); // key -> { label, stats, items, rows, sample, samples }
  const observed = new WeakSet();
  const EMPTY = { t: "", found: false, amt: false, date: false };
  const round2 = (n) => Math.round(n * 100) / 100;

  function parseDate(str) {
    const m = str.match(DATE_RE);
    if (!m) return null;
    let d, mon, y;
    if (m[1]) { d = +m[1]; mon = MONTHS[m[2].slice(0, 3).toLowerCase()]; y = +m[3]; }
    else { mon = MONTHS[m[4].slice(0, 3).toLowerCase()]; d = +m[5]; y = +m[6]; }
    return new Date(y, mon, d);
  }

  // date plus time of day (matters for matching spending in the right order within one day)
  function parseDateTime(str) {
    const d = parseDate(str);
    if (!d) return null;
    const m = str.match(TIME_RE);
    if (m) {
      let h = +m[1];
      const ap = (m[3] || "").toUpperCase();
      if (ap === "PM" && h < 12) h += 12;
      if (ap === "AM" && h === 12) h = 0;
      d.setHours(h, +m[2]);
    }
    return d;
  }

  function shadowOf(el) {
    try {
      if (typeof chrome !== "undefined" && chrome.dom && chrome.dom.openOrClosedShadowRoot) {
        return chrome.dom.openOrClosedShadowRoot(el); // also reaches closed shadow roots
      }
    } catch {}
    return el.shadowRoot || null;
  }

  // Classify one transaction-sized block of text as a credit or a debit (or skip it).
  function classify(text, ctx) {
    const amtMatch = text.match(AMT_RE);
    const sign = amtMatch[1];
    const amount = parseFloat(amtMatch[2].replace(/,/g, ""));
    const when = parseDateTime(text);
    if (!when) { ctx.items.push({ text, status: "skipped: date not parsed" }); return; }

    let kind;
    if (sign === "+") kind = "credit";
    else if (sign === "-" || sign === "−") kind = "debit";
    else if (STRONG_DEBIT.test(text)) kind = "debit";
    else if (CREDIT_WORDS.test(text)) kind = "credit";
    else if (/order/i.test(text)) kind = "debit";
    else { ctx.items.push({ text, status: "skipped: can't tell credit from debit" }); return; }

    const ts = when.getTime();
    if (kind === "debit") {
      if (!FROM_BALANCE.test(text)) { ctx.items.push({ text, status: "skipped: paid with another instrument, not from balance" }); return; }
      ctx.rows.push({ text, ts, amount, kind, own: false, explicitMs: null });
      ctx.items.push({ text, status: "debit", amount, ts });
      ctx.stats.debits++;
      return;
    }
    const own = OWN_TOPUP.test(text) && !/cashback|gift\s?card|reward|promo|refund/i.test(text);
    let explicitMs = null;
    const ex = text.match(EXPLICIT_RE);
    if (ex) { const d = parseDate(ex[1]); if (d) explicitMs = d.getTime() + DAY_MS - 1; } // valid through the end of that day
    ctx.rows.push({ text, ts, amount, kind, own, explicitMs });
    ctx.items.push({ text, status: own ? "credit (your own top-up, no expiry)" : "credit", amount, ts, explicitMs });
    ctx.stats.counted++;
  }

  // Walks the whole tree, including shadow roots, building each block's text from everything inside it.
  // The smallest block that holds both a date and a ₹ amount is treated as one transaction row.
  function visit(node, ctx) {
    if (node.nodeType === 3) return { t: node.nodeValue.replace(/\s+/g, " ").trim(), found: false, amt: false, date: false };
    const isEl = node.nodeType === 1;
    if (isEl) {
      if (SKIP_TAGS.has(node.nodeName) || node.id === PANEL_ID) return EMPTY;
    } else if (node.nodeType !== 11) return EMPTY;

    const kids = [];
    if (isEl) {
      const sr = shadowOf(node);
      if (sr) { observeRoot(sr); ctx.stats.shadowRoots++; kids.push(sr); }
    }
    for (const c of node.childNodes) kids.push(c);

    let t = "", tooLong = false, found = false, kidAmt = false, kidDate = false;
    for (const k of kids) {
      const r = visit(k, ctx);
      if (r.found) found = true;
      if (r.amt) kidAmt = true;
      if (r.date) kidDate = true;
      if (r.t === null) tooLong = true;
      else if (!tooLong && r.t) {
        t += (t ? " " : "") + r.t;
        if (t.length >= MAX_TEXT) tooLong = true;
      }
    }
    const text = tooLong ? null : t;
    const amt = text !== null ? (text.length > 2 && AMT_RE.test(text)) : kidAmt;
    const date = text !== null ? (text.length > 8 && DATE_RE.test(text)) : kidDate;

    if (isEl) {
      ctx.stats.scanned++;
      if (text !== null && amt) ctx.stats.withAmount++;
      if (text !== null && date) ctx.stats.withDate++;
      if (text !== null && amt && !kidAmt && ctx.samples.amt.length < 6) ctx.samples.amt.push(text.slice(0, 100));
      if (text !== null && date && !kidDate && ctx.samples.date.length < 6) ctx.samples.date.push(text.slice(0, 100));
    }
    if (text !== null && amt && date) {
      ctx.stats.candidates++;
      if (found) ctx.stats.containers++;
      else { classify(text, ctx); found = true; }
    }
    return { t: text, found, amt, date };
  }

  function scanDocument() {
    const t0 = performance.now();
    const ctx = {
      rows: [], items: [], samples: { amt: [], date: [] },
      stats: { scanned: 0, withAmount: 0, withDate: 0, candidates: 0, containers: 0, counted: 0, debits: 0, shadowRoots: 0, iframes: document.querySelectorAll("iframe").length, bodyHasRupee: false, bodyTextLen: 0 },
    };
    const bodyText = (document.body && document.body.innerText) || "";
    ctx.stats.bodyHasRupee = bodyText.includes("₹");
    ctx.stats.bodyTextLen = bodyText.length;
    const sample = bodyText.replace(/\s+/g, " ").trim().slice(0, 200);

    visit(document.documentElement, ctx);
    state.lastMs = Math.round(performance.now() - t0);
    return { label: isTop ? "top page" : location.host + location.pathname, stats: ctx.stats, items: ctx.items, rows: ctx.rows, sample, samples: ctx.samples };
  }

  // ---------- helpers ----------
  const fmt = (d) => d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
  const inr = (n) => "₹" + n.toLocaleString("en-IN", { maximumFractionDigits: 2 });
  const daysLeftMs = (ms, now) => Math.ceil((ms - new Date(now).setHours(0, 0, 0, 0)) / DAY_MS);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
  const num = (n) => (Number.isFinite(+n) ? +n : 0);
  const str = (s, max) => String(s == null ? "" : s).slice(0, max);
  const fmtDT = (ms) => new Date(ms).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  // row text without the amount and date/time, e.g. "Amazon Pay Balance Cashback - Amazon Now"
  const shortTitle = (text) => text.replace(AMT_RE, "").replace(DATE_RE, "").replace(TIME_RE, "").replace(/[,\s]+/g, " ").trim().slice(0, 60);

  // ---------- the ledger: oldest credit is spent first ----------
  function computeLedger(now = Date.now()) {
    const events = [];
    for (const f of frames.values()) for (const r of f.rows) events.push(r);
    events.sort((a, b) => a.ts - b.ts || (a.kind === "credit" ? -1 : 1));

    const lots = [];
    let unmatched = 0, spentTotal = 0, creditTotal = 0;
    for (const e of events) {
      if (e.kind === "credit") {
        let expiryMs = Infinity;
        if (!e.own) {
          if (e.explicitMs) expiryMs = e.explicitMs;
          else { const x = new Date(e.ts); x.setDate(x.getDate() + VALIDITY_DAYS); expiryMs = x.getTime(); }
        }
        lots.push({ ts: e.ts, amount: e.amount, remaining: e.amount, expiryMs, own: e.own, explicit: !!e.explicitMs, text: e.text });
        creditTotal += e.amount;
      } else {
        let need = e.amount;
        spentTotal += e.amount;
        for (const l of lots) { // oldest first; an expired lot can no longer be spent
          if (need <= 0.001) break;
          if (l.remaining > 0.001 && l.expiryMs > e.ts) {
            const take = Math.min(need, l.remaining);
            l.remaining = round2(l.remaining - take);
            need = round2(need - take);
          }
        }
        if (need > 0.001) unmatched = round2(unmatched + need);
      }
    }
    const live = lots.filter((l) => l.remaining > 0.001 && l.expiryMs > now);
    const expiring = live.filter((l) => !l.own).sort((a, b) => a.expiryMs - b.expiryMs);
    const ownRemaining = round2(live.filter((l) => l.own).reduce((s, l) => s + l.remaining, 0));
    const expiredUnused = round2(lots.filter((l) => !l.own && l.remaining > 0.001 && l.expiryMs <= now).reduce((s, l) => s + l.remaining, 0));
    const balance = round2(live.reduce((s, l) => s + l.remaining, 0));
    const inWindow = expiring.filter((l) => l.expiryMs <= now + windowDays * DAY_MS);
    const windowSum = round2(inWindow.reduce((s, l) => s + l.remaining, 0));
    return {
      now, events, lots, expiring, ownRemaining, expiredUnused, balance, unmatched, spentTotal, creditTotal,
      windowSum, windowCount: inWindow.length, oldestTs: events.length ? events[0].ts : null,
    };
  }

  function totalStats() {
    const t = { scanned: 0, withAmount: 0, withDate: 0, candidates: 0, containers: 0, counted: 0, debits: 0 };
    for (const f of frames.values()) for (const k in t) t[k] += num(f.stats[k]);
    return t;
  }

  // ---------- messaging between frames ----------
  function sanitize(d) {
    const st = d.stats || {};
    const sm = d.samples || {};
    const strs = (a) => (Array.isArray(a) ? a : []).slice(0, 6).map((x) => str(x, 100));
    return {
      label: str(d.label, 120),
      sample: str(d.sample, 200),
      samples: { amt: strs(sm.amt), date: strs(sm.date) },
      stats: {
        scanned: num(st.scanned), withAmount: num(st.withAmount), withDate: num(st.withDate),
        candidates: num(st.candidates), containers: num(st.containers), counted: num(st.counted), debits: num(st.debits),
        shadowRoots: num(st.shadowRoots), iframes: num(st.iframes),
        bodyHasRupee: !!st.bodyHasRupee, bodyTextLen: num(st.bodyTextLen),
      },
      items: (Array.isArray(d.items) ? d.items : []).slice(0, 600).map((i) => ({
        text: str(i.text, 500), status: str(i.status, 80), amount: num(i.amount),
        ts: num(i.ts), explicitMs: i.explicitMs ? num(i.explicitMs) : null,
      })),
      rows: (Array.isArray(d.rows) ? d.rows : []).slice(0, 600).map((r) => ({
        text: str(r.text, 500), ts: num(r.ts), amount: num(r.amount),
        kind: r.kind === "debit" ? "debit" : "credit", own: !!r.own, explicitMs: r.explicitMs ? num(r.explicitMs) : null,
      })),
    };
  }

  function topOrigin() {
    const ao = location.ancestorOrigins;
    return ao && ao.length ? ao[ao.length - 1] : "";
  }

  function topPathOk() {
    try { return HISTORY_PATH.test(window.top.location.pathname); } catch { return true; }
  }

  function askChildren() {
    for (let i = 0; i < window.length; i++) {
      try { window[i].postMessage({ apxReq: 1 }, "*"); } catch {}
    }
  }

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (!d || typeof d !== "object") return;
    if (d.apxReq === 1) { if (!isTop) run("requested by page"); askChildren(); return; }
    if (d.apx === 1 && isTop) {
      if (!AMAZON_ORIGIN.test(e.origin)) return;
      frames.set(e.source, sanitize(d));
      scheduleRender();
    }
  });

  // ---------- report ----------
  function lotStatus(l, now) {
    if (l.own) return l.remaining > 0.001 ? "own top-up, no expiry" : "own top-up, fully spent";
    if (l.remaining <= 0.001) return "fully spent";
    if (l.expiryMs <= now) return `EXPIRED with ${inr(l.remaining)} unused`;
    return l.remaining < l.amount ? "partly spent" : "unspent";
  }

  function buildReport() {
    const s = totalStats();
    const g = computeLedger();
    const L = [];
    L.push("AMAZON PAY CREDIT EXPIRY REPORT");
    L.push("Generated: " + new Date().toLocaleString("en-IN"));
    L.push(`Rule: credit date + ${VALIDITY_DAYS} days (fixed). Spending is matched against the oldest unexpired credit first.`);
    L.push(`Look-ahead window: ${windowDays} days`);
    L.push(`Scans so far (top page): ${state.scans} (last trigger: ${state.lastReason})`);
    L.push("");
    L.push("SUMMARY");
    L.push(`  Expiring within ${windowDays} days : ${inr(g.windowSum)} (${g.windowCount} credit(s))`);
    L.push(`  Estimated balance from history : ${inr(g.balance)}  <- compare with your real balance`);
    L.push(`  Own top-ups still unspent      : ${inr(g.ownRemaining)} (no expiry)`);
    L.push(`  Expired unused so far          : ${inr(g.expiredUnused)}`);
    L.push(`  Spending with no matching credit: ${inr(g.unmatched)} (older history not loaded?)`);
    L.push(`  Total credited / total spent   : ${inr(g.creditTotal)} / ${inr(g.spentTotal)}`);
    L.push(`  Oldest entry loaded            : ${g.oldestTs ? fmt(new Date(g.oldestTs)) : "none"}`);
    L.push("");
    L.push("PAGE COUNTS (all frames)");
    L.push(`  Blocks scanned ${s.scanned}, with ₹ ${s.withAmount}, with date ${s.withDate}, with both ${s.candidates}`);
    L.push(`  Credits counted ${s.counted}, debits counted ${s.debits}`);
    L.push("");
    L.push("FRAMES");
    for (const f of frames.values()) {
      const st = f.stats;
      L.push(`  - ${f.label}: blocks ${st.scanned}, ₹ ${st.withAmount}, date ${st.withDate}, both ${st.candidates}, credits ${st.counted}, debits ${st.debits}, shadow roots ${st.shadowRoots}, iframes ${st.iframes}, page text has ₹: ${st.bodyHasRupee} (${st.bodyTextLen} chars)`);
      L.push(`      text starts: ${f.sample}`);
      L.push(`      smallest blocks with ₹   : ${(f.samples.amt || []).map((x) => JSON.stringify(x)).join(" | ") || "none"}`);
      L.push(`      smallest blocks with date: ${(f.samples.date || []).map((x) => JSON.stringify(x)).join(" | ") || "none"}`);
    }
    L.push("");
    L.push("UNSPENT EXPIRING CREDITS (soonest expiry first)");
    if (!g.expiring.length) L.push("  none");
    g.expiring.forEach((l, i) => {
      L.push(`  ${i + 1}. ${inr(l.remaining)} left of ${inr(l.amount)} | added ${fmt(new Date(l.ts))} | expires ${fmt(new Date(l.expiryMs))}${l.explicit ? " (from page)" : ""} | ${daysLeftMs(l.expiryMs, g.now)} days left`);
    });
    L.push("");
    L.push("ALL CREDITS AFTER MATCHING SPENDING (oldest first)");
    if (!g.lots.length) L.push("  none");
    g.lots.forEach((l, i) => {
      L.push(`  ${i + 1}. ${inr(l.amount)} added ${new Date(l.ts).toLocaleString("en-IN")} | expiry ${l.expiryMs === Infinity ? "never" : fmt(new Date(l.expiryMs))} | left ${inr(l.remaining)} | ${lotStatus(l, g.now)}`);
      L.push(`     ${l.text}`);
    });
    L.push("");
    L.push("SPENDING FROM BALANCE (oldest first)");
    const debits = g.events.filter((e) => e.kind === "debit");
    if (!debits.length) L.push("  none");
    debits.forEach((e, i) => { L.push(`  ${i + 1}. ${inr(e.amount)} on ${new Date(e.ts).toLocaleString("en-IN")} | ${e.text}`); });
    L.push("");
    L.push("ALL ROWS CHECKED");
    let n = 0;
    for (const f of frames.values()) for (const it of f.items) {
      L.push(`  ${++n}. [${it.status}] (${f.label})`);
      L.push(`     ${it.text}`);
    }
    if (!n) L.push("  none (no block had both a date and a ₹ amount)");
    return L.join("\n") + "\n";
  }

  function downloadReport(panel) {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
    const url = URL.createObjectURL(new Blob([buildReport()], { type: "text/plain;charset=utf-8" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `amazon-pay-expiry-${stamp}.txt`; // goes to Chrome's default Downloads folder
    panel.appendChild(a); // inside the panel so our own observer ignores it
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // ---------- panel ----------
  function debugHtml() {
    const s = totalStats();
    const when = state.lastScan ? state.lastScan.toLocaleTimeString("en-IN") : "-";
    const frameLines = [...frames.values()].map((f) => {
      const st = f.stats;
      return `<div style="padding:4px 0;border-top:1px dashed #ddd"><b>${esc(f.label)}</b><br>blocks ${st.scanned} · ₹ ${st.withAmount} · date ${st.withDate} · both ${st.candidates} · credits ${st.counted} · debits ${st.debits}<br>shadow roots ${st.shadowRoots} · iframes ${st.iframes} · page text has ₹: ${st.bodyHasRupee ? "yes" : "no"}</div>`;
    }).join("");
    const list = [...frames.values()].flatMap((f) => f.items).slice(0, 60).map((it) => {
      const ok = it.status.startsWith("credit") || it.status === "debit";
      const color = !ok ? "#b12704" : it.status === "debit" ? "#0066c0" : "#007600";
      const detail = ok ? `${it.status} · ${inr(it.amount)} · ${new Date(it.ts).toLocaleString("en-IN")}` : it.status;
      return `<div style="padding:6px 0;border-top:1px dashed #ddd">
        <div style="color:${color};font-weight:bold">${esc(detail)}</div>
        <div style="color:#565959;word-break:break-word">${esc(it.text.slice(0, 180))}${it.text.length > 180 ? "…" : ""}</div>
      </div>`;
    }).join("") || `<div style="padding:6px 0;color:#b12704">No block had both a date and a ₹ amount, so nothing was examined.</div>`;
    return `
      <details id="apx-debug" style="padding:8px 12px;border-top:1px solid #eee">
        <summary style="cursor:pointer;font-weight:bold">Details: what is being tracked</summary>
        <div style="margin-top:6px;color:#0f1111">
          <div><b>Refresh:</b> scans once on page load, then ${REFRESH_DEBOUNCE_MS} ms after the page stops changing (scroll, "Load more", etc.). No fixed timer.</div>
          <div><b>Scans so far:</b> ${state.scans} (last: ${when}, ${state.lastMs} ms, trigger: ${esc(state.lastReason)})</div>
          <div><b>Frames reporting:</b> ${frames.size}</div>
          <div><b>Totals:</b> blocks ${s.scanned} · with ₹ ${s.withAmount} · with date ${s.withDate} · with both ${s.candidates}</div>
          <div><b>Counted:</b> ${s.counted} credits · ${s.debits} debits · outer containers ignored: ${s.containers}</div>
          <div style="color:#565959;font-size:11px">Per frame / shadow DOM:</div>
          ${frameLines}
          <div style="color:#565959;font-size:11px;margin-top:6px">Rows checked (green = credit, blue = debit, red = skipped and why):</div>
          ${list}
        </div>
      </details>`;
  }

  function render() {
    const g = computeLedger();
    let panel = document.getElementById(PANEL_ID);
    if (!panel) {
      panel = document.createElement("div");
      panel.id = PANEL_ID;
      panel.style.cssText = "position:fixed;right:16px;bottom:16px;width:380px;max-height:75vh;overflow:auto;background:#fff;color:#0f1111;border:1px solid #d5d9d9;border-radius:10px;box-shadow:0 4px 16px rgba(0,0,0,.2);font:13px Arial,sans-serif;z-index:2147483647;";
      document.body.appendChild(panel);
    }
    const wasOpen = !!panel.querySelector("#apx-debug[open]");
    const oldBody = panel.querySelector("#apx-body");
    const bodyHidden = !!(oldBody && oldBody.style.display === "none");
    const winEnd = g.now + windowDays * DAY_MS;

    const lotsHtml = g.expiring.length
      ? g.expiring.map((l) => {
          const dl = daysLeftMs(l.expiryMs, g.now);
          const inWin = l.expiryMs <= winEnd;
          const color = dl <= 30 ? "#b12704" : dl <= 90 ? "#c45500" : "#007600";
          const partly = l.remaining < l.amount - 0.001;
          return `<div style="padding:8px 12px;border-top:1px solid #eee;${inWin ? "background:#fff4e5;" : ""}">
            <div style="display:flex;justify-content:space-between"><b>${inr(l.remaining)}${partly ? ` <span style="font-weight:normal;color:#565959">of ${inr(l.amount)}</span>` : ""}</b><span style="color:${color};font-weight:bold">${dl}d left</span></div>
            <div style="color:#565959">Added ${fmt(new Date(l.ts))} → expires ${fmt(new Date(l.expiryMs))}${l.explicit ? "" : " (est.)"}${partly ? " · partly spent" : ""}</div>
          </div>`;
        }).join("")
      : `<div style="padding:12px;color:#565959">${g.events.length ? "No unspent expiring credits." : 'No transactions found yet. Scroll / click "Load more" to load history, or open Details below.'}</div>`;

    const notes = [];
    if (g.events.length) {
      notes.push(`Estimated balance from loaded history: <b>${inr(g.balance)}</b> (compare with your real balance)`);
      if (g.ownRemaining > 0) notes.push(`Of that, ${inr(g.ownRemaining)} is your own top-ups (no expiry)`);
      if (g.expiredUnused > 0) notes.push(`Already expired unused: ${inr(g.expiredUnused)}`);
      if (g.unmatched > 0) notes.push(`<span style="color:#b12704">${inr(g.unmatched)} of spending has no matching credit in the loaded history — load older entries.</span>`);
      if (g.oldestTs && g.oldestTs > g.now - 2 * 365 * DAY_MS) {
        notes.push(`<span style="color:#c45500">History loaded back to ${fmt(new Date(g.oldestTs))} only. Keep clicking "Load more" until the list ends (ideally 2 years back), because spending is matched oldest-first.</span>`);
      }
    }

    const creditsN = g.events.filter((e) => e.kind === "credit").length;
    const spendsN = g.events.length - creditsN;
    const first = g.events[0], last = g.events[g.events.length - 1];
    const line = (label, e) => `<div>${label}: <b>${fmtDT(e.ts)}</b> · ${esc(shortTitle(e.text))} (${e.kind === "debit" ? "−" : "+"}${inr(e.amount)})</div>`;
    const dataBlock = `
        <div style="padding:8px 12px;border-top:1px solid #eee;font-size:12px;line-height:1.5">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px">
            <b>Captured: ${g.events.length} transaction${g.events.length === 1 ? "" : "s"}</b>
            <button id="apx-refresh" title="Read the entries currently open on the page again" style="padding:3px 10px;cursor:pointer">⟳ Refresh</button>
          </div>
          <div style="color:#565959">${creditsN} credits · ${spendsN} spends · last refreshed ${state.lastScan ? state.lastScan.toLocaleTimeString("en-IN") : "-"}</div>
          ${first ? line("Oldest", first) + (last !== first ? line("Newest", last) : "") : ""}
        </div>`;

    panel.innerHTML = `
      <div style="padding:10px 12px;background:#232f3e;color:#fff;border-radius:10px 10px 0 0;display:flex;justify-content:space-between;align-items:center">
        <b>Credit expiry tracker</b>
        <span id="apx-toggle" style="cursor:pointer">▾</span>
      </div>
      <div id="apx-body"${bodyHidden ? ' style="display:none"' : ""}>
        <div style="padding:8px 12px;background:#fef8f2">${g.windowSum > 0 ? `<b style="color:#b12704;font-size:15px">${inr(g.windowSum)}</b> will expire within ${windowDays} days` : `Nothing will expire within ${windowDays} days`}</div>
        ${dataBlock}
        <div style="padding:8px 12px;display:flex;align-items:center;gap:6px;border-top:1px solid #eee">
          <label for="apx-days">Expiring within (days):</label>
          <input id="apx-days" type="number" min="1" value="${windowDays}" style="width:70px;padding:2px 4px">
          <button id="apx-download" style="margin-left:auto;padding:3px 8px;cursor:pointer">Download .txt</button>
        </div>
        ${notes.length ? `<div style="padding:6px 12px;border-top:1px solid #eee;color:#565959;font-size:12px;line-height:1.5">${notes.map((n) => `<div>${n}</div>`).join("")}</div>` : ""}
        ${lotsHtml}
        <div style="padding:8px 12px;color:#888;font-size:11px;border-top:1px solid #eee">Expiry = credit date + ${VALIDITY_DAYS} days (est.). Spending uses the oldest unexpired credit first, your own "Added Money" top-ups included. Verify on Amazon's balance page.</div>
        ${debugHtml()}
      </div>`;
    if (wasOpen) panel.querySelector("#apx-debug").open = true;
    panel.querySelector("#apx-days").onchange = (e) => {
      const v = parseInt(e.target.value, 10);
      if (!(v > 0)) return;
      windowDays = v;
      try { localStorage.setItem(STORE_KEY, String(v)); } catch {}
      render();
    };
    panel.querySelector("#apx-refresh").onclick = (e) => {
      e.target.textContent = "Refreshing…";
      run("manual refresh"); // re-reads whatever entries are currently open on the page
      askChildren();
    };
    panel.querySelector("#apx-download").onclick = () => downloadReport(panel);
    panel.querySelector("#apx-toggle").onclick = () => {
      const b = panel.querySelector("#apx-body");
      b.style.display = b.style.display === "none" ? "" : "none";
    };
  }

  // ---------- run loop ----------
  let timer, renderTimer;
  function scheduleRender() {
    clearTimeout(renderTimer);
    renderTimer = setTimeout(() => { if (isTop && HISTORY_PATH.test(location.pathname)) render(); }, 300);
  }

  function run(reason) {
    try {
      if (isTop) {
        if (!HISTORY_PATH.test(location.pathname)) {
          const p = document.getElementById(PANEL_ID);
          if (p) p.remove();
          return;
        }
      } else if (!topPathOk()) return;

      state.scans++;
      state.lastScan = new Date();
      state.lastReason = reason || "page changed";
      const res = scanDocument();
      if (isTop) {
        frames.set("top", res);
        render();
        console.log(`[expiry-tracker] scan #${state.scans} (${state.lastReason})`, res.stats, res.samples);
      } else {
        const to = topOrigin();
        if (AMAZON_ORIGIN.test(to)) window.top.postMessage({ apx: 1, ...res }, to);
      }
    } catch (e) { console.error("[expiry-tracker]", e); }
  }

  function isOwn(m) {
    const t = m.target;
    if (t && t.closest && t.closest("#" + PANEL_ID)) return true;
    return m.addedNodes.length > 0 && m.removedNodes.length === 0 && [...m.addedNodes].every((n) => n.id === PANEL_ID);
  }

  function onMutations(muts) {
    if (muts.every(isOwn)) return; // ignore our own panel, otherwise re-rendering retriggers itself
    clearTimeout(timer);
    timer = setTimeout(() => run("page changed"), REFRESH_DEBOUNCE_MS);
  }

  function observeRoot(root) {
    if (observed.has(root)) return;
    observed.add(root);
    new MutationObserver(onMutations).observe(root, { childList: true, subtree: true });
  }

  observeRoot(document.documentElement);
  run("page load");
  if (isTop) setTimeout(askChildren, 1500); // pick up frames that loaded before we were listening
})();
