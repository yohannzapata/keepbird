/* Keepbird: the page inside the app's window (saved chats, export, and the bar above Messenger). */
(() => {
  const { fmtDate, fmtTime, dayKey, csvRow, makeZip } = MXP;
  const $ = (s, r = document) => r.querySelector(s), $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const mk = (tag, cls, txt) => { const e = document.createElement(tag); if (cls) e.className = cls; if (txt != null) e.textContent = txt; return e; };
  const icon = (n) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#i-' + n); s.append(u); return s; };
  const shell = window.chrome && window.chrome.webview; // the app's window; missing in a normal browser
  const tell = (o) => shell && shell.postMessage(JSON.stringify(o));
  const num = (n) => n.toLocaleString();
  const when = (ms) => new Date(ms).toLocaleString(undefined, { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  const day = (ms) => fmtDate(ms, 'mdy');
  async function api(name, body) {
    const r = await fetch('/api/' + name, body === undefined ? { headers: { 'X-Token': TOKEN, ...(document.hidden ? {} : { 'X-Seen': '1' }) }, cache: 'no-store' } : { method: 'POST', headers: { 'X-Token': TOKEN }, body: JSON.stringify(body) });
    const j = await r.json();
    if (j.error === 'reload') { location.reload(); throw new Error('Updating…'); }
    if (!r.ok) throw new Error(j.error);
    return j;
  }

  /* ---------- export choices (remembered) ---------- */
  const DEF = {
    title: '', showHeader: true, pageSize: 'A4', paper: 'light', pageNums: true,
    names: 'auto', images: true, quotes: true, system: true, textSize: 15, spacing: 10, imageSize: 260,
    time: true, dateLine: true, msgDate: false, approx: false, timeFmt: '12', dateFmt: 'mdy',
    onlyMatches: false, from: '', to: '', people: {}, split: 'none', splitN: 2000, cutLong: true,
  };
  const ONE = { title: '', from: '', to: '', onlyMatches: false }; // belong to one chat, so never carried over to another
  let S = { ...DEF, people: {}, q: '' };
  try { Object.assign(S, JSON.parse(localStorage.chatSaver || '{}'), ONE, { q: '' }); } catch { /* start fresh */ }
  if (S.split === 'count') S.split = 'auto'; // from before
  if (![500, 2000, 5000].includes(+S.splitN)) S.splitN = 2000;
  const keep = () => { const { q, ...o } = S; localStorage.chatSaver = JSON.stringify(o); };

  /* ---------- the open chat ---------- */
  let st = null, view = '', picked = null, job = null, senders = [], isGroup = false, guest = '', loadedAt = 0, loading = false;
  let part = null, winStart = null, win = [0, 0], hits = [], hit = -1, exporting = false;
  const imgCache = new Map();
  const PALETTE = ['#e4e6eb', '#d7f5dd', '#fde8c8', '#e4d9fb', '#fcd5d5', '#cdeefa'];
  function person(name) {
    if (!S.people[name]) {
      const i = Math.max(0, senders.filter((s) => s !== 'You').indexOf(name));
      S.people[name] = name === 'You' ? { bubble: '#0866ff', text: '#ffffff' } : { bubble: PALETTE[i % PALETTE.length], text: '#050505' };
    }
    return S.people[name];
  }
  function useJob(j) {
    job = j;
    senders = [...new Set(job.msgs.filter((m) => !m.system).map((m) => m.sender))];
    const others = senders.filter((s) => s !== 'You'), people = others.filter((s) => s !== 'Meta AI'); isGroup = people.length > 1; guest = people.length === 1 && others.length > 1 ? 'Meta AI' : ''; // asking Meta AI something doesn't make it a group
    senders.forEach(person);
  }
  function visible() {
    const list = filtered();
    if (S.split === 'none' || part == null) return list;
    const ps = splitParts(list);
    if (part >= ps.length) { part = null; return list; }
    return ps[part].msgs;
  }

  const monthName = (ts) => new Date(ts).toLocaleDateString(undefined, { month: 'long', year: 'numeric' });
  const mondayOf = (ts) => { const d = new Date(ts); return new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7)).getTime(); };
  // Which part a message belongs to (cheap: runs for every message).
  function groupKey(ts) {
    if (S.split === 'year') return String(new Date(ts).getFullYear());
    if (S.split === 'month') return dayKey(ts).slice(0, 7);
    if (S.split === 'week') return dayKey(mondayOf(ts));
    return dayKey(ts); // day
  }
  // The part's name (slower: runs once per part).
  function groupLabel(ts) {
    if (S.split === 'year') return String(new Date(ts).getFullYear());
    if (S.split === 'month') return monthName(ts);
    if (S.split === 'week') return 'Week of ' + fmtDate(mondayOf(ts), S.dateFmt);
    return fmtDate(ts, S.dateFmt);
  }
  // Splits a list of messages into parts. Messages without a time stay with
  // the message before them.
  let partsCache = { key: null, val: null };
  function splitParts(list) {
    if (list === filteredCache.val) {
      const key = [S.split, S.splitN, S.cutLong, S.dateFmt, S.timeFmt, filteredCache.key].join('|');
      if (partsCache.key !== key || partsCache.list !== list) partsCache = { key, list, val: splitPartsNow(list) };
      return partsCache.val;
    }
    return splitPartsNow(list);
  }
  const LONG = 5000; // more than this in one file is slow to open
  // Cuts a list into pieces of about n messages. Of the places around each n it
  // takes the one where the chat was quiet the longest, best between two days or months.
  function cutQuiet(list, n) {
    const out = []; let from = 0;
    while (list.length - from > n * 1.3) {
      let best = -1, at = from + n;
      for (let i = from + Math.ceil(n * 0.7); i <= Math.min(from + Math.floor(n * 1.3), list.length - 1); i++) {
        const a = list[i - 1].ts, b = list[i].ts; if (a == null || b == null) continue;
        const gap = Math.log2(1 + Math.max(0, b - a) / 60000); if (gap < best - 4) continue;
        const score = gap + (dayKey(a) !== dayKey(b) ? 1.5 : 0) + (dayKey(a).slice(0, 7) !== dayKey(b).slice(0, 7) ? 2 : 0) - (Math.abs(i - from - n) / n) * 4;
        if (score > best) { best = score; at = i; }
      }
      out.push(list.slice(from, at)); from = at;
    }
    out.push(list.slice(from)); return out;
  }
  function splitPartsNow(list) {
    if (S.split === 'none' || !list.length) return [{ msgs: list, label: '', key: 'all' }];
    let out = [];
    if (S.split === 'auto') out = cutQuiet(list, +S.splitN || 2000).map((msgs, i) => ({ msgs, key: 'a' + i }));
    else {
      let cur = null;
      for (const m of list) {
        const k = m.ts != null ? groupKey(m.ts) : null;
        if (!cur || (k && k !== cur.key)) { cur = { key: k || '?', label: k ? groupLabel(m.ts) : 'No date', msgs: [] }; out.push(cur); }
        cur.msgs.push(m);
      }
      if (S.cutLong) out = out.flatMap((p) => { const c = p.msgs.length > LONG * 1.3 ? cutQuiet(p.msgs, LONG) : [p.msgs]; return c.length < 2 ? [p] : c.map((msgs, i) => ({ msgs, key: `${p.key}#${i + 1}`, label: `${p.label}, ${i + 1} of ${c.length}`, piece: i + 1 })); });
    }
    for (const p of out) {
      p.first = p.last = null; p.photos = 0;
      for (const m of p.msgs) { if (m.ts != null) { if (p.first == null) p.first = m.ts; p.last = m.ts; } p.photos += (m.images || []).length; }
    }
    out.forEach((p, i) => { // the time is added when two parts share a day
      if (p.first == null) { p.range = ''; p.label = p.label || 'No date'; return; }
      const a = out[i - 1], b = out[i + 1], cutA = a && a.last != null && dayKey(a.last) === dayKey(p.first), cutB = b && b.first != null && dayKey(b.first) === dayKey(p.last);
      const x = fmtDate(p.first, S.dateFmt) + (cutA ? ', ' + fmtTime(p.first, S.timeFmt) : ''), y = fmtDate(p.last, S.dateFmt) + (cutB ? ', ' + fmtTime(p.last, S.timeFmt) : '');
      p.range = dayKey(p.first) === dayKey(p.last) ? (cutA || cutB ? `${fmtDate(p.first, S.dateFmt)}, ${fmtTime(p.first, S.timeFmt)} – ${fmtTime(p.last, S.timeFmt)}` : x) : `${x} – ${y}`;
      p.label = p.label || p.range;
    });
    return out;
  }
  const safeName = (s) => s.replace(/[\\/:*?"<>|]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80);
  // File names start with the date, so they're in order anywhere. Long lists go in folders.
  function fileNames(ps) {
    const used = new Set(), month = (t) => new Date(t).toLocaleDateString(undefined, { month: 'long' }), years = new Set(), months = new Set();
    for (const p of ps) if (p.first != null) { years.add(new Date(p.first).getFullYear()); months.add(dayKey(p.first).slice(0, 7)); }
    for (const p of ps) {
      let n = 'No date', dir = '';
      if (p.first != null) {
        const a = dayKey(p.first), b = dayKey(p.last), ym = a.slice(0, 7);
        n = S.split === 'year' ? ym.slice(0, 4) : S.split === 'month' ? `${ym} ${month(p.first)}` : S.split === 'day' ? `${a} ${new Date(p.first).toLocaleDateString(undefined, { weekday: 'long' })}` : S.split === 'week' && !p.piece ? `${dayKey(mondayOf(p.first))} week` : a === b ? a : `${a} to ${b}`;
        dir = S.split === 'day' ? (months.size > 1 ? `${ym} ${month(p.first)}/` : '') : S.split !== 'year' && years.size > 1 ? ym.slice(0, 4) + '/' : '';
      }
      if (p.piece) n += ` part ${String(p.piece).padStart(2, '0')}`;
      n = safeName(n); let u = n; for (let i = 2; used.has(dir + u); i++) u = `${n} (${i})`;
      used.add(dir + u); p.dir = dir; p.file = u;
    }
    return ps;
  }

  let filteredCache = { key: null, val: null };
  function filtered() {
    const key = [job.msgs.length, S.system, S.from, S.to, S.q, S.onlyMatches].join('|');
    if (filteredCache.val && filteredCache.key === key && filteredCache.msgs === job.msgs) return filteredCache.val;
    filteredCache = { key, msgs: job.msgs, val: filteredNow() };
    return filteredCache.val;
  }
  function filteredNow() {
    let list = job.msgs.slice();
    if (!S.system) list = list.filter((m) => !m.system);
    if (S.from) { const f = new Date(S.from + 'T00:00:00').getTime(); list = list.filter((m) => m.ts == null || m.ts >= f); }
    if (S.to) { const t = new Date(S.to + 'T23:59:59').getTime(); list = list.filter((m) => m.ts == null || m.ts <= t); }
    if (S.q && S.onlyMatches) { const q = S.q.toLowerCase(); list = list.filter((m) => (m.text + ' ' + m.quote).toLowerCase().includes(q)); }
    return list;
  }

  const showName = (m) => !m.mine && (S.names === 'always' || (S.names === 'auto' && (isGroup || m.sender === guest)));
  const timeFor = (m) => (m.ts != null && S.time && (m.exact || S.approx) ? fmtTime(m.ts, S.timeFmt) : '');
  const imgSrc = (u) => imgCache.get(u) || u;


  async function toDataUrl(url) {
    if (/^data:/.test(url)) return url;
    const blob = await (await fetch(url, { credentials: 'omit' })).blob();
    const bmp = await createImageBitmap(blob);
    const sc = Math.min(1, 1000 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * sc); c.height = Math.round(bmp.height * sc);
    const g = c.getContext('2d');
    const png = /png|gif|webp/.test(blob.type);
    if (!png) { g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); }
    g.drawImage(bmp, 0, 0, c.width, c.height);
    return c.toDataURL(png ? 'image/png' : 'image/jpeg', 0.86);
  }

  // "Ana replied to Ben", as Messenger writes it
  const isYou = (n) => /^you$/i.test(n || '');
  function replied(m) {
    const t = m.reply.to, self = t && (t === m.sender || /^(yourself|themsel(f|ves)|himself|herself)$/i.test(t));
    return `${m.mine ? 'You' : m.sender} replied${!t ? '' : self ? (m.mine ? ' to yourself' : ' to themself') : ` to ${isYou(t) ? 'you' : t}`}`;
  }
  const quoted = (m) => (m.reply && (m.quote || m.reply.image) ? `(replying to${m.reply.to ? ' ' + m.reply.to : ''}: ${m.quote || (m.reply.film ? 'a video' : 'a photo')})` : '');
  const attach = (m) => [...(m.video ? [] : m.images || []).map(() => '[image]'), m.video ? '[video]' : ''].filter(Boolean).join(' ');
  const enc = new TextEncoder();
  const bytes = (t, bom) => enc.encode((bom ? '\ufeff' : '') + t);
  // Builds one export of `list` as a file: { ext, data (Uint8Array) }.
  // For Images it returns several pages.
  async function build(fmt, list, label, p) {
    if (fmt === 'csv') {
      const rows = [csvRow(['Date', 'Time', 'Time is exact', 'Sender', 'Message', 'Reply to', 'Attachments'])];
      for (const m of list) {
        rows.push(csvRow([m.ts != null ? fmtDate(m.ts, 'iso') : '', m.ts != null ? fmtTime(m.ts, '24') : '', m.exact ? 'yes' : 'no',
          m.system ? 'system' : m.sender, (m.text || ''), (m.quote || (m.reply && m.reply.image ? (m.reply.film ? 'a video' : 'a photo') : '')), attach(m)]));
      }
      return [{ ext: '.csv', data: bytes(rows.join('\r\n'), true) }];
    }
    if (fmt === 'txt') {
      const title = (S.title || job.title) + (label ? ' — ' + label : '');
      let out = `${title}\r\n${'='.repeat(40)}\r\n`, day = null;
      for (const m of list) {
        const dk = m.ts != null ? dayKey(m.ts) : null;
        if (S.dateLine && dk && dk !== day) { out += `\r\n--- ${fmtDate(m.ts, S.dateFmt)} ---\r\n`; day = dk; }
        const stamp = [S.msgDate && m.ts != null ? fmtDate(m.ts, S.dateFmt) : '', timeFor(m)].filter(Boolean).join(' ');
        const body = [quoted(m), (m.text || ''), S.images ? attach(m) : ''].filter(Boolean).join(' ');
        out += m.system ? `* ${(m.text || '')}\r\n` : `${stamp ? '[' + stamp + '] ' : ''}${m.sender}: ${body}${m.edited ? ' (edited)' : ''}\r\n`;
      }
      return [{ ext: '.txt', data: bytes(out, true) }];
    }
    if (fmt === 'json') {
      const data = {
        title: S.title || job.title, part: label || undefined, exportedAt: new Date().toISOString(), source: job.url,
        messages: list.map((m) => ({
          timestamp: m.ts != null ? new Date(m.ts).toISOString() : null, timeIsExact: !!m.exact, sender: m.system ? null : m.sender,
          system: !!m.system, text: (m.text || ''), replyTo: (m.quote || '') || null, replyToSender: (m.reply && m.reply.to) || null, images: S.images && !m.video ? (m.images || []).length : 0, video: !!m.video, edited: !!m.edited,
        })),
      };
      return [{ ext: '.json', data: bytes(JSON.stringify(data, null, 2)) }];
    }
    if (fmt === 'html') return [{ ext: '.html', data: bytes(await pageDoc(label, p, false)) }];
    if (fmt === 'pdf') {
      const html = await pageDoc(label, p, true);
      const r = await fetch('/api/pdf?pageNums=' + (S.pageNums ? 1 : 0), { method: 'POST', headers: { 'X-Token': TOKEN }, body: html });
      if (!r.ok) throw new Error('PDF: ' + (await r.text()));
      return [{ ext: '.pdf', data: new Uint8Array(await r.arrayBuffer()) }];
    }
    if (fmt === 'img') {
      const pages = await renderPages(list, label);
      const files = [];
      for (let i = 0; i < pages.length; i++) {
        const blob = await new Promise((r) => pages[i].toBlob(r, 'image/png'));
        files.push({ ext: `-page-${String(i + 1).padStart(2, '0')}.png`, data: new Uint8Array(await blob.arrayBuffer()) });
      }
      return files;
    }
    return [];
  }
  const MIME = { csv: 'text/csv', txt: 'text/plain', json: 'application/json', html: 'text/html', pdf: 'application/pdf' };

  function loadImg(src) { return new Promise((res) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = src; }); }
  async function renderPages(list, label) {
    const W = 900, PAD = 40, SC = 2, PH = 1400;
    const dark = S.paper === 'dark';
    const bg = dark ? '#18191a' : '#ffffff', ink = dark ? '#e4e6eb' : '#050505', mut = '#8a8d91';
    const fs = Math.round(S.textSize * 1.15), lh = Math.round(fs * 1.35);
    const font = (w = 400, s = fs) => `${w} ${s}px system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif`;
    const mctx = document.createElement('canvas').getContext('2d');
    const maxBub = (W - PAD * 2) * 0.7, px = 14, py = 9, gap = S.spacing;
    const blocks = [];

    const wrap = (text, width) => {
      mctx.font = font();
      const words = [];
      for (const w of text.split(/(\s+)/)) if (w) words.push({ w });
      const lines = []; let cur = [], cw = 0;
      for (const wd of words) {
        if (wd.w.includes('\n')) { lines.push(cur); cur = []; cw = 0; continue; }
        const ww = mctx.measureText(wd.w).width;
        if (cw + ww > width && cur.length && wd.w.trim()) { lines.push(cur); cur = []; cw = 0; }
        if (!cur.length && !wd.w.trim()) continue;
        cur.push({ ...wd, ww }); cw += ww;
      }
      if (cur.length) lines.push(cur);
      return { lines, width: Math.min(width, Math.max(0, ...lines.map((l) => l.reduce((a, w) => a + w.ww, 0)))) };
    };

    if (S.showHeader) {
      const dated = list.filter((m) => m.ts != null);
      blocks.push({ t: 'head', h: 96, title: (S.title || job.title) + (label ? ' — ' + label : ''), sub: [senders.join(', '), dated.length ? `${fmtDate(dated[0].ts, S.dateFmt)} – ${fmtDate(dated[dated.length - 1].ts, S.dateFmt)}` : '', `${list.length} messages`].filter(Boolean).join('  ·  ') });
    }
    let day = null, prev = null;
    for (const m of list) {
      const dk = m.ts != null ? dayKey(m.ts) : null;
      if (S.dateLine && dk && dk !== day) { blocks.push({ t: 'date', h: 44, text: fmtDate(m.ts, S.dateFmt) }); prev = null; }
      if (dk) day = dk;
      if (m.system) { blocks.push({ t: 'sys', h: 30, text: m.text }); prev = null; continue; }
      const p = person(m.sender);
      const tight = prev && prev.sender === m.sender;
      const label = showName(m) && !tight && !(S.quotes && m.reply) ? m.sender : '';
      const inner = maxBub - px * 2;
      const tx = m.text ? wrap(m.text, inner) : { lines: [], width: 0 };
      const rep = S.quotes && m.reply ? { text: replied(m), h: 20 } : null;
      if (rep) {
        if (m.quote) { const q = wrap(m.reply.file ? 'Attachment' : m.quote, inner); q.lines = q.lines.slice(0, 3); rep.q = q; rep.w = q.width + px * 2; rep.h += q.lines.length * (lh - 2) + py * 2; }
        else if (m.reply.image && S.images) { const im = await loadImg(imgSrc(m.reply.image)); if (im) { const s = Math.min(1, 150 / im.width, 150 / im.height); rep.im = im; rep.w = Math.round(im.width * s); rep.ih = Math.round(im.height * s); rep.h += Math.max(20, rep.ih - 16); } }
      }
      const imgs = [];
      if (S.images) for (const u of m.images || []) {
        const im = await loadImg(imgSrc(u));
        if (im) { const s = Math.min(1, Math.min(S.imageSize, inner) / im.width); imgs.push({ im, w: Math.round(im.width * s), h: Math.round(im.height * s) }); }
      }
      const meta = [m.edited ? 'Edited' : '', S.msgDate && m.ts != null ? fmtDate(m.ts, S.dateFmt) : '', timeFor(m)].filter(Boolean).join(' · ');
      const vid = m.video && S.images && !imgs.length, bare = imgs.length && !m.text && !vid; // only pictures: no bubble
      const mh = imgs.reduce((a, i) => a + i.h + 6, 0), bw = Math.max(tx.width, vid ? 60 : 0) + px * 2;
      const bh = mh + (bare ? 0 : py * 2 + (tx.lines.length * lh + (vid ? lh : 0) || lh));
      blocks.push({ t: 'msg', m, p, tx, rep, imgs, meta, label, bare, mh, bw, bh, tight, h: (tight ? gap / 4 : gap) + (label ? 18 : 0) + (rep ? rep.h : 0) + bh + (meta ? 16 : 0) });
      prev = m;
    }

    // paginate
    const pages = [[]]; let y = PAD;
    for (const b of blocks) {
      if (y + b.h > PH - PAD && pages[pages.length - 1].length) { pages.push([]); y = PAD; }
      b.y = y; pages[pages.length - 1].push(b); y += b.h;
    }
    const out = [];
    for (let pi = 0; pi < pages.length; pi++) {
      const c = document.createElement('canvas'); c.width = W * SC; c.height = PH * SC;
      const g = c.getContext('2d'); g.scale(SC, SC);
      g.fillStyle = bg; g.fillRect(0, 0, W, PH);
      for (const b of pages[pi]) {
        if (b.t === 'head') {
          g.fillStyle = ink; g.font = font(700, 28); g.textBaseline = 'top'; g.fillText(b.title, PAD, b.y + 6);
          g.fillStyle = mut; g.font = font(400, 14); g.fillText(b.sub, PAD, b.y + 44);
          g.fillStyle = dark ? '#3a3b3c' : '#ddd'; g.fillRect(PAD, b.y + 74, W - PAD * 2, 1);
        } else if (b.t === 'date' || b.t === 'sys') {
          g.fillStyle = mut; g.font = b.t === 'date' ? font(700, 13) : `italic 400 13px system-ui,sans-serif`; g.textAlign = 'center'; g.textBaseline = 'middle';
          g.fillText(b.text, W / 2, b.y + b.h / 2 + 4); g.textAlign = 'left';
        } else {
          const top = b.y + (b.tight ? gap / 4 : gap);
          let ty = top;
          const x = b.m.mine ? W - PAD - b.bw : PAD;
          if (b.label) { g.fillStyle = mut; g.font = font(600, 12); g.textBaseline = 'top'; g.fillText(b.label, x + 8, ty); ty += 18; }
          if (b.rep) {
            const r = b.rep, left = (w) => (b.m.mine ? W - PAD - w : PAD); g.font = font(400, 12); g.textBaseline = 'top'; g.fillStyle = mut;
            g.fillText('\u21a9 ' + r.text, left(g.measureText('\u21a9 ' + r.text).width + 8) + (b.m.mine ? 0 : 8), ty + 2);
            if (r.q) { g.fillStyle = dark ? '#303134' : '#f0f2f5'; g.beginPath(); g.roundRect(left(r.w), ty + 20, r.w, r.h - 20 + 18, 18); g.fill(); drawLines(g, r.q.lines, left(r.w) + px, ty + 20 + py, lh - 2, mut, 1); }
            if (r.im) { g.save(); g.globalAlpha = 0.5; g.beginPath(); g.roundRect(left(r.w), ty + 20, r.w, r.ih, 16); g.clip(); g.drawImage(r.im, left(r.w), ty + 20, r.w, r.ih); g.restore(); }
            ty += r.h;
          }
          let cy = ty;
          for (const i of b.imgs) { const ixi = b.m.mine ? W - PAD - i.w : PAD; g.save(); g.beginPath(); g.roundRect(ixi, cy, i.w, i.h, 10); g.clip(); g.drawImage(i.im, ixi, cy, i.w, i.h); g.restore(); cy += i.h + 6; }
          if (!b.bare) { g.fillStyle = b.p.bubble; g.beginPath(); g.roundRect(x, cy, b.bw, b.bh - b.mh, 18); g.fill(); cy += py; }
          g.textBaseline = 'top';
          if (b.m.video && b.imgs.length) { const i = b.imgs[0], cx = (b.m.mine ? W - PAD - i.w : PAD) + i.w / 2, my = ty + i.h / 2; g.fillStyle = 'rgba(0,0,0,.55)'; g.beginPath(); g.arc(cx, my, 24, 0, 7); g.fill(); g.fillStyle = '#fff'; g.beginPath(); g.moveTo(cx - 7, my - 11); g.lineTo(cx + 12, my); g.lineTo(cx - 7, my + 11); g.fill(); }
          if (b.m.video && S.images && !b.imgs.length) { g.fillStyle = b.p.text; g.font = font(400, fs - 2); g.fillText('▶ video', x + px, cy); cy += lh; }
          drawLines(g, b.tx.lines, x + px, cy, lh, b.p.text, 1);
          if (b.meta) { g.fillStyle = mut; g.font = font(400, 11); g.textAlign = b.m.mine ? 'right' : 'left'; g.fillText(b.meta, b.m.mine ? W - PAD - 8 : x + 8, ty + b.bh + 3); g.textAlign = 'left'; }
        }
      }
      if (S.pageNums) { g.fillStyle = mut; g.font = font(400, 11); g.textAlign = 'center'; g.textBaseline = 'alphabetic'; g.fillText(`${pi + 1} / ${pages.length}`, W / 2, PH - 16); g.textAlign = 'left'; }
      out.push(c);
    }
    return out;

    function drawLines(g, lines, x, y, lineH, color, scale) {
      g.font = font(400, fs * scale);
      lines.forEach((line, li) => {
        let cx = x;
        for (const w of line) {
          const ww = w.ww;
          g.fillStyle = color; g.fillText(w.w, cx, y + li * lineH + 2);
          cx += ww;
        }
      });
    }
  }


  /* ---------- drawing messages ---------- */
  const shape = (d) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'), x = document.createElementNS('http://www.w3.org/2000/svg', 'path'); s.setAttribute('viewBox', '0 0 24 24'); x.setAttribute('d', d); s.append(x); return s; }; // drawn in place, so exported pages have it too
  const arrow = () => shape('M10.500 4.300v4.200C17.500 8.700 21.500 12.700 22 20c-2.300-3.600-5.700-5.300-11.500-5.300v4.200c0 .9-1 1.300-1.600.7L2.300 12.700a1.500 1.500 0 0 1 0-2.100L8.900 3.600c.6-.6 1.600-.2 1.600.7z');
  const clip = () => shape('M16.500 6v11.500a4 4 0 0 1-8 0V5a2.500 2.500 0 0 1 5 0v10.500a1 1 0 0 1-2 0V6H10v9.500a2.500 2.500 0 0 0 5 0V5a4 4 0 0 0-8 0v12.500a5.500 5.500 0 0 0 11 0V6z');
  const PAGE = 1500; // drawing everything at once would freeze the window
  function withMarks(text, parent, mark) {
    if (!mark) { parent.append(text); return; }
    const low = text.toLowerCase(), q = S.q.toLowerCase(); let at = 0;
    if (low.length === text.length) for (let i; (i = low.indexOf(q, at)) >= 0; at = i + q.length) parent.append(text.slice(at, i), mk('mark', '', text.slice(i, i + q.length)));
    parent.append(text.slice(at));
  }
  const LINK = /\bhttps?:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+\.[^\s<>"']+/gi;
  function linksIn(text) { // [where, what was written, the address]
    const out = [];
    for (const m of (text || '').matchAll(LINK)) {
      let t = m[0].replace(/[.,!?;:]+$/, ''); if (t.endsWith(')') && !t.includes('(')) t = t.slice(0, -1);
      try { const u = new URL(/^www/i.test(t) ? 'https://' + t : t); if (u.hostname.includes('.')) out.push([m.index, t, u]); } catch { /* not an address */ }
    }
    return out;
  }
  const anchorTo = (u) => { const a = mk('a'); a.href = u.href; a.target = '_blank'; a.rel = 'noreferrer noopener'; return a; };
  function withLinks(text, parent) {
    let at = 0; for (const [i, t, u] of linksIn(text)) { const a = anchorTo(u); a.textContent = t; parent.append(text.slice(at, i), a); at = i + t.length; }
    parent.append(text.slice(at));
  }
  const playIcon = () => shape('M8 5.200v13.600c0 .8.900 1.300 1.600.8l10-6.800a1 1 0 0 0 0-1.600l-10-6.800c-.7-.5-1.600 0-1.600.8z');
  // A video: its picture with a play button on it. Saved ones play right there.
  function videoBox(m, live) {
    const box = mk('div', 'film' + (m.images && m.images.length ? '' : ' none') + (m.clip ? '' : ' unsaved')), play = mk('span', 'play'); play.append(playIcon());
    if (m.images && m.images.length) { const i = mk('img'); i.loading = 'lazy'; i.alt = 'video'; i.src = imgSrc(m.images[0]); box.append(i); }
    else if (m.clip && live) { const v = mk('video'); v.preload = 'metadata'; v.muted = true; v.src = m.clip + '#t=0.1'; box.append(v); box.classList.remove('none'); }
    box.append(play);
    if (!m.clip) box.append(mk('small', '', live ? 'Video not saved' : 'Video'));
    if (live && m.clip) { box.title = 'Play'; box.onclick = (e) => { e.stopPropagation(); if (box.classList.contains('on')) return; const v = mk('video'); v.controls = true; v.src = m.clip; box.classList.remove('none'); box.classList.add('on'); box.replaceChildren(v); v.play().catch(() => {}); }; }
    return box;
  }
  // "Edited", like in Messenger. Click it to see what it said before.
  function editedTag(m, live) {
    if (!live || !m.was || !m.was.length) return mk('span', 'edited', 'Edited');
    const b = mk('button', 'edited', 'Edited'); b.title = 'See what it said before';
    b.onclick = () => { const w = b.closest('.msg'), old = w.querySelector('.was'); if (old) return old.remove(); const d = mk('div', 'was'); m.was.forEach((t) => d.append(mk('div', '', t))); w.append(d); };
    return b;
  }
  // Draws `only` (a whole part, for an export) into `host`, or what's on screen.
  function render(only, host) {
    const paper = host || $('#paper'), forExport = !!host;
    paper.className = 'paper' + (S.paper === 'dark' ? ' dark' : '');
    paper.style.setProperty('--bubbleFs', S.textSize + 'px'); paper.style.setProperty('--gap', S.spacing + 'px'); paper.style.setProperty('--imgw', S.imageSize + 'px');
    paper.replaceChildren();
    const list = only ? only.msgs : visible(), dated = list.filter((m) => m.ts != null);
    const shown = only || shownPart();
    let from = 0, to = list.length;
    if (!forExport && list.length > PAGE) {
      from = winStart == null ? (part != null ? 0 : list.length - PAGE) : Math.max(0, Math.min(winStart, list.length - PAGE));
      to = from + PAGE;
    }
    if (!forExport) win = [from, to];
    const live = !forExport && $('.stage').classList.contains('live'); // on screen, show what Messenger shows, whatever the export choices are
    const o = live ? { ...S, showHeader: false, dateLine: true, images: true, quotes: true, time: true, msgDate: false, dateFmt: 'mdy', names: 'auto' } : S;
    const named = (m) => !m.mine && (o.names === 'always' || (o.names === 'auto' && (isGroup || m.sender === guest)));
    const more = (txt, dir) => { const b = mk('button', 'more', txt); b.onclick = () => slide(dir); return b; };
    if (o.showHeader) {
      const h = mk('header');
      h.append(mk('h1', '', (S.title || job.title || 'Chat') + (shown && shown.label ? ' — ' + shown.label : '')));
      h.append(mk('p', '', [senders.join(', '), dated.length ? `${fmtDate(dated[0].ts, S.dateFmt)} – ${fmtDate(dated[dated.length - 1].ts, S.dateFmt)}` : '', `${list.length} messages`].filter(Boolean).join('  ·  ')));
      paper.append(h);
    }
    if (from > 0) paper.append(more(`Show earlier messages (${num(from)})`, -1));
    let prevDay = null, prev = null, lastTs = null, lastRow = null;
    const me = live && st && st.chats.find((c) => c.key === picked), emoji = /^(?:\p{Extended_Pictographic}|\p{Emoji_Modifier}|\u200d|\ufe0f|\s){1,14}$/u;
    const mark = !forExport && S.q;
    for (const m of list.slice(from, to)) {
      const dk = m.ts != null ? dayKey(m.ts) : null;
      if (live) {
        // Messenger writes the time in the middle when there was a pause, not under every message
        if (m.ts != null && (lastTs == null || dk !== prevDay || m.ts - lastTs > 3600000)) { const d = mk('div', 'dateline', stampText(m.ts)); d.dataset.day = dk; paper.append(d); prev = null; }
        if (m.ts != null) lastTs = m.ts;
      } else if (o.dateLine && dk && dk !== prevDay) { paper.append(mk('div', 'dateline', fmtDate(m.ts, o.dateFmt))); prev = null; }
      if (dk) prevDay = dk;
      if (m.system) { const e = mk('div', 'sys'); e.dataset.uid = m.uid; withMarks(m.text || '', e, mark); paper.append(e); prev = null; continue; }
      const p = person(m.sender), rep = o.quotes && m.reply, same = prev && prev.sender === m.sender && !rep;
      const wrap = mk('div', 'msg' + (m.mine ? ' mine' : '') + (same ? ' tight' : ''));
      if (live && same && lastRow) lastRow.classList.add('joined');
      if (rep) { const h = mk('div', 'rep'); h.append(arrow(), mk('span', '', replied(m))); if (m.edited) h.append(mk('span', '', '·'), editedTag(m, live)); wrap.append(h); }
      else if (named(m) && !same) wrap.append(mk('div', 'who', m.sender));
      if (m.edited && !rep) { const h = mk('div', 'edit'); h.append(editedTag(m, live)); wrap.append(h); }
      const pics = o.images && ((m.images && m.images.length) || m.video), film = m.video ? videoBox(m, live) : null;
      const b = mk('div', 'bubble'), pb = mk('div', 'bubble media'); // pictures stand on their own, next to the text bubble
      b.style.background = p.bubble; b.style.color = p.text;
      const own = pics ? (m.text ? [pb, b] : [pb]) : [b];
      let body = own[0];
      if (rep && (m.quote || (m.reply.image && o.images))) { // the message it answers, faded, tucked behind
        const q = mk('div', 'orig' + (m.quote ? '' : ' pic') + (m.reply.file ? ' file' : ''));
        if (m.quote) { const t = mk('div'); withMarks(m.quote, t, mark); q.append(t); if (m.reply.file) q.append(clip()); } else { const i = mk('img'); i.loading = 'lazy'; i.alt = m.reply.film ? 'video it replies to' : 'photo it replies to'; i.src = imgSrc(m.reply.image); q.append(i); if (m.reply.film) { const s = mk('span', 'play'); s.append(playIcon()); q.append(s); q.classList.add('vid'); } }
        if (live && m.reply.uid) { q.title = 'Go to this message'; q.classList.add('go'); q.onclick = () => { const i = visible().findIndex((x) => x.uid === m.reply.uid); if (i >= 0) { const e = toIndex(i, 'center'); if (e) e.classList.add('hit'); } }; }
        body = mk('div', 'pair'); body.append(q, ...own);
      } else if (own.length > 1) { body = mk('div', 'pair'); body.append(...own); }
      if (o.images) {
        if (film) pb.append(film); else for (const u of m.images || []) { const i = mk('img'); i.loading = 'lazy'; i.alt = 'image'; i.src = imgSrc(u); pb.append(i); }
      }
      if (m.text) { const t = mk('div'); if (live && !mark) withLinks(m.text, t); else withMarks(m.text, t, mark); b.append(t); }
      if (live && m.text && !m.reply && !(m.images || []).length && emoji.test(m.text)) b.classList.add('big');
      if (live && !m.mine) { const line = mk('div', 'line'); line.append(avatar(isGroup || !me || m.sender === guest ? { key: '', title: m.sender, pics: 0 } : me), body); wrap.append(line); } else wrap.append(body);
      if (live && m.ts != null) for (const e of own) e.title = when(m.ts);
      lastRow = wrap;
      const tm = m.ts != null && o.time && (m.exact || S.approx) ? fmtTime(m.ts, S.timeFmt) : '';
      const meta = live ? '' : [o.msgDate && m.ts != null ? fmtDate(m.ts, o.dateFmt) : '', tm].filter(Boolean).join(' · ');
      if (meta) wrap.append(mk('div', 'meta', meta));
      wrap.dataset.uid = m.uid;
      paper.append(wrap); prev = m;
    }
    if (to < list.length) paper.append(more(`Show later messages (${num(list.length - to)})`, 1));
    if (!list.length) paper.append(mk('div', 'sys', 'No messages match.'));
  }
  // "4:12 PM" today, "Mon 4:12 PM" this week, then the date, as Messenger does it
  function stampText(ts) {
    const t = fmtTime(ts, '12'), today = new Date(); today.setHours(0, 0, 0, 0); const d = new Date(ts);
    if (ts >= today.getTime()) return t;
    if (ts >= today.getTime() - 6 * 864e5) return d.toLocaleDateString('en-US', { weekday: 'short' }) + ' ' + t;
    return fmtDate(ts, 'mdy') + ', ' + t;
  }
  const shownPart = () => (S.split !== 'none' && part != null ? splitParts(filtered())[part] : null);
  let off = new Set(); // parts that aren't ticked
  const chosen = () => { const ps = splitParts(filtered()); return S.split === 'none' ? ps : ps.filter((p) => !off.has(p.key)); };

  // Keeps the message you're looking at in the same place after a redraw.
  function anchor() {
    const s = $('.stage'), top = s.getBoundingClientRect().top;
    const atBottom = win[1] >= visible().length && s.scrollTop + s.clientHeight >= s.scrollHeight - 30;
    for (const e of $$('[data-uid]', $('#paper'))) { const r = e.getBoundingClientRect(); if (r.bottom > top) return { uid: e.dataset.uid, off: r.top - top, atBottom }; }
    return null;
  }
  function restore(a, follow) {
    const s = $('.stage'); if (!a) return;
    if (follow && a.atBottom) { s.scrollTop = s.scrollHeight; return; }
    const e = $(`[data-uid="${CSS.escape(a.uid)}"]`, $('#paper'));
    if (e) s.scrollTop += e.getBoundingClientRect().top - s.getBoundingClientRect().top - a.off;
  }
  function slide(dir) { const a = anchor(); winStart = Math.max(0, win[0] + dir * (PAGE / 2)); render(); restore(a); }
  $('.stage').addEventListener('scroll', () => { // older and newer messages appear by themselves, like in Messenger
    const s = $('.stage'); if (!job) return;
    if (s.scrollHeight === put[1] && Math.abs(s.scrollTop - put[0]) > 2) { stuck = false; held = null; } // moved by you, not by a picture loading
    if (s.scrollTop < 200 && win[0] > 0) slide(-1);
    else if (s.scrollTop + s.clientHeight > s.scrollHeight - 200 && win[1] < visible().length) slide(1);
  }, { passive: true });
  function toIndex(i, block) {
    const list = visible(); if (!list[i]) return;
    stuck = false; held = null;
    if (i < win[0] || i >= win[1]) { winStart = Math.max(0, i - PAGE / 2); render(); }
    const e = $(`[data-uid="${CSS.escape(list[i].uid)}"]`, $('#paper'));
    $$('.hit').forEach((x) => x.classList.remove('hit'));
    if (e) { e.scrollIntoView({ block }); held = [e, block]; mark(); return e; }
  }
  const toEnd = () => { const s = $('.stage'); s.scrollTop = part != null ? 0 : s.scrollHeight; stuck = part == null; mark(); };
  // Pictures that load a moment later push the newest message down: follow it until you scroll.
  let put = [0, 0]; const mark = () => { const s = $('.stage'); put = [s.scrollTop, s.scrollHeight]; };
  let stuck = false, held = null; // held: the message you jumped to stays in view the same way
  for (const e of ['wheel', 'pointerdown', 'keydown', 'touchstart']) $('.stage').addEventListener(e, () => { stuck = false; held = null; }, { passive: true });
  const follow = () => { if (stuck) $('.stage').scrollTop = $('.stage').scrollHeight; else if (held && held[0].isConnected) held[0].scrollIntoView({ block: held[1] }); mark(); };
  $('.stage').addEventListener('load', follow, true); new ResizeObserver(follow).observe($('#paper'));
  function redraw() { // after changing what's shown
    winStart = null; render(); toEnd(); drawParts(); drawHits();
  }

  /* ---------- search in the chat ---------- */
  function drawHits() {
    const q = S.q.toLowerCase();
    hits = q ? visible().flatMap((m, i) => ((m.text || '') + '\n' + (m.quote || '')).toLowerCase().includes(q) ? [i] : []) : [];
    hit = hits.length - 1; showHit();
  }
  function showHit() {
    $('#hits').textContent = !S.q ? '' : hits.length ? `${num(hits.length - hit)} of ${num(hits.length)}` : 'No matches';
    $('#older').disabled = hit <= 0; $('#newer').disabled = hit < 0 || hit >= hits.length - 1;
    if (hit >= 0) { const e = toIndex(hits[hit], 'center'); if (e) e.classList.add('hit'); }
  }
  let typing;
  $('#q').oninput = () => { clearTimeout(typing); typing = setTimeout(() => { S.q = $('#q').value.trim(); if (S.onlyMatches) redraw(); else { const a = anchor(); render(); restore(a); drawHits(); } }, 200); };
  $('#q').onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); $(e.shiftKey ? '#newer' : '#older').click(); } else if (e.key === 'Escape') finder(false); };
  $('#older').onclick = () => { hit--; showHit(); }; $('#newer').onclick = () => { hit++; showHit(); };
  $('#jump').onchange = (e) => {
    if (!e.target.value) return;
    const t = new Date(e.target.value + 'T00:00:00').getTime(), i = visible().findIndex((m) => m.ts != null && m.ts >= t);
    toIndex(i < 0 ? visible().length - 1 : i, 'start');
  };
  function finder(on) {
    $('#finder').hidden = !on; $('#findBtn').setAttribute('aria-pressed', on);
    if (on) { $('#q').focus(); return; }
    const had = S.q; S.q = ''; $('#q').value = ''; $('#jump').value = '';
    if (had && job) { if (S.onlyMatches) redraw(); else { const a = anchor(); render(); restore(a); drawHits(); } }
  }
  $('#findBtn').onclick = () => finder($('#finder').hidden); $('#findX').onclick = () => finder(false);

  /* ---------- export ---------- */
  const busy = (t, bad) => { const b = $('#busy'); b.textContent = t; b.className = bad ? 'bad' : ''; };
  const fileBase = () => ((S.title || job.title || 'chat').replace(/[^\p{L}\p{N}\- ]+/gu, '').trim().replace(/\s+/g, '-').slice(0, 60) || 'chat') + '-' + dayKey(Date.now());
  function download(blob, name) {
    const a = mk('a'); a.href = URL.createObjectURL(blob); a.download = name;
    document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  // Pictures go inside HTML, PDF and PNG files. Only the ones for this part are loaded.
  async function loadImages(list, note) {
    if (!S.images) return;
    const queue = [...new Set(list.flatMap((m) => (m.images || []).concat((m.reply && m.reply.image) || [])))].filter((u) => !imgCache.has(u)), all = queue.length; let done = 0;
    const work = async () => { while (queue.length) { check(); const u = queue.shift(); try { imgCache.set(u, await toDataUrl(u)); } catch { /* picture missing */ } done++; if (done % 10 === 0) busy(`${note}Loading pictures, ${num(done)} of ${num(all)}…`); } };
    await Promise.all([work(), work(), work(), work()]);
  }
  let cssText = null;
  // Previous, all parts, next: at the top and bottom of every web page.
  const NAV = '.nav{max-width:860px;margin:0 auto;padding:12px 4px;display:flex;justify-content:space-between;gap:16px;font:600 14px system-ui,sans-serif}.nav a{color:#0866ff;text-decoration:none}.nav a:hover{text-decoration:underline}.nav span{flex:1}.nav span:nth-child(2){text-align:center}.nav span:last-child{text-align:right}@media print{.nav{display:none}}';
  async function pageDoc(label, p, forPdf) {
    cssText = cssText || await (await fetch('/viewer/paper.css')).text();
    const host = mk('div'); render(p, host);
    $$('img', host).forEach((i) => i.removeAttribute('loading'));
    const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
    const bg = forPdf ? (S.paper === 'dark' ? '#18191a' : '#ffffff') : (S.paper === 'dark' ? '#0e0f10' : '#f0f2f5');
    return `<!doctype html><html><head><meta charset="utf-8"><title>${esc((S.title || job.title) + (label ? ' — ' + label : ''))}</title><meta name="viewport" content="width=device-width,initial-scale=1"><style>${cssText}body{background:${bg};padding:${forPdf ? 0 : 20}px;-webkit-print-color-adjust:exact;print-color-adjust:exact}</style><style>@page{size:${S.pageSize};margin:14mm}${p.nav && !forPdf ? NAV : ''}</style></head><body>${forPdf ? '' : p.nav || ''}${host.outerHTML}${forPdf ? '' : p.nav || ''}</body></html>`;
  }
  let cancelled = false; const check = () => { if (cancelled) throw new Error('cancelled'); };
  $('#cancel').onclick = () => { cancelled = true; $('#cancel').disabled = true; busy('Stopping…'); };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const link = (path) => path.split('/').map(encodeURIComponent).join('/');
  async function exportAs(fmt) {
    fileNames(splitParts(filtered())); const ps = chosen(), split = ps.length > 1;
    if (!ps.length) { busy('Tick at least one part first.', true); return; }
    if (!ps.some((p) => p.msgs.length)) { busy('There are no messages to export.', true); return; }
    const fmts = fmt === 'all' ? ['pdf', 'html', 'txt', 'csv', 'json'] : [fmt], heavy = fmts.some((f) => /pdf|html|img/.test(f));
    const base = fileBase() + (S.split !== 'none' && !split ? '-' + ps[0].file.replace(/\s+/g, '-') : ''), zip = makeZip.stream(), total = ps.reduce((n, p) => n + p.msgs.length, 0);
    let files = 0, seen = 0, only = null, drew = 0;
    const put = (name, data) => { files++; if (files === 1) only = { name, data }; else { if (only) { zip.add(only.name, only.data); only = null; } zip.add(name, data); } };
    if (split && fmts.includes('html')) put((fmt === 'all' ? 'HTML/' : '') + '00 Start here.html', bytes(startPage(ps)));
    for (let i = 0; i < ps.length; i++) {
      const q = ps[i], note = split ? `${i + 1} of ${ps.length}, ${q.label}. ` : '', p = { msgs: q.msgs, label: q.label || '' };
      const up = q.dir ? '../' : '', to = (x, t) => (x ? `<a href="${up}${link(x.dir + x.file + '.html')}">${esc(t(x.label))}</a>` : '');
      if (split) p.nav = `<div class="nav"><span>${to(ps[i - 1], (l) => '‹ ' + l)}</span><span><a href="${up}${link('00 Start here.html')}">All parts</a></span><span>${to(ps[i + 1], (l) => l + ' ›')}</span></div>`;
      if (heavy) { busy(note + 'Loading pictures…'); await loadImages(p.msgs, note); }
      for (const f of fmts) {
        check(); $('#prog i').style.width = (100 * (seen + (q.msgs.length * fmts.indexOf(f)) / fmts.length)) / total + '%';
        busy(`${note}Making ${f === 'img' ? 'the images' : f.toUpperCase()}…`);
        if (Date.now() - drew > 80) { await new Promise((r) => setTimeout(r, 20)); drew = Date.now(); } // lets the window draw
        const name = split ? q.dir + (f === 'img' ? q.file + '/' : '') + q.file : base;
        for (const o of await build(f, p.msgs, p.label, p)) put((fmt === 'all' ? f.toUpperCase() + '/' : '') + name + o.ext, o.data);
      }
      seen += q.msgs.length; imgCache.clear(); // thousands of pictures don't fit in memory at once
    }
    check(); $('#prog i').style.width = '100%';
    if (only) download(new Blob([only.data], { type: MIME[fmt] || 'image/png' }), only.name);
    else download(zip.end(), base + (split ? '-' + ({ auto: 'parts' }[S.split] || 'by-' + S.split) : '') + (fmt === 'all' ? '-all-formats' : fmt === 'img' ? '-images' : '') + '.zip');
    busy(`Done: ${files === 1 ? 'one file' : num(files) + ' files in one .zip'}.`);
  }
  // The first page of a split HTML export: every part, with how much is in it.
  function startPage(ps) {
    const max = Math.max(...ps.map((p) => p.msgs.length)); let head = null;
    const rows = ps.map((p) => {
      const g = groupOf(p), h = g !== head ? `<h2>${esc(g)}</h2>` : ''; head = g;
      return `${h}<a href="${link(p.dir + p.file + '.html')}"><b>${esc(p.label)}</b><small>${esc(about(p))}</small><i style="width:${Math.max(1, Math.round((100 * p.msgs.length) / max))}%"></i></a>`;
    }).join('');
    return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(S.title || job.title)}</title><style>body{font:15px/20px system-ui,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#050505}h1{margin:0}p{color:#65676b;margin:4px 0 16px}h2{font-size:15px;margin:24px 0 4px}a{display:block;padding:10px 12px;border-radius:10px;color:inherit;text-decoration:none}a:hover{background:#f0f2f5}small{display:block;color:#65676b}i{display:block;height:4px;border-radius:2px;background:#0866ff;margin-top:6px}</style></head><body><h1>${esc(S.title || job.title)}</h1><p>${num(ps.reduce((n, p) => n + p.msgs.length, 0))} messages in ${num(ps.length)} parts</p>${rows}</body></html>`;
  }
  $$('[data-fmt]').forEach((b) => (b.onclick = async () => {
    if (exporting || !job) return;
    exporting = true; cancelled = false; $('#cancel').disabled = false; $('#prog i').style.width = '0'; $('#prog').hidden = false; $$('[data-fmt]').forEach((x) => (x.disabled = true));
    try { await exportAs(b.dataset.fmt); } catch (e) { imgCache.clear(); if (cancelled) busy('Stopped. Nothing was saved.'); else busy("That didn't work: " + e.message, true); }
    exporting = false; $('#prog').hidden = true; $$('[data-fmt]').forEach((x) => (x.disabled = false));
  }));
  const about = (p) => `${num(p.msgs.length)} message${p.msgs.length === 1 ? '' : 's'}${p.photos ? ` · ${num(p.photos)} photo${p.photos === 1 ? '' : 's'}` : ''}${p.range && p.range !== p.label && (p.piece || S.split === 'week') ? ' · ' + p.range : ''}`;
  const groupOf = (p) => (p.first == null ? 'No date' : S.split === 'day' ? monthName(p.first) : S.split === 'year' ? '' : String(new Date(p.first).getFullYear()));
  const HINT = {
    none: 'Everything goes in one file.', auto: 'Cuts where the chat went quiet, so a conversation stays together.',
    year: 'One file for each year.', month: 'One file for each month.', week: 'One file for each week, Monday to Sunday.', day: 'One file for each day.',
  };
  let shownGroups = new Set(), openFor = '';
  function drawParts() {
    const box = $('#parts'), split = S.split !== 'none', y = box.scrollTop; box.replaceChildren();
    $('#splitInfo').textContent = HINT[S.split]; $('#sizeRow').hidden = S.split !== 'auto'; $('#cutRow').hidden = !split || S.split === 'auto' || S.split === 'day'; $('#partTools').hidden = !split;
    drawReading(); if (!job) return;
    if (!split) { ticked(); return; }
    const ps = splitParts(filtered()), groups = new Map(), max = Math.max(1, ...ps.map((p) => p.msgs.length));
    ps.forEach((p, i) => { const g = groupOf(p); if (!groups.has(g)) groups.set(g, []); groups.get(g).push([p, i]); });
    const key = [picked, S.split].join(); if (openFor !== key) { openFor = key; shownGroups = new Set(ps.length <= 24 ? groups.keys() : [[...groups.keys()].pop()]); }
    const tick = (ids, name) => { const c = mk('input'); c.type = 'checkbox'; c.ids = ids; c.setAttribute('aria-label', 'Export ' + name); c.onchange = () => { for (const k of ids) if (c.checked) off.delete(k); else off.add(k); ticked(); }; return c; };
    for (const [g, list] of groups) {
      const rows = mk('div', 'rows');
      if (groups.size > 1) {
        const h = mk('div', 'grp'), b = mk('button'), n = list.reduce((a, [p]) => a + p.msgs.length, 0), set = (on) => { b.setAttribute('aria-expanded', on); rows.hidden = !on; if (on) { shownGroups.add(g); fillRows(); } else shownGroups.delete(g); };
        b.append(mk('b', '', g), mk('small', '', `${num(list.length)} file${list.length === 1 ? '' : 's'} · ${num(n)} messages`), icon('more')); b.onclick = () => set(rows.hidden); h.append(tick(list.map(([p]) => p.key), g), b); box.append(h);
        set(shownGroups.has(g));
      } else fillRows();
      box.append(rows);
      function fillRows() { // only made when they're seen: a long chat has hundreds of days
        if (rows.firstChild) return;
        for (const [p, i] of list) {
          const r = mk('div', 'part'), b = mk('button'), bar = mk('i'); r.dataset.i = i; bar.style.width = Math.max(1, (100 * p.msgs.length) / max) + '%'; b.title = 'Read this part';
          b.append(mk('span', '', p.label), mk('small', '', about(p)), bar); b.onclick = () => { part = part === i ? null : i; winStart = null; render(); toEnd(); drawHits(); drawReading(); };
          r.append(tick([p.key], p.label), b); rows.append(r);
        }
        ticked(); drawReading();
      }
    }
    ticked(); drawReading(); box.scrollTop = y;
  }
  // The ticks, and what an export would save now.
  function ticked() {
    for (const c of $$('#parts input')) { const n = c.ids.filter((k) => !off.has(k)).length; c.checked = n > 0; c.indeterminate = n > 0 && n < c.ids.length; c.closest('.part,.grp').classList.toggle('no', !n); }
    const ps = chosen(), all = splitParts(filtered()).length, msgs = ps.reduce((n, p) => n + p.msgs.length, 0), a = $('#allParts');
    a.checked = ps.length > 0; a.indeterminate = ps.length > 0 && ps.length < all; $('#partCount').textContent = `${num(ps.length)} of ${num(all)} ticked`;
    $('#sum').textContent = !ps.length ? 'Nothing is ticked below.' : `${num(msgs)} messages in ${ps.length === 1 ? 'one file' : num(ps.length) + ' files'}`;
  }
  $('#allParts').onchange = (e) => { off.clear(); if (!e.target.checked) for (const p of splitParts(filtered())) off.add(p.key); ticked(); };
  // The strip above the chat while you read one part.
  function drawReading() {
    const p = job && shownPart(), n = p ? splitParts(filtered()).length : 0; $('#partBar').hidden = !p;
    for (const r of $$('#parts .part')) r.classList.toggle('on', +r.dataset.i === part);
    if (p) { $('#partName').textContent = p.label; $('#partPrev').disabled = part === 0; $('#partNext').disabled = part >= n - 1; }
  }
  const goPart = (i) => { part = i; winStart = null; render(); toEnd(); drawHits(); drawReading(); const r = i != null && $(`#parts .part[data-i="${i}"]`); if (r) r.scrollIntoView({ block: 'nearest' }); };
  $('#partPrev').onclick = () => goPart(part - 1); $('#partNext').onclick = () => goPart(part + 1); $('#partOff').onclick = () => goPart(null);
  function drawPeople() {
    const box = $('#people'); box.replaceChildren();
    for (const n of senders) {
      const p = person(n), row = mk('div', 'person'); row.append(mk('span', '', n));
      for (const [label, k] of [['Bubble', 'bubble'], ['Text', 'text']]) { const l = mk('label', '', label), i = mk('input'); i.type = 'color'; i.value = p[k]; i.oninput = () => { p[k] = i.value; keep(); preview(true); }; l.append(i); row.append(l); }
      box.append(row);
    }
  }
  // Changing how the file looks shows the file; otherwise you see the chat.
  function preview(on) {
    const a = anchor(); $('.stage').classList.toggle('live', !on); $('#previewNote').hidden = !on; render(); restore(a, true);
  }
  $('#previewOff').onclick = () => preview(false);
  const fill = () => $$('[data-k]').forEach((e) => { const v = S[e.dataset.k]; if (e.type === 'checkbox') e.checked = !!v; else if (e.type === 'radio') e.checked = e.value === String(v); else e.value = v; });
  $$('[data-k]').forEach((e) => e.addEventListener('input', () => {
    const k = e.dataset.k; S[k] = e.type === 'checkbox' ? e.checked : k === 'splitN' ? +e.value : e.type === 'range' || e.type === 'number' ? +e.value || 0 : e.value; keep();
    if (!job) return;
    if (k === 'split' || k === 'splitN' || k === 'cutLong') { const had = part != null; part = null; off.clear(); if (had) redraw(); else drawParts(); }
    else if (e.dataset.look !== undefined) { if (k === 'dateFmt' || k === 'timeFmt') drawParts(); preview(true); }
    else if (k in ONE || k === 'system') { part = null; off.clear(); redraw(); }
  }));
  $('#reset').onclick = () => { S = { ...DEF, people: {}, q: S.q }; senders.forEach(person); keep(); fill(); drawPeople(); part = null; off.clear(); preview(false); redraw(); };
  // a side panel makes the chat narrower or wider; what you were reading stays in view
  function side(id, on) { const a = job && $(id).hidden === on ? anchor() : null; $(id).hidden = !on; if (a) { restore(a, true); if (a.atBottom && part == null) stuck = true; mark(); } }
  function panel(on) { if (on) things(false); side('#panel', on); $('#exportBtn').setAttribute('aria-pressed', on); if (!on && job && !$('#previewNote').hidden) preview(false); }
  $('#exportBtn').onclick = () => panel($('#panel').hidden); $('#hidePanel').onclick = () => panel(false);

  /* ---------- photos, files and links ---------- */
  let tab = 'media', kind = 'Photo', all = null; // all: everything in the open chat, newest first
  function collect() {
    if (all && all.job === job) return all;
    all = { job, Photo: [], GIF: [], Sticker: [], Video: [], files: [], links: [] };
    for (let i = job.msgs.length - 1; i >= 0; i--) {
      const m = job.msgs[i]; if (m.system) continue;
      if (m.video) all.Video.push({ m, u: m.images.find((u) => /^\/media\//.test(u)) || '' });
      else for (let k = m.images.length - 1; k >= 0; k--) if (/^\/media\//.test(m.images[k])) (all[m.kind] || all.Photo).push({ m, u: m.images[k] });
      if (m.file !== undefined) all.files.push({ m });
      for (const [, t, u] of linksIn(m.text).reverse()) all.links.push({ m, t, u });
    }
    return all;
  }
  const byLine = (m) => [m.mine ? 'You' : m.sender, m.ts != null ? day(m.ts) : ''].filter(Boolean).join(' · ');
  function drawThings() {
    if ($('#things').hidden || !job) return;
    const a = collect(), box = $('#tBox'), kinds = $('#tKinds'); box.replaceChildren(); kinds.replaceChildren();
    for (const b of $$('#tTabs button')) b.setAttribute('aria-pressed', b.dataset.tab === tab);
    if (tab === 'media') {
      const has = [['Photo', 'Photos'], ['Video', 'Videos'], ['GIF', 'GIFs'], ['Sticker', 'Stickers']].filter(([k]) => a[k].length);
      if (has.length && !a[kind].length) kind = has[0][0];
      for (const [k, name] of has) { const b = mk('button', '', name); b.append(mk('small', '', num(a[k].length))); b.setAttribute('aria-pressed', k === kind); b.onclick = () => { kind = k; drawThings(); box.scrollTop = 0; }; kinds.append(b); }
    }
    const list = tab === 'media' ? a[kind] : a[tab], tiles = tab === 'media';
    if (!list.length) { box.append(mk('p', 'none', { media: 'No photos or videos in this chat yet.', files: 'No files in this chat yet.', links: 'No links in this chat yet.' }[tab])); return; }
    if (tab === 'files') box.append(mk('p', 'hint', 'Keepbird saves the names, not the files. Click one to find it in the chat.'));
    if (tab === 'media' && kind === 'Video') { const n = list.filter((x) => !x.m.clip).length; if (n) box.append(mk('p', 'hint', `${n === 1 ? "1 video isn't" : `${num(n)} videos aren't`} saved yet. Open this chat in Messenger here and click Go up to get ${n === 1 ? 'it' : 'them'}.`)); }
    let month = null, into = box;
    list.forEach((x, i) => {
      const mo = x.m.ts != null ? monthName(x.m.ts) : 'No date';
      if (mo !== month) { month = mo; box.append(mk('h3', '', mo)); into = mk('div', tiles ? 'tiles' : ''); box.append(into); }
      if (tiles && kind === 'Video') {
        const b = mk('button', 'filmtile' + (x.m.clip ? '' : ' unsaved')); b.title = byLine(x.m); b.setAttribute('aria-label', `video, ${b.title}`);
        if (x.u) { const p = mk('img'); p.loading = 'lazy'; p.decoding = 'async'; p.alt = ''; p.src = x.u; b.append(p); }
        const s = mk('span', 'play'); s.append(playIcon()); b.append(s); b.onclick = () => (x.m.clip ? show(list.filter((y) => y.m.clip), list.filter((y) => y.m.clip).indexOf(x)) : goTo(x.m)); into.append(b); return;
      }
      if (tiles) {
        const b = mk('button', kind === 'Sticker' ? 'whole' : ''), p = mk('img'); p.loading = 'lazy'; p.decoding = 'async'; p.alt = ''; p.src = x.u; p.onerror = () => b.remove();
        b.title = byLine(x.m); b.setAttribute('aria-label', `${kind === 'GIF' ? kind : kind.toLowerCase()}, ${b.title}`); b.append(p); b.onclick = () => show(list, i); into.append(b); return;
      }
      const row = mk('div', 'thing'), main = tab === 'links' ? anchorTo(x.u) : mk('button'), pic = mk('span', 'pic');
      if (x.u && tab === 'media') { const p = mk('img'); p.loading = 'lazy'; p.alt = ''; p.src = x.u; pic.append(p); } else pic.append(icon(tab === 'links' ? 'link' : tab === 'media' ? 'play' : x.m.kind === 'File' ? 'file' : 'mic'));
      const t = mk('span', 'txt'), name = tab === 'links' ? x.u.hostname.replace(/^www\./, '') : tab === 'media' ? 'Video' : x.m.file || x.m.kind;
      t.append(mk('b', 'name', name)); if (tab === 'links') t.append(mk('small', '', (x.u.pathname + x.u.search).replace(/^\/$/, '') || x.u.hostname)); t.append(mk('small', '', byLine(x.m)));
      main.title = tab === 'links' ? x.u.href : name; main.append(pic, t); row.append(main);
      if (tab === 'links') { const g = mk('button', 'ic'); g.title = 'Show in chat'; g.setAttribute('aria-label', g.title); g.append(icon('chat')); g.onclick = () => goTo(x.m); row.append(g); } else main.onclick = () => goTo(x.m);
      into.append(row);
    });
  }
  function goTo(m) { // the message in the chat, whatever is being shown there now
    if (innerWidth < 1240) things(false);
    if (!$('#previewNote').hidden) preview(false);
    const at = () => visible().findIndex((x) => x.uid === m.uid); let i = at();
    if (i < 0 && part != null) { goPart(null); i = at(); }
    if (i < 0) { Object.assign(S, { from: '', to: '', onlyMatches: false }); fill(); redraw(); i = at(); }
    const e = i >= 0 && toIndex(i, 'center'); if (e) e.classList.add('hit');
  }
  function things(on) {
    if (on) panel(false);
    side('#things', on); $('#thingsBtn').setAttribute('aria-pressed', on); if (on) drawThings(); else $('#tBox').replaceChildren();
  }
  $('#thingsBtn').onclick = () => things($('#things').hidden); $('#hideThings').onclick = () => things(false);
  for (const b of $$('#tTabs button')) b.onclick = () => { tab = b.dataset.tab; drawThings(); $('#tBox').scrollTop = 0; };

  /* one picture, large */
  let big = [], bigAt = 0;
  function show(list, i) { big = list; bigAt = i; flip(0); if (!$('#big').open) $('#big').showModal(); }
  const stopFilm = () => { const v = $('#bigFilm'); if (v.getAttribute('src')) { v.pause(); v.removeAttribute('src'); v.load(); } };
  function flip(by) {
    const i = bigAt + by; if (!big[i]) return; bigAt = i; const { m, u } = big[i];
    const film = !!m.clip && m.video; $('#bigFilm').hidden = !film; $('#bigPic').hidden = film; if (film) { $('#bigFilm').src = m.clip; if (u) $('#bigFilm').poster = u; else $('#bigFilm').removeAttribute('poster'); $('#bigFilm').play().catch(() => {}); } else stopFilm();
    if (!film) $('#bigPic').src = u; $('#bigPic').alt = `Picture from ${byLine(m)}`; $('#bigWho').replaceChildren(mk('b', '', m.mine ? 'You' : m.sender), mk('small', '', m.ts != null ? when(m.ts) : ''));
    $('#bigPrev').disabled = !big[i + 1]; $('#bigNext').disabled = !big[i - 1]; // newest first
  }
  $('#bigPrev').onclick = () => flip(1); $('#bigNext').onclick = () => flip(-1); $('#bigX').onclick = () => $('#big').close();
  $('#big').onclick = (e) => { if (e.target === $('#big')) $('#big').close(); };
  $('#big').onclose = () => { stopFilm(); $('#bigPic').removeAttribute('src'); };
  $('#big').onkeydown = (e) => { if (e.target === $('#bigFilm')) return; if (e.key === 'ArrowLeft') flip(1); else if (e.key === 'ArrowRight') flip(-1); };
  $('#bigGo').onclick = () => { const m = big[bigAt].m; $('#big').close(); goTo(m); };
  $('#bigSave').onclick = async () => {
    const { m } = big[bigAt], u = m.video && m.clip ? m.clip : big[bigAt].u;
    try { const r = await fetch(u); if (!r.ok) throw 0; download(await r.blob(), `${job.title} ${m.ts != null ? dayKey(m.ts) : ''} ${u.split('/').pop().split('?')[0]}`.replace(/[<>:"/\\|?*]/g, '-')); } catch { $('#bigWho').textContent = "That picture couldn't be saved."; }
  };
  $('.stage').addEventListener('click', (e) => {
    const p = e.target.closest('.bubble.media img'); if (p && p.closest('.film')) return; if (!p || !job || !$('.stage').classList.contains('live')) return;
    const uid = p.closest('[data-uid]').dataset.uid, a = collect(), list = ['Photo', 'GIF', 'Sticker', 'Video'].map((k) => a[k]).find((l) => l.some((x) => x.m.uid === uid && x.u));
    if (list) { const pics = list.filter((x) => x.u && !x.m.video), n = [...p.parentNode.querySelectorAll('img')].indexOf(p), here = pics.findIndex((x) => x.m.uid === uid && x.u === x.m.images[n]); show(pics, here < 0 ? pics.findIndex((x) => x.m.uid === uid) : here); }
  });

  /* ---------- saved chats ---------- */
  const TINT = ['#f0284a', '#f7923b', '#45bd62', '#2abba7', '#1877f2', '#8c5cf5', '#d656b5', '#6b7c93'];
  function avatar(c) {
    const a = mk('span', 'av'), i = mk('i', '', ([...c.title][0] || '?').toUpperCase());
    i.style.background = TINT[[...c.title].reduce((n, x) => (n * 31 + x.codePointAt(0)) % 9973, 7) % TINT.length]; a.append(i); a.setAttribute('aria-hidden', 'true');
    for (let n = 0; n < (c.pics || 0); n++) { const m = new Image(); m.alt = ''; m.onerror = () => m.remove(); m.onload = () => i.remove(); m.src = `/pic/${c.key}/${n}`; a.append(m); }
    if (c.pics > 1) a.classList.add('two');
    return a;
  }
  // "0" counts as "o", and accents don't matter
  const plain = (s) => s.toLowerCase().normalize('NFD').replace(/\p{M}/gu, '').replace(/0/g, 'o');
  const drawn = {}, once = (k, v, f) => { const s = JSON.stringify(v); if (drawn[k] !== s) { drawn[k] = s; f(); } };
  const isSaving = (key) => !!(st.live && st.live.running && st.live.chat === key);
  const nowAt = () => (st.live.at ? `Saving… at ${day(st.live.at)}` : 'Saving…');
  function two(name, sub, cls) { const t = mk('span', 'txt'); t.append(mk('b', 'name', name)); const s = mk('small', cls || '', sub); t.append(s); return t; }
  function drawList() {
    const q = plain($('#find').value.trim()), list = st.chats.filter((c) => plain(c.title).includes(q));
    once('list', [list.map((c) => [c.key, c.title, c.last, c.to, c.pics, c.count, isSaving(c.key) && nowAt()]), picked], () => {
      const box = $('#list'), y = box.scrollTop; box.replaceChildren();
      for (const c of list) {
        const b = mk('button', 'row'), t = mk('span', 'txt'), s = mk('span', 'sub'); b.setAttribute('aria-pressed', c.key === picked);
        t.append(mk('span', 'name', c.title), s);
        if (isSaving(c.key)) s.append(mk('span', 'live', nowAt()));
        else if (c.last) s.append(mk('span', '', (c.last.mine && !c.last.system ? 'You: ' : '') + c.last.text.replace(/\s+/g, ' ')), mk('span', '', c.to ? '\u00a0· ' + fmtDate(c.to, 'mdy').replace(new RegExp(', ' + new Date().getFullYear() + '$'), '') : ''));
        b.append(avatar(c), t); b.onclick = () => open(c.key); box.append(b);
      }
      if (!list.length && st.chats.length) box.append(mk('p', 'hint pad', 'No chat with that name.'));
      box.scrollTop = y;
    });
  }
  $('#find').oninput = () => st && drawList();
  function drawBar() {
    const c = st.chats.find((x) => x.key === picked);
    $('#bar').hidden = !c; $('.stage').hidden = !job; $('#none').hidden = !!c;
    if (!c) {
      $('#none h2').textContent = st.chats.length ? 'No chat selected' : 'No saved chats yet';
      $('#none p').textContent = st.chats.length ? 'Pick a chat on the left to read or export it.' : st.app ? 'Open Messenger here, pick a chat and click Save this chat.' : 'Open a chat in the Messenger window and click Save this chat.';
      $('#noneGo').hidden = !st.app || !!st.chats.length; return;
    }
    const s = isSaving(c.key);
    once('bar', [c.key, c.title, c.count, c.complete, c.from, c.pics, s && nowAt()], () => {
      $('#who').replaceChildren(avatar(c), two(c.title, s ? `${nowAt()} · ${num(c.count)} messages` : `${num(c.count)} messages${c.from ? ' since ' + day(c.from) : ''}${c.complete ? '' : ' · not finished'}`, s ? 'live' : ''));
    });
    $('#update').hidden = !st.app; $('#update span').textContent = s ? 'Show in Messenger' : 'Get new messages'; $('#update').title = $('#update span').textContent;
  }
  async function open(key) {
    if (exporting || key === picked) return;
    picked = key; job = null; part = null; off.clear(); winStart = null; Object.assign(S, ONE, { q: '' }); $('#q').value = ''; finder(false); fill(); busy('');
    $('.stage').classList.add('live'); $('#previewNote').hidden = true; $('#paper').replaceChildren();
    localStorage.lastChat = key; drawList(); drawBar(); $('#tBox').replaceChildren(); $('#tKinds').replaceChildren(); await load(); $('#tBox').scrollTop = 0;
  }
  async function load() {
    if (loading || exporting || !picked) return; loading = true; const key = picked;
    try {
      const j = await api('job/' + encodeURIComponent(key));
      if (key === picked && !exporting) {
        const first = !job, a = first ? null : anchor();
        useJob(j); loadedAt = Date.now(); drawBar(); drawPeople();
        if (first) redraw(); else { if (a && a.atBottom) winStart = null; render(); restore(a, true); drawParts(); }
        const y = $('#tBox').scrollTop; drawThings(); $('#tBox').scrollTop = y;
      }
    } catch { /* tried again at the next look */ }
    loading = false; if (key !== picked) load();
  }

  /* ---------- Messenger, and the bar above it ---------- */
  let problem = '';
  async function run(what) { problem = ''; try { await api('run', { what }); } catch (e) { problem = e.message; } poll(); }
  function drawMess() {
    const l = st.live, c = l && l.chat && st.chats.find((x) => x.key === l.chat);
    $('#navSave .dot').hidden = !(l && l.running);
    once('mess', [l && { ...l, seen: 0 }, c && [c.pics, c.title], problem], () => {
      const box = $('#mBtns'); box.replaceChildren();
      const btn = (txt, ic, f, main) => { const b = mk('button', 'b' + (main ? ' main' : '')); if (ic) b.append(icon(ic)); b.append(mk('span', '', txt)); b.onclick = f; box.append(b); };
      let title = 'Messenger', sub = 'Opening…', blue = false;
      if (l && l.login) sub = 'Sign in below. You only do this once.';
      else if (l && !l.chat) sub = 'Pick a chat below to save it.';
      else if (l) {
        title = l.title || (c && c.title) || 'This chat';
        if (!l.ready) sub = 'Getting ready…';
        else if (l.running) {
          blue = true; sub = `${l.phase === 'down' ? 'Going down' : 'Going up'}${l.at ? ', now at ' + when(l.at) : ''} · ${num(l.fresh)} new${l.gaps ? `, ${num(l.gaps)} filled in` : ''} · ${num(l.saved)} saved`;
          btn('Stop', 'stop', () => run('stop'));
        } else {
          sub = l.note || (l.saved ? `${num(l.saved)} messages saved. Go up or down from where you are in the chat.` : "Not saved yet. It scrolls through the whole chat by itself.");
          if (!l.saved) btn('Save this chat', 'save', () => run('first'), true);
          else { btn('Go up', 'up', () => run('up')); btn('Go down', 'down', () => run('down'), true); }
        }
        if (l.saved && c) btn('Read', 'chat', () => { setView('chats'); open(l.chat); });
      }
      if (problem) { sub = problem; blue = false; }
      const t = two(title, sub, blue ? 'live' : ''); t.title = sub;
      $('#mWho').replaceChildren(...(l && l.chat ? [avatar(c || { key: l.chat, title, pics: 0 })] : []), t);
    });
  }
  function place() { // tells the app where Messenger goes
    if (view !== 'save') { tell({ view: 'chats' }); return; }
    const r = $('#slot').getBoundingClientRect(), k = devicePixelRatio;
    tell({ view: 'save', x: Math.round(r.left * k), y: Math.round(r.top * k), w: Math.round(r.width * k), h: Math.round(r.height * k) });
  }
  function setView(v) {
    view = v; const m = v === 'save';
    const by = { panel: '#exportBtn', things: '#thingsBtn' }; $$('.lib').forEach((e) => (e.hidden = m || !!by[e.id] && $(by[e.id]).getAttribute('aria-pressed') !== 'true')); $('#mess').hidden = !m;
    $('#navChats').setAttribute('aria-pressed', !m); $('#navSave').setAttribute('aria-pressed', m);
    place();
  }
  addEventListener('resize', place);
  $('#navChats').onclick = () => setView('chats');
  $('#navSave').onclick = $('#another').onclick = $('#noneGo').onclick = () => setView('save');
  $('#update').onclick = async () => {
    setView('save');
    if (st.live && st.live.chat === picked) return;
    if (st.live && st.live.running) { problem = `Still saving ${st.live.title}. Stop that first.`; drawMess(); return; }
    problem = ''; for (let i = 0; i < 40; i++) { try { if (!(await api('open', { key: picked })).wait) return; } catch (e) { problem = e.message; drawMess(); return; } await new Promise((r) => setTimeout(r, 500)); }
  };

  $('#upd').onclick = async () => {
    const b = $('#upd'), note = (t) => { $('#updNote').textContent = t; $('#updNote').hidden = false; clearTimeout(note.t); note.t = setTimeout(() => ($('#updNote').hidden = true), 8000); }; b.disabled = true;
    if (!st.update) {
      note('Checking for updates…');
      try { note((await api('look', {})).found ? "There's a new version. Click Update to get it." : `You have the newest version (${st.version}).`); } catch (e) { note(e.message); }
      b.disabled = false; return;
    }
    try { await api('update', {}); $('#off h2').textContent = 'Updating…'; $('#off p').textContent = 'Keepbird closes and opens again by itself.'; } catch (e) { b.title = e.message; $('#updNote').textContent = e.message; $('#updNote').hidden = false; setTimeout(() => ($('#updNote').hidden = true), 8000); b.disabled = false; }
  };
  $('#folder').onclick = () => api('folder', { key: picked || '' }).catch(() => {});
  /* ---------- turning off, notes from the app ---------- */
  $('#quit').onclick = () => {
    setView('chats');
    const saving = st && st.live && st.live.running;
    $('#sureH').textContent = 'Turn off Keepbird?'; $('#sureP').textContent = saving ? `It's still saving ${st.live.title}. What's saved so far is kept, and you can continue later.` : 'To keep it running instead, just close the window.';
    $('#sureYes').textContent = 'Turn off'; $('#sure').showModal();
  };
  $('#sureNo').onclick = () => $('#sure').close();
  $('#sureYes').onclick = async () => { $('#sure').close(); try { await api('quit', {}); } catch { /* it's off */ } };
  let toastT;
  if (shell) shell.addEventListener('message', (e) => {
    const m = e.data; if (!m || typeof m !== 'object') return;
    if (m.saved) { $('#toast span').textContent = m.saved + ' is in your Downloads'; $('#toast').hidden = false; clearTimeout(toastT); toastT = setTimeout(() => ($('#toast').hidden = true), 12000); }
    if (m.failed) busy("The file couldn't be saved. Is the disk full?", true);
    if (m.place) place();

  });
  $('#reveal').onclick = () => { tell({ reveal: true }); $('#toast').hidden = true; };

  /* ---------- keeping up to date ---------- */
  let shown = null, misses = 0, polling = false;
  async function poll() {
    if (polling) return; polling = true;
    try {
      const was = st; st = await api('state'); misses = 0; $('#off').hidden = true;
      if (!was) { shown = st.show && st.show.n; }
      else if (st.show && st.show.n !== shown) { shown = st.show.n; setView('chats'); open(st.show.key); }
      if (!picked && st.chats.length) { const want = decodeURIComponent(location.hash.slice(1)) || localStorage.lastChat; open((st.chats.find((c) => c.key === want) || st.chats[0]).key); }

      $('#problems').replaceChildren(...(st.problems || []).map((x) => { const d = document.createElement('div'), b = document.createElement('b'); b.textContent = `Can't open ${x.name}`; d.append(b, x.error); return d; }));
      const u = st.update; $('#upd').classList.toggle('new', !!u); $('#upd span').hidden = !u; $('#upd').setAttribute('aria-label', u ? 'Update' : 'Check for updates'); if (!$('#upd').disabled) $('#upd').title = !u ? `Check for updates (you have version ${st.version})` : `Version ${u.version} is ready${u.notes ? ': ' + u.notes : ''}. Click to restart Keepbird with it.`; $('#quit').title = `Turn off (version ${st.version})`;
      $('#navSave').hidden = $('#another').hidden = !st.app;
      drawList(); drawBar(); drawMess();
      const c = st.chats.find((x) => x.key === picked);
      if (picked && !c && !exporting) { picked = null; job = null; things(false); panel(false); $('#paper').replaceChildren(); delete localStorage.lastChat; } // its file was moved out of the folder
      if (c && view === 'chats' && !document.hidden && (!job || (c.updatedAt !== job.stamp && Date.now() - loadedAt > (isSaving(c.key) ? 5000 : 2000)))) load();
    } catch { if (++misses > 2) $('#off').hidden = false; }
    polling = false;
  }
  fill(); setView('chats'); poll(); setInterval(poll, 1000);
  addEventListener('hashchange', () => { const k = decodeURIComponent(location.hash.slice(1)); if (st && st.chats.some((c) => c.key === k)) open(k); });
})();
