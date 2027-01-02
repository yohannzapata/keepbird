/*
 * Keepbird — page reader.
 *
 * Injected by keepbird.js into an isolated world of the Messenger tab (the
 * page's own scripts can't see it). It reads the messages Messenger has
 * rendered, gives each one a stable ID, and sends new ones to the program,
 * which saves them to disk immediately. It talks only to the local program:
 * requests to /__chatsaver__ are answered by the program inside Chrome and
 * never leave the computer.
 *
 * How Messenger's page is built (Dec 2026):
 *   [role=main] [role=log]  >  scrolling div  >  list div  >  one div per item
 *   Message items contain [role=article] and an element whose aria-label is
 *   "At <when>, <Sender>: <text>"  — <when> is "16:14" (today),
 *   "Monday 23:51" (this week) or a full date for older messages.
 *   Only items near the screen are filled in; the rest are empty placeholders.
 */
(() => {
  if (window.__chatSaverLoaded) return;
  window.__chatSaverLoaded = true;

  const CFG = typeof __OCA_CFG === "object" ? __OCA_CFG : {};
  const HOST_OK = /(^|\.)messenger\.com$|(^|\.)facebook\.com$/.test(location.hostname) ||
    (CFG.allowHosts || []).includes(location.host);
  if (!HOST_OK) return;

  const PACE_MS = CFG.paceMs || 1000;
  const TOP_WAIT_MS = CFG.topWaitMs || 30000; // how long the top must stay still before it counts as the first message
  const LATE_MS = CFG.lateMs || 2500; // how long a message may take to show its sender and time
  const MEDIA_MS = CFG.mediaMs || 3000; // how long to wait for a picture or video on screen
  const BOTTOM_WAIT_MS = CFG.bottomWaitMs || 15000; // how long to wait for newer messages to load when going down

  const NOISE = /^(enter,?|seen( by .*)?|sent|delivered|sending\.*|active now|active \d+\s*\w+ ago|typing\.*|new messages?|unread messages?|you sent|message sent .*|edited|original message:?|.+ (is|are) typing\.*|loading\.*)$/i;
  const TIME_RE = /\d{1,2}[:.]\d{2}(?:\s*[ap]\.?\s?m\.?)?/i;
  const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const DAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

  async function send(msg) {
    try {
      const res = await fetch("/__chatsaver__", { method: "POST", body: JSON.stringify(msg), headers: { "Content-Type": "text/plain" } });
      const reply = await res.json();
      if (reply) receive(reply);
    } catch { /* program not running */ }
  }

  const st = {
    chat: null, title: "", ready: false,
    known: new Set(), complete: false, saved: 0, syncedTs: null,
    running: false, pacer: null, topSince: 0, lastSize: 0,
    newThisRun: 0, note: "", scroller: null, hidden: false,
    at: null, lastProgress: 0,
    settled: false, switchedAt: 0, logName: "", shown: null, shownFor: null, oldLabels: null, oldName: "", last: null,
    checked: new Map(), bare: new Set(), tries: new Map(), gaveUp: new Set(), filming: new Set(), clips: [0, 0], fixed: 0,
  };

  /* ---------------- helpers ---------------- */
  const norm = (s) => String(s || "").replace(/[  ]/g, " ").replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
  const scrollable = (n) => /auto|scroll/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight + 20;
  const pad = (n) => String(n).padStart(2, "0");
  const minuteKey = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
  const fmtWhen = (ms) => new Date(ms).toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

  // 53-bit string hash (cyrb53)
  function hash(str) {
    let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
    for (let i = 0; i < str.length; i++) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  function chatKeyFromUrl() {
    const m = /\/t\/([^/?#]+)/.exec(location.pathname);
    return m ? m[1] : null;
  }

  // Messenger switches chats without loading a new page: the address and the
  // messages change a moment apart. Nothing may be read in between, or one
  // chat's messages end up in the other.
  const logName = () => { const log = document.querySelector('[role="main"] [role="log"]'); return log ? log.getAttribute("aria-label") || "" : ""; };
  const onScreen = () => [...document.querySelectorAll('[role="main"] [role="log"] [aria-label^="At "]')].map((e) => e.getAttribute("aria-label"));
  // Does the open chat have the name that the chat list shows for this address? null: can't tell.
  function nameFits(key) {
    const name = (/conversation (?:with|titled) (.+)$/i.exec(logName()) || [])[1];
    const rows = [...document.querySelectorAll('a[href*="/t/"]')].filter((a) => (/\/t\/([^/?#]+)/.exec(a.getAttribute("href")) || [])[1] === key);
    const words = rows.map((a) => norm(a.textContent + " " + (a.getAttribute("aria-label") || ""))).filter(Boolean);
    return name && words.length ? words.some((w) => w.includes(norm(name))) : null;
  }
  // Are the messages on screen from the chat in the address, and not left over from the one before?
  function arrived() {
    const now = onScreen(), old = st.oldLabels, waited = Date.now() - st.switchedAt;
    if (waited < 800) return false;
    const fits = nameFits(st.chat);
    if (fits === false && waited < 10000) return false;
    if (fits === null && waited < 3000) return false;
    if (!now.length) return waited > 3000; // an empty chat
    const same = old ? now.filter((l) => old.has(l)).length : 0;
    // the same words sent to two people in the same minute look alike: then the name has to differ
    return !same || (waited > 8000 && logName() !== st.oldName);
  }
  const here = () => st.settled && !!st.chat && chatKeyFromUrl() === st.chat && logName() === st.logName;

  function threadTitle() {
    const log = document.querySelector('[role="main"] [role="log"]');
    const lab = log && /conversation with (.+)$/i.exec(log.getAttribute("aria-label") || "");
    if (lab) return norm(lab[1]);
    const h = document.querySelector('[role="main"] h1, [role="main"] h2');
    let t = h && norm(h.innerText).split("\n")[0];
    if (!t) t = document.title.replace(/^\(\d+\)\s*/, "").replace(/\s*[|·•-]\s*(Messenger|Facebook).*$/i, "").trim();
    return (t || "Conversation").replace(/^conversation with\s+/i, "");
  }

  /* ---------------- where the messages are ---------------- */
  function findScroller() {
    const log = document.querySelector('[role="main"] [role="log"]');
    if (log) {
      for (const d of log.querySelectorAll("div")) if (scrollable(d)) return d;
      for (let p = log; p && p !== document.documentElement; p = p.parentElement) if (scrollable(p)) return p;
    }
    return null;
  }

  // The list = the ancestor of the messages with the most children.
  function findList(scroller) {
    const art = scroller.querySelector('[role="article"]');
    if (!art) return null;
    let best = null, most = 0;
    for (let p = art.parentElement; p && p !== scroller.parentElement; p = p.parentElement) {
      if (p.children.length > most) { most = p.children.length; best = p; }
    }
    return best;
  }

  /* ---------------- dates ---------------- */
  function parseTime(s) {
    const m = /(\d{1,2})[:.](\d{2})(?::\d{2})?\s*([ap])?\.?\s?(m\.?)?/i.exec(s);
    if (!m) return null;
    let h = +m[1];
    const ap = m[3] && m[3].toLowerCase();
    if (ap === "p" && h < 12) h += 12;
    if (ap === "a" && h === 12) h = 0;
    return { h, min: +m[2], rest: s.replace(m[0], " ") };
  }

  // "16:14" (today), "Monday 23:51", "Yesterday 9:05", "Nov 18, 2025, 3:47 PM",
  // "18 November 2025 at 23:51", "11/18/2025, 23:51" -> ms, or null
  function parseDate(text, now = new Date()) {
    const s = norm(text);
    if (!s || s.length > 60) return null;
    const t = parseTime(s);
    const rest = (t ? t.rest : s).replace(/\bat\b/gi, " ").replace(/[,·•]/g, " ").replace(/\s+/g, " ").trim();
    const low = rest.toLowerCase();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const T = (d) => { if (t) d.setHours(t.h, t.min, 0, 0); return d.getTime(); };
    if (!rest) return t ? T(new Date(base)) : null;
    if (low === "today") return T(new Date(base));
    if (low === "yesterday") { const d = new Date(base); d.setDate(d.getDate() - 1); return T(d); }
    const wd = DAYS.indexOf(low.slice(0, 3));
    if (wd >= 0 && /^[a-z]+$/.test(low) && low.length <= 9) {
      // a weekday name means within the last week, never today
      const d = new Date(base); d.setDate(d.getDate() - (((d.getDay() - wd + 7) % 7) || 7)); return T(d);
    }
    const mm = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?(?=\s|\d|$)/i.exec(rest);
    if (mm) {
      const other = rest.replace(mm[0], " ").replace(/\b(mon|tue|wed|thu|fri|sat|sun)[a-z]*\b/i, " ");
      const y = /\b(19|20)\d{2}\b/.exec(other);
      const dd = /\b(\d{1,2})\b/.exec(y ? other.replace(y[0], " ") : other);
      if (!dd) return null;
      const d = new Date(y ? +y[0] : now.getFullYear(), MONTHS.indexOf(mm[1].toLowerCase()), +dd[1]);
      if (!y && d > now) d.setFullYear(d.getFullYear() - 1);
      return T(d);
    }
    const nm = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/.exec(rest);
    if (nm) {
      let a = +nm[1], b = +nm[2];
      const yr = +nm[3] < 100 ? +nm[3] + 2000 : +nm[3];
      // day-first when the first number can't be a month
      const [mo, da] = a > 12 ? [b, a] : [a, b];
      return T(new Date(yr, mo - 1, da));
    }
    return null;
  }

  /* ---------------- reading one item ---------------- */
  function textWithEmoji(el) {
    let out = "";
    const walk = (n) => {
      if (n.nodeType === 3) out += n.nodeValue;
      else if (n.nodeType === 1) {
        if (n.tagName === "IMG") out += n.alt || "";
        else if (n.tagName === "BR") out += "\n";
        else n.childNodes.forEach(walk);
      }
    };
    walk(el);
    return out;
  }

  function mediaOf(item) {
    const urls = [];
    for (const i of item.querySelectorAll("img")) {
      const r = i.getBoundingClientRect();
      const w = r.width || +i.getAttribute("width") || i.naturalWidth || 0;
      const h = r.height || +i.getAttribute("height") || i.naturalHeight || 0;
      const src = i.currentSrc || i.src;
      if (w >= 64 && h >= 40 && /^(https?|blob|data):/.test(src)) urls.push(src); // avatars are smaller
    }
    let sticker = "";
    for (const el of item.querySelectorAll('[role="img"][aria-label]')) {
      const label = el.getAttribute("aria-label") || "";
      if (!/sticker/i.test(label)) continue;
      const bg = /url\(["']?([^"')]+)["']?\)/.exec(getComputedStyle(el).backgroundImage || "");
      const img = el.querySelector("img");
      if (img && (img.currentSrc || img.src)) urls.push(img.currentSrc || img.src);
      else if (bg) urls.push(bg[1]);
      else sticker = label;
    }
    return { images: [...new Set(urls)], sticker, video: !!item.querySelector("video") };
  }

  function labelOf(item) {
    for (const el of [item, ...item.querySelectorAll("[aria-label]")]) {
      const l = el.getAttribute && el.getAttribute("aria-label");
      if (l && /^At\s/.test(l) && TIME_RE.test(l)) return norm(l);
    }
    return "";
  }

  function extractItem(item) {
    const raw = norm(item.innerText);
    const article = item.querySelector('[role="article"]');
    const media = article ? mediaOf(item) : { images: [], sticker: "", video: false };
    if (!raw && !media.images.length && !media.video && !(article && labelOf(item))) return null; // empty placeholder

    if (!article) {
      const ts = parseDate(raw);
      if (ts != null) return { kind: "divider", ts };
      if (NOISE.test(raw)) return null;
      if (raw.length < 200 && !raw.includes("\n")) return { kind: "system", text: raw };
      return null;
    }

    // "At Monday 23:51, Nora Bell: text"
    let ts = null, sender = "", text = "";
    const label = labelOf(item); let labelled = false;
    if (label) {
      labelled = true;
      const after = label.slice(3);
      const tm = TIME_RE.exec(after);
      const whenEnd = tm.index + tm[0].length;
      ts = parseDate(after.slice(0, whenEnd));
      const rest = after.slice(whenEnd).replace(/^\s*,\s*/, "");
      const colon = rest.indexOf(": ");
      if (colon >= 0) { sender = rest.slice(0, colon).trim(); text = rest.slice(colon + 2).trim(); }
      else sender = rest.trim();
    }
    if (!sender) {
      const h = item.querySelector("h4, h5, h6");
      if (h) sender = norm(h.innerText).split("\n")[0].replace(/\s+(sent|replied to .*)$/i, "");
    }

    // reply quote: the line after the hidden "Original message"
    const lines = raw.split("\n").map(norm).filter(Boolean);
    let quote = "";
    const oi = lines.findIndex((l) => /^original message:?$/i.test(l));
    if (oi >= 0 && lines[oi + 1] && lines[oi + 1] !== text) quote = lines[oi + 1];

    // "Ana replied to Ben": who it answers
    const top = item.querySelector("h4, h5, h6");
    const told = (top ? norm(top.innerText).split("\n").map(norm) : []).concat(oi > 0 ? lines.slice(0, oi) : [])
      .map((l) => /^.{1,80}? replied to (.{1,80}?)(?:\s*·.*)?$/i.exec(l)).find(Boolean);
    const to = told ? told[1].trim() : "";

    if (!text) {
      // fallback: visible text blocks, minus headers and screen-reader lines
      const header = item.querySelector("h4, h5, h6");
      const skip = new Set([header ? norm(header.innerText) : "", quote].concat(header ? norm(header.innerText).split("\n") : []));
      const blocks = [...article.querySelectorAll('[dir="auto"]')]
        .filter((b) => !b.querySelector('[dir="auto"]'))
        .map((b) => norm(textWithEmoji(b)))
        .filter((l) => l && !skip.has(l) && !NOISE.test(l) && !/^enter,?\s*message sent/i.test(l) &&
          !/^(you|.+) (sent|replied to)/i.test(l) && !(l.length < 40 && parseDate(l) != null)); // drop time headers like "15:28"
      text = [...new Set(blocks)].join("\n");
      if (/^(sent an? |shared )/i.test(text)) text = "";
    }
    if (!text && media.sticker) text = `[Sticker: ${media.sticker.replace(/,?\s*sticker$/i, "")}]`;
    if (!text && !media.images.length && !media.video) return null;

    // "Edited" above the message, or behind "Ana replied to Ben"
    const edited = lines.filter((l) => /^edited$/i.test(l)).length > (/^edited$/im.test(text) ? 1 : 0) || lines.some((l) => / replied to .{1,80}·\s*edited$/i.test(l));
    const mine = /^you$/i.test(sender);
    // A message that answers a video has a small copy of that video above it. That's not its own video.
    const films = [...item.querySelectorAll("video")], isFilm = /^(one|\d+) videos? attached/i.test(text), small = (v) => { const h = v.getBoundingClientRect().height; return h > 0 && h <= 110; };
    let film = null, asked = null;
    if (films.length) {
      if (!to && !(small(films[0]) && text && !isFilm)) film = films[0];
      else if (isFilm) { film = films.length > 1 ? films[films.length - 1] : small(films[0]) ? null : films[0]; asked = films.find((v) => v !== film) || null; }
      else if (labelled || small(films[0])) asked = films[0];
      else film = films[0];
    }
    return {
      kind: "message", sender: mine ? "You" : sender || st.title, mine, text, quote, to,
      // replying to a photo: the small first picture is the photo it answers
      qi: to && !quote && media.images.length > (text && !/^(one|\d+) .{1,40} attached(\.?$|, )/i.test(text) ? 0 : 1) ? 1 : 0,
      images: media.images, video: !!film, film, asked, ts, labelled, edited,
    };
  }

  /* ---------------- scanning: stable IDs ---------------- */
  // ID = hash(date+minute, sender, content) + a counter for identical messages
  // in the same minute. Content can still change while a picture loads, so every
  // minute is also sent as a whole: the program compares it with what's saved,
  // fills in what was missing and takes out copies.
  function scan(atStart = false) {
    const sc = st.scroller;
    const empty = { final: 0, known: 0, minTs: null, blank: 0, waiting: 0 };
    if (!sc || !here()) return empty;
    const list = findList(sc);
    if (!list) return empty;
    const items = [...list.children], now = Date.now();
    let g0 = null, lastTs = null, cur = null, hole = false, blank = 0; // blank: rows on screen that Messenger hasn't filled in yet
    const groups = []; // the messages on the page, minute by minute
    const box = sc.getBoundingClientRect(), old = st.rowAge || (st.rowAge = new WeakMap());
    const inView = (el) => { const r = el.getBoundingClientRect(); return r.height > 0 && r.bottom > box.top && r.top < box.bottom ? r : null; };
    // on screen, or just scrolled past: a step can carry a row off the edge while it's still loading
    const reached = (el) => { const r = el.getBoundingClientRect(), h = box.height; if (!r.height) return false; return st.phase === "down" ? r.top < box.bottom && r.bottom > box.top - h : r.bottom > box.top && r.top < box.bottom + h; };
    for (const el of items) {
      let it;
      try { it = extractItem(el); } catch { it = null; }
      if (!it) {
        old.delete(el);
        const empty = !norm(el.innerText) && !el.querySelector("img,video"), r = inView(el);
        if (empty && r && r.height > 40) blank++;
        // something belongs here that can't be read yet: don't judge the minutes next to it
        if ((empty && el.getBoundingClientRect().height > 20) || el.querySelector('[role="article"]')) { if (cur) cur.rough = true; hole = true; }
        continue;
      }
      if (it.kind === "divider") { lastTs = it.ts; continue; }
      const ts = it.ts != null ? it.ts : lastTs;
      if (ts == null && !atStart) continue; // no time known yet: wait for more to load
      if (ts != null) lastTs = ts;
      const g = ts != null ? minuteKey(ts) : "start";
      if (!cur || g !== g0) { g0 = g; cur = { g, rows: [], rough: hole, late: false }; groups.push(cur); }
      hole = false;
      // who sent it and when isn't filled in yet: give it a moment before believing it
      if (it.kind === "message" && !it.labelled) {
        if (!old.has(el)) old.set(el, now);
        if (now - old.get(el) < LATE_MS) { cur.late = true; if (inView(el)) blank++; }
      } else old.delete(el);
      cur.rows.push({ ...it, ts, el, exact: it.ts != null });
    }
    // The top-most minute may be cut off (older messages not loaded yet), so it's
    // left for the next pass, unless this is the very start of the chat.
    if (!atStart && groups.length) groups[0].late = true;

    // Anything on screen that isn't complete yet gets a moment before moving on, once.
    const due = (key) => { if (st.gaveUp.has(key)) return false; if (!st.tries.has(key)) st.tries.set(key, now); if (now - st.tries.get(key) < MEDIA_MS) return true; st.gaveUp.add(key); return false; };
    let final = 0, known = 0, knownBefore = 0, minTs = null, maxTs = null, fMin = null, fMax = null, waiting = 0;
    const before = st.knownAtStart || st.known, out = [];
    groups.forEach((grp, n) => {
      for (const r of grp.rows) if (r.ts != null) { if (minTs == null || r.ts < minTs) minTs = r.ts; if (maxTs == null || r.ts > maxTs) maxTs = r.ts; }
      const seen = grp.rows.filter((r) => reached(r.el));
      if (seen.length && n > 0 && n < groups.length - 1 && (grp.late || grp.rough) && due("minute " + grp.g)) waiting++;
      for (const r of seen) if (r.kind === "message" && /^(one|\d+) .{1,40} attached/i.test(r.text || "") && !/^(one|\d+) (audio|voice|file)/i.test(r.text) && !r.images.length && !r.video && due(grp.g + r.text + grp.rows.indexOf(r))) waiting++;
      // an answer without what it answers: that picture or video is still coming
      const halfAnswer = (r) => r.kind === "message" && r.to && !r.quote && !r.qi && !r.asked;
      for (const r of seen) if (halfAnswer(r) && due("answer " + grp.g + r.text + grp.rows.indexOf(r))) waiting++;
      if (grp.late) return;
      const counts = new Map(); let news = false;
      for (const r of grp.rows) {
        const content = [r.kind, r.kind === "message" ? (r.mine ? "me" : "them") : "", r.text || "", r.quote || "",
          r.images && r.images.length ? "img" + r.images.length : "", r.video ? "vid" : ""].join("|");
        const k = counts.get(content) || 0;
        counts.set(content, k + 1);
        r.id = hash(grp.g + "|" + content) + "-" + k;
        final++;
        if (r.ts != null) { if (fMin == null || r.ts < fMin) fMin = r.ts; if (fMax == null || r.ts > fMax) fMax = r.ts; }
        if (before.has(r.id)) knownBefore++;
        if (st.known.has(r.id)) known++; else news = true;
        // a video that isn't saved yet
        r.needs = r.kind === "message" && (r.video || r.asked) && (!st.known.has(r.id) || st.bare.has(r.id)) && !st.gaveUp.has(r.id);
      }
      // All of this minute is on the page when something older and something newer is too.
      const whole = (n > 0 || atStart) && n < groups.length - 1 && !grp.rough;
      const after = groups[n + 1] && groups[n + 1].rows[0], next = after && after.labelled ? after.text : "";
      const sum = hash(JSON.stringify([whole, next, grp.rows.map((r) => [r.id, r.to, r.edited])]));
      if (!news && st.checked.get(grp.g) === sum && !grp.rows.some((r) => r.needs)) return;
      if (!news && !whole && !grp.rows.some((r) => r.needs)) return;
      st.checked.set(grp.g, sum);
      out.push({ ts: grp.rows[0].ts, whole, next, rows: grp.rows });
      for (const r of grp.rows) { st.known.add(r.id); if (halfAnswer(r)) st.bare.add(r.id); }
    });
    if (st.running && st.phase === "down") { if (maxTs != null && (st.at == null || maxTs > st.at)) st.at = maxTs; }
    else if (minTs != null && st.running && (st.at == null || minTs < st.at)) st.at = minTs;
    for (const m of out) if (m.ts != null) {
      if (st.oldestTs == null || m.ts < st.oldestTs) st.oldestTs = m.ts;
      if (st.newestTs == null || m.ts > st.newestTs) st.newestTs = m.ts;
    }
    if (out.length) save(out);
    return { final, known, knownBefore, minTs, maxTs, fMin, fMax, blank, waiting };
  }

  /* ---------------- a picture of a video ---------------- */
  // Messenger plays videos without a still picture next to them, so one is taken
  // from the video itself. null: it hasn't loaded, or can't be read.
  const still = (v) => {
    if (!v.videoWidth || v.readyState < 2) return null;
    const k = Math.min(1, 640 / Math.max(v.videoWidth, v.videoHeight)), c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(v.videoWidth * k)); c.height = Math.max(1, Math.round(v.videoHeight * k));
    try { c.getContext("2d").drawImage(v, 0, 0, c.width, c.height); return c.toDataURL("image/jpeg", 0.82); } catch { return null; } // another site's video may not be copied
  };
  async function videoPicture(el, v, alone) {
    const back = alone ? null : [...el.querySelectorAll("*")].map((e) => [e, /url\(["']?((?:https|blob|data):[^"')]+)/.exec(getComputedStyle(e).backgroundImage || "")]).find(([e, m]) => m && e.getBoundingClientRect().width >= 64);
    if (v && /^(https?|blob|data):/.test(v.poster)) return v.poster;
    if (back) return back[1][1];
    if (!v) return null;
    const src = v.currentSrc || v.src || (v.querySelector("source") || {}).src || "";
    if (/^(https|blob):/.test(src)) { // a copy, so the one in the chat isn't touched
      const c = document.createElement("video"); c.muted = true; c.preload = "auto"; if (/^https/.test(src)) c.crossOrigin = "anonymous";
      const on = (name, ms) => new Promise((r) => { const t = setTimeout(() => r(false), ms); c.addEventListener(name, () => { clearTimeout(t); r(true); }, { once: true }); c.addEventListener("error", () => { clearTimeout(t); r(false); }, { once: true }); });
      try {
        const loaded = on("loadeddata", 6000); c.src = src;
        if (await loaded) { const at = Math.min(0.5, (c.duration || 0) / 4); if (at > 0 && isFinite(at)) { const moved = on("seeked", 2500); c.currentTime = at; await moved; } const s = still(c); if (s) return s; }
      } catch { /* try the one in the chat */ } finally { c.removeAttribute("src"); c.load(); }
    }
    if (v.readyState < 2) await new Promise((r) => { setTimeout(r, 2500); v.addEventListener("loadeddata", r, { once: true }); });
    return still(v);
  }

  async function blobToDataUrl(url) {
    try {
      const blob = await (await fetch(url)).blob();
      return await new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = () => res(url); r.readAsDataURL(blob); });
    } catch { return url; }
  }

  // The video itself, sent in pieces. From an address on Facebook's servers, the program gets it.
  async function sendVideo(chat, id, src) {
    const tell = async (o) => { const r = await fetch("/__chatsaver__", { method: "POST", body: JSON.stringify({ type: "clip", chat, id, ...o }), headers: { "Content-Type": "text/plain" } }); return ((await r.json()) || {}).ok; };
    if (/^https:/.test(src)) return tell({ src });
    if (!/^blob:/.test(src)) return false;
    const blob = await (await fetch(src)).blob(), step = 3e6; // not possible for a video that's being streamed
    if (!blob.size || blob.size > 200e6) return false;
    for (let at = 0; at < blob.size; at += step) {
      const data = (await new Promise((res, rej) => { const f = new FileReader(); f.onload = () => res(f.result); f.onerror = rej; f.readAsDataURL(blob.slice(at, at + step)); })).split(",")[1];
      if (!(await tell({ at, total: blob.size, mime: blob.type, data }))) return false;
    }
    return true;
  }

  async function save(minutes) {
    const chat = st.chat, title = st.title, url = location.href, last = st.lastSave || Promise.resolve(); // reading photos takes a moment, and the chat may change meanwhile
    const ready = Promise.all(minutes.map(async (m) => ({ ts: m.ts, whole: m.whole, next: m.next, rows: await Promise.all(m.rows.map(async (r) => {
      let images = r.images || [], thumb = false, qi = r.qi || 0;
      const needs = r.needs && !st.filming.has(r.id);
      if (needs && r.asked) { // the video it answers: only a picture of it
        const u = await videoPicture(r.el, r.asked, true).catch(() => null);
        if (u) { images = [u, ...images]; qi = 1; }
        if (!r.video && chat === st.chat) st.gaveUp.add(r.id);
      }
      if (needs && r.video) {
        st.filming.add(r.id);
        r.clip = true; const v = r.film; r.src = (v && (v.currentSrc || v.src || (v.querySelector("source") || {}).src)) || ""; // now: Messenger may reuse this row for another message
        const u = images.length > qi ? null : await videoPicture(r.el, v, !!r.asked || !!r.to).catch(() => null);
        if (u) { images = [...images, u]; thumb = !qi; }
      }
      images = await Promise.all(images.map((u) => (/^blob:/.test(u) ? blobToDataUrl(u) : u)));
      return { id: r.id, ts: r.ts, exact: r.exact, sender: r.kind === "system" ? "" : r.sender, mine: !!r.mine, labelled: !!r.labelled, text: r.text || "", quote: r.quote || "",
        images, thumb, video: !!r.video, system: r.kind === "system", to: r.to || "", qi, qv: !!r.asked, edited: !!r.edited };
    })) })));
    st.lastSave = (async () => { const list = await ready; await last; await send({ type: "save", chat, title, url, minutes: list }); })();
    const saved = st.lastSave, clip = st.lastClip || Promise.resolve();
    st.lastClip = (async () => { await saved; await clip; // one video at a time, next to the messages
      for (const m of minutes) for (const r of m.rows) if (r.clip) {
        const ok = await sendVideo(chat, r.id, r.src).catch(() => false);
        st.filming.delete(r.id); st.clips[ok ? 0 : 1]++; if (chat === st.chat) { if (ok) st.bare.delete(r.id); st.gaveUp.add(r.id); }
      } })(); // in the order they were read
    panel();
  }

  /* ---------------- run ---------------- */
  // You pick the direction: Go up or Go down, starting from where you are
  // (e.g. a pinned message you jumped to). Every message it passes is
  // checked; anything not saved yet is saved in its place. Messages already
  // saved go by quickly.
  //
  // It remembers which stretches of the chat it has read from end to end
  // ("checked stretches"). It only stops by itself when it knows the rest in
  // that direction is already checked:
  //  - Going up: once it reaches a checked stretch that goes all the way back
  //    to the first message, or it reaches the first message itself.
  //  - Going down: at the newest message (new messages can always come in,
  //    so it always goes to the end).
  const FAST_MS = CFG.fastMs || 120; // pace while everything on screen is already saved

  function start(dir) {
    if (st.running || !st.ready) return;
    st.scroller = findScroller();
    if (!st.scroller || !findList(st.scroller)) { st.note = "Open a conversation first."; panel(); return; }
    const sc = st.scroller;
    st.running = true;
    st.knownAtStart = new Set(st.known);
    st.gapsThisRun = 0;
    st.newThisRun = 0; st.fixed = 0; st.clips = [0, 0]; st.checked = new Map(); st.tries = new Map(); st.gaveUp = new Set(); // look at everything again
    st.topSince = 0;
    st.bottomSince = 0;
    st.lastSize = 0;
    st.at = null;
    st.note = "";
    st.runSpan = null;
    st.reachedStart = false;
    if (dir === "first") { st.phase = "up"; sc.scrollTop = sc.scrollHeight; } // first save: from the newest message up
    else st.phase = dir;
    schedule(400);
    send({ type: "log", chat: st.chat, running: true, text: st.phase === "up" ? "Started saving, going up." : "Started saving, going down." });
    panel();
  }

  function schedule(ms) {
    clearTimeout(st.pacer);
    st.pacer = setTimeout(() => {
      try { tick(); } catch (e) { send({ type: "log", chat: st.chat, text: "Problem: " + (e && e.stack || e) }); stop("Something went wrong, so it stopped. Click again to continue."); }
    }, ms);
  }

  // The stretch read without a break during this run.
  function growSpan(r) {
    if (r.fMin == null) return;
    if (!st.runSpan) st.runSpan = { from: r.fMin, to: r.fMax };
    else { st.runSpan.from = Math.min(st.runSpan.from, r.fMin); st.runSpan.to = Math.max(st.runSpan.to, r.fMax); }
  }
  function flushSpan(start) {
    if (st.runSpan || start) send({ type: "span", chat: st.chat, from: st.runSpan ? st.runSpan.from : null, to: st.runSpan ? st.runSpan.to : null, start: !!start });
    st.runSpan = null;
  }
  // Is everything older than `ts` already checked, back to the first message?
  function checkedBackToStart(ts) {
    if (ts == null) return false;
    return (st.spans || []).some((x) => x.from == null && x.to >= ts);
  }

  function stop(note) {
    clearTimeout(st.pacer);
    st.pacer = null;
    st.running = false;
    flushSpan(st.reachedStart);
    st.phase = null;
    st.knownAtStart = null;
    if (st.gapsThisRun) note += ` (${st.gapsThisRun} of them were missing in between and were put back in place.)`;
    if (st.fixed) note += ` Corrected ${st.fixed} saved earlier.`;
    if (st.clips[0]) note += ` Saved ${st.clips[0]} video${st.clips[0] > 1 ? "s" : ""}.`;
    if (st.clips[1]) note += ` ${st.clips[1]} video${st.clips[1] > 1 ? "s" : ""} couldn't be saved.`;
    st.note = note;
    const where = st.at != null ? ` Reached ${fmtWhen(st.at)}.` : "";
    send({ type: "log", chat: st.chat, running: false, text: `${note}${where} (${st.newThisRun} new, ${st.saved} saved in total)` });
    panel();
  }

  // Messenger shows a spinner at the top while it fetches older messages.
  function loadingAtTop(sc) {
    const box = sc.getBoundingClientRect();
    for (const el of sc.querySelectorAll('[role="progressbar"], [aria-busy="true"], [data-visualcompletion="loading-state"]')) {
      const r = el.getBoundingClientRect();
      if (r.height > 0 && r.bottom >= box.top - 50 && r.top <= box.top + box.height / 2) return true;
    }
    return false;
  }

  function progress() {
    if (Date.now() - st.lastProgress > 5000 && st.at != null) {
      st.lastProgress = Date.now();
      send({ type: "progress", chat: st.chat, at: st.at, saved: st.saved, fresh: st.newThisRun });
      flushSpanKeep();
    }
  }
  // save the checked stretch so far without ending it (in case Chrome closes)
  function flushSpanKeep() {
    if (st.runSpan) send({ type: "span", chat: st.chat, from: st.runSpan.from, to: st.runSpan.to, start: false });
  }

  function holdOn(sc, r) {
    const y = Math.round(sc.scrollTop);
    if (!st.hold || Math.abs(st.hold.y - y) > 2) st.hold = { y, since: Date.now() };
    const spent = Date.now() - st.hold.since, film = st.filming.size;
    if (!((r.blank || r.waiting) && spent < MEDIA_MS + 500) && !(film && spent < 30000)) return false;
    schedule(Math.min(PACE_MS, 300));
    return true;
  }

  function tick() {
    if (!st.running) return;
    if (chatKeyFromUrl() !== st.chat) return stop("You switched chats, so it stopped.");
    if (!here()) return schedule(300); // the messages are just changing
    if (!st.scroller || !st.scroller.isConnected) st.scroller = findScroller();
    const sc = st.scroller;
    if (!sc) return stop("Lost the message list.");
    const r = scan();
    growSpan(r);
    progress();
    if (st.phase === "down") return tickDown(sc, r);

    // Going up never stops just because messages are already saved: it keeps
    // going until the first message of the chat, or until you click Stop.
    const allKnown = r.final > 0 && r.known === r.final;
    const size = sc.scrollHeight;
    // Part of the screen not drawn or loaded yet: give it a moment so nothing is skipped.
    if (holdOn(sc, r)) return;
    if (sc.scrollTop > 2) {
      if (r.blank) flushSpan(); // moving on past something not drawn: don't count it as checked
      sc.scrollTop = Math.max(0, sc.scrollTop - sc.clientHeight * 0.8);
      st.topSince = 0;
      st.lastSize = size;
      panel();
      // Messages we already have go by quickly; slow down when there's new ones.
      return schedule(allKnown ? FAST_MS : PACE_MS);
    }
    // At the top of what's loaded: wait for Messenger to load older messages.
    // Only after a long quiet time (and no spinner) is it the first message.
    if (size !== st.lastSize || !st.topSince || loadingAtTop(sc)) st.topSince = Date.now();
    else if (Date.now() - st.topSince >= TOP_WAIT_MS) {
      const first = scan(true); // very top of the chat: the first minute is complete too
      growSpan(first);
      st.complete = true;
      st.reachedStart = true;
      send({ type: "complete", chat: st.chat });
      return stop(st.newThisRun ? `Reached the first message — saved ${st.newThisRun} new messages.` : "Reached the first message — nothing new.");
    }
    // Nudge so Messenger's loader fires (move down a bit, then back up). Only
    // go back to the top if nothing loaded meanwhile — otherwise we'd jump
    // past the messages that just came in.
    const nudge = Math.min(300, Math.round(sc.clientHeight / 3));
    sc.scrollTop = nudge;
    setTimeout(() => { if (st.running && sc.scrollHeight === size && sc.scrollTop <= nudge + 2) sc.scrollTop = 0; }, 200);
    st.lastSize = size;
    panel();
    schedule(PACE_MS);
  }

  function tickDown(sc, r) {
    const size = sc.scrollHeight;
    if (holdOn(sc, r)) return;
    const atBottom = sc.scrollTop + sc.clientHeight >= size - 2;
    if (!atBottom) {
      if (r.blank) flushSpan();
      sc.scrollTop = Math.min(size, sc.scrollTop + sc.clientHeight * 0.8);
      st.bottomSince = 0;
      st.lastSize = size;
      panel();
      return schedule(r.final > 0 && r.known === r.final ? FAST_MS : PACE_MS);
    }
    const done = () => stop(st.newThisRun ? `Reached the newest message — saved ${st.newThisRun} new messages.` : "Reached the newest message — nothing new.");
    // At the bottom of what's loaded. If it shows the newest saved message
    // (or newer), this is the end of the chat.
    if (st.newestTs == null || (r.maxTs != null && r.maxTs >= st.newestTs)) return done();
    // Otherwise Messenger still has newer messages to load (after jumping to
    // a pinned message, it only loads the part around it).
    if (size !== st.lastSize || !st.bottomSince) st.bottomSince = Date.now();
    else if (Date.now() - st.bottomSince >= BOTTOM_WAIT_MS) return done();
    const nudge = Math.min(300, Math.round(sc.clientHeight / 3));
    sc.scrollTop = size - sc.clientHeight - nudge;
    setTimeout(() => { if (st.running && sc.scrollHeight === size) sc.scrollTop = sc.scrollHeight; }, 200);
    st.lastSize = size;
    panel();
    schedule(PACE_MS);
  }

  // While a chat that's already in the archive is open, keep saving anything
  // new that shows up on screen (new messages, or history you scroll through).
  setInterval(() => {
    if (st.running || !st.ready || st.saved === 0) return;
    const now = here() ? onScreen() : [], last = st.last;
    st.last = new Set(now);
    if (!last || !now.some((l) => last.has(l))) return; // only what stays on screen, never a chat that is just opening
    st.scroller = st.scroller && st.scroller.isConnected ? st.scroller : findScroller();
    if (st.scroller) scan();
  }, 2000);

  /* ---------------- chat switching ---------------- */
  setInterval(() => {
    const key = chatKeyFromUrl();
    if (key === st.chat) {
      if (!key) return;
      if (!st.settled) {
        if (!arrived()) return;
        st.settled = true; st.oldLabels = null; st.logName = logName(); st.offSince = 0;
        st.title = threadTitle();
        send({ type: "hello", chat: key, title: st.title, url: location.href });
        setTimeout(() => { const pics = here() && st.chat === key ? findPics(key) : []; if (pics.length) send({ type: "pics", chat: key, pics }); }, 3000);
      }
      if (here()) { st.offSince = 0; st.shown = new Set(onScreen()); st.shownFor = key; }
      else if (!st.offSince) st.offSince = Date.now();
      else if (Date.now() - st.offSince > 4000) {
        st.offSince = 0;
        if (onScreen().some((l) => st.shown && st.shown.has(l))) { st.logName = logName(); st.title = threadTitle(); } // same messages: it was renamed
        else { st.settled = false; st.switchedAt = Date.now(); st.ready = false; } // look again from the start
      }
      return;
    }
    if (st.running) stop("You switched chats, so it stopped.");
    st.chat = key; st.ready = false; st.known = new Set(); st.saved = 0; st.complete = false; st.syncedTs = null; st.spans = [];
    st.note = ""; st.scroller = null; st.at = null; st.title = "";
    st.oldLabels = st.shownFor && st.shownFor !== key ? st.shown : null; st.oldName = st.logName;
    st.settled = false; st.switchedAt = Date.now(); st.last = null;
    st.checked = new Map(); st.bare = new Set(); st.tries = new Map(); st.gaveUp = new Set();
    panel();
  }, 500);

  // Replies from the program
  function receive(m) {
    if (m.type === "chatInfo" && m.chat === st.chat) {
      st.known = new Set(m.known || []); st.bare = new Set(m.bare || []);
      st.complete = !!m.complete;
      st.syncedTs = m.syncedTs ?? null;
      st.oldestTs = m.oldestTs ?? null;
      st.newestTs = m.newestTs ?? null;
      st.spans = m.spans || [];
      st.saved = m.count || 0;
      st.ready = true;
      panel();
    } else if (m.type === "saveInfo" && m.chat === st.chat) {
      st.saved = m.count ?? st.saved;
      if (st.running) { st.newThisRun += m.added || 0; st.fixed += m.fixed || 0; }
      // the program saw that some went in between already-saved messages
      if (m.gaps && st.running) { st.gapsThisRun = (st.gapsThisRun || 0) + m.gaps; panel(); }
    } else if (m.type === "syncInfo" && m.chat === st.chat) {
      st.complete = !!m.complete;
    } else if (m.type === "spanInfo" && m.chat === st.chat) {
      st.spans = m.spans || [];
    }
  }

  /* ---------------- on-page panel ---------------- */
  const css = `
  .cs-panel{position:fixed;right:18px;bottom:18px;z-index:2147483646;display:flex;align-items:center;gap:8px;max-width:520px;
    background:rgba(24,25,26,.94);color:#e4e6eb;font:600 12.5px/1.35 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;
    padding:10px 12px 10px 14px;border-radius:14px;box-shadow:0 6px 20px rgba(0,0,0,.35)}
  .cs-panel[hidden]{display:none}
  .cs-dot{width:8px;height:8px;border-radius:50%;background:#8a8d91;flex:none}
  .cs-dot.on{background:#31a24c;box-shadow:0 0 0 3px rgba(49,162,76,.25)}
  .cs-text{flex:1}
  .cs-text small{display:block;font-weight:400;color:#b0b3b8}
  .cs-btn{border:0;border-radius:999px;padding:7px 12px;cursor:pointer;font:600 12px/1 system-ui,sans-serif;background:#0866ff;color:#fff;white-space:nowrap}
  .cs-btn.alt{background:#3a3b3c;color:#e4e6eb}`;
  const panelEl = document.createElement("div");
  panelEl.className = "cs-panel";
  panelEl.hidden = true;
  function mount() {
    if (!document.body || !document.head) return setTimeout(mount, 200);
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    document.body.appendChild(panelEl);
    panel();
  }
  mount();

  const fmt = (n) => n.toLocaleString();
  function button(label, onclick, alt) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "cs-btn" + (alt ? " alt" : ""); b.textContent = label; b.onclick = onclick;
    return b;
  }
  // In the Keepbird app the buttons are in the app's own bar, so this page
  // only reports what it's doing.
  var told = "", toldAt = 0, telling = null; // var: panel() is first called above this line
  function tell() {
    clearTimeout(telling); telling = null;
    const m = { type: "state", chat: st.chat, title: st.title, ready: st.ready, running: st.running, phase: st.phase, at: st.at, fresh: st.newThisRun, gaps: st.gapsThisRun || 0,
      saved: st.saved, complete: st.complete, note: st.note, login: !!document.querySelector('input[type="password"]') };
    const s = JSON.stringify(m);
    if (s === told && Date.now() - toldAt < 4000) return;
    told = s; toldAt = Date.now(); send(m);
  }
  if (CFG.app) {
    setInterval(tell, 1000);
    window.__chatSaverRun = (what) => (what === "again" ? (st.chat = null, st.ready = false, st.saved = 0) : what === "stop" ? st.running && stop("Stopped. Run again any time to continue.") : start(what));
  }
  // The person's picture, from the chat list (two for a group).
  function findPics(key) {
    for (const a of document.querySelectorAll('a[href*="/t/"]')) {
      if ((/\/t\/([^/?#]+)/.exec(a.getAttribute("href")) || [])[1] !== key) continue;
      const pics = [...a.querySelectorAll("img, image")].filter((e) => e.getBoundingClientRect().width >= 28)
        .map((e) => e.getAttribute("src") || e.getAttribute("href") || e.getAttribute("xlink:href") || "").filter((u) => /^https:/.test(u)).slice(0, 2);
      if (pics.length) return pics;
    }
    return [];
  }

  function panel() {
    if (CFG.app) { if (!telling) telling = setTimeout(tell, 250); return; }
    panelEl.hidden = !st.chat || st.hidden;
    if (panelEl.hidden) return;
    const dot = document.createElement("span");
    dot.className = "cs-dot" + (st.running ? " on" : "");
    const txt = document.createElement("div");
    txt.className = "cs-text";
    const small = document.createElement("small");
    const parts = [dot, txt];
    if (!st.ready) {
      txt.textContent = "Keepbird";
      small.textContent = "Connecting…";
    } else if (st.running) {
      txt.textContent = `Saving… ${fmt(st.newThisRun)} new` + (st.gapsThisRun ? ` (${fmt(st.gapsThisRun)} filled in)` : "");
      small.textContent = ({ up: "Going up ↑ · ", down: "Going down ↓ · " }[st.phase] || "") +
        (st.at != null ? `Now at ${fmtWhen(st.at)} · ` : "") + `${fmt(st.saved)} saved in total`;
      if (st.saved) parts.push(button("View", () => send({ type: "openViewer", chat: st.chat }), true));
      parts.push(button("Stop", () => stop("Stopped. Run again any time to continue."), true));
    } else {
      txt.textContent = st.saved ? `${fmt(st.saved)} messages saved` : "Keepbird";
      small.textContent = st.note || (st.saved
        ? "Saves while it scrolls from where you are. Keeps going until the first or newest message, or until you click Stop."
        : "Saves this whole chat to your computer.");
      if (!st.saved) parts.push(button("Save this chat", () => start("first")));
      else {
        parts.push(button("↑ Go up", () => start("up")));
        parts.push(button("↓ Go down", () => start("down")));
        parts.push(button("View", () => send({ type: "openViewer", chat: st.chat }), true));
      }
    }
    txt.appendChild(small);
    panelEl.replaceChildren(...parts);
  }

  // for the self-test
  window.__chatSaverDebug = { parseDate, extractItem, findList, findScroller };
})();
