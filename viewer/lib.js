/* Shared helpers: used by the content script, the export page, and node tests. */
var MXP = (function () {
  const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
  const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const pad = (n) => String(n).padStart(2, '0');

  function hash(str) {
    let h = 5381;
    for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) | 0;
    return (h >>> 0).toString(36);
  }

  /* ---------- date separators ("Nov 18, 2026, 3:47 PM", "TUE 3:47 PM", "Yesterday") ---------- */
  function parseTime(s) {
    const m = /(\d{1,2}):(\d{2})(?::\d{2})?\s*([ap]\.?m\.?)?/i.exec(s);
    if (!m) return null;
    let h = +m[1];
    const min = +m[2];
    const ap = m[3] && m[3][0].toLowerCase();
    if (ap === 'p' && h < 12) h += 12;
    if (ap === 'a' && h === 12) h = 0;
    return { h, min, rest: s.replace(m[0], ' ') };
  }

  function parseSeparator(text, now) {
    now = now || new Date();
    const s = String(text).replace(/[  ]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!s || s.length > 60) return null;
    const t = parseTime(s);
    const rest = (t ? t.rest : s).replace(/\bat\b/gi, ' ').replace(/[,·•]/g, ' ').replace(/\s+/g, ' ').trim();
    const base = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const T = (d) => { if (t) d.setHours(t.h, t.min, 0, 0); return d.getTime(); };
    const low = rest.toLowerCase();
    if (!rest) return t ? T(new Date(base)) : null;
    if (low === 'today') return T(new Date(base));
    if (low === 'yesterday') { const d = new Date(base); d.setDate(d.getDate() - 1); return T(d); }
    const wd = DAYS.indexOf(low.slice(0, 3));
    if (wd >= 0 && /^[a-z]+$/.test(low) && low.length <= 9) {
      const d = new Date(base);
      d.setDate(d.getDate() - ((d.getDay() - wd + 7) % 7));
      return T(d);
    }
    const mm = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?/i.exec(rest);
    if (mm) {
      const mo = MONTHS.indexOf(mm[1].toLowerCase());
      const other = rest.replace(mm[0], ' ');
      const y = /\b(19|20)\d{2}\b/.exec(other);
      const dd = /\b(\d{1,2})\b/.exec(other.replace(y ? y[0] : '', ' '));
      if (!dd) return null;
      const year = y ? +y[0] : now.getFullYear();
      const d = new Date(year, mo, +dd[1]);
      if (!y && d > now) d.setFullYear(year - 1);
      return T(d);
    }
    const nm = /^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2,4})$/.exec(rest);
    if (nm) {
      let y = +nm[3];
      if (y < 100) y += 2000;
      return T(new Date(y, +nm[1] - 1, +nm[2]));
    }
    return null;
  }

  /* ---------- incremental merge of harvested windows ---------- */
  // S = messages collected so far (chronological), V = rows currently in the DOM (chronological)
  function mergeMessages(S, V) {
    if (!S.length) return V.slice();
    if (!V.length) return S;
    const idx = new Map();
    S.forEach((m, i) => { if (!idx.has(m.key)) idx.set(m.key, []); idx.get(m.key).push(i); });
    const cands = new Set();
    V.forEach((v, j) => (idx.get(v.key) || []).forEach((i) => cands.add(i - j)));
    let best = null;
    for (const k of cands) {
      let sc = 0, bad = 0;
      for (let j = 0; j < V.length; j++) {
        const i = k + j;
        if (i < 0 || i >= S.length) continue;
        S[i].key === V[j].key ? sc++ : bad++;
      }
      const val = sc - bad * 2;
      if (!best || val > best.val) best = { k, val };
    }
    if (!best || best.val < 1) {
      // no overlap found: decide by timestamps whether V is older or newer
      const vl = V[V.length - 1].ts0, s0 = S[0].ts0;
      return vl != null && s0 != null && vl <= s0 ? V.concat(S) : S.concat(V);
    }
    const k = best.k;
    const out = S.slice();
    for (let j = 0; j < V.length; j++) {
      const i = k + j;
      if (i >= 0 && i < S.length && S[i].key === V[j].key) {
        out[i].el = V[j].el;
        if (out[i].ts0 == null && V[j].ts0 != null) out[i].ts0 = V[j].ts0;
      }
    }
    if (k < 0) out.unshift(...V.slice(0, -k));
    if (k + V.length > S.length) out.push(...V.slice(S.length - k));
    return out;
  }

  function fillTimestamps(list) {
    let last = null;
    for (const m of list) { if (m.ts0 != null) last = m.ts0; m.ts = last; m.exact = m.ts0 != null; }
    let next = null;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i].ts0 != null) next = list[i].ts0;
      if (list[i].ts == null) list[i].ts = next;
    }
  }

  /* ---------- formatting ---------- */
  function fmtDate(ts, f) {
    const d = new Date(ts);
    const mon = d.toLocaleString('en-US', { month: 'short' });
    const y = d.getFullYear();
    switch (f) {
      case 'dmy': return `${d.getDate()} ${mon} ${y}`;
      case 'iso': return `${y}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
      case 'us': return `${pad(d.getMonth() + 1)}/${pad(d.getDate())}/${y}`;
      case 'long': return d.toLocaleDateString('en-US', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
      default: return `${mon} ${d.getDate()}, ${y}`;
    }
  }
  function fmtTime(ts, f) {
    const d = new Date(ts);
    if (f === '24') return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return `${d.getHours() % 12 || 12}:${pad(d.getMinutes())} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
  }
  const dayKey = (ts) => { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };

  /* ---------- highlight / redact ---------- */
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const splitTerms = (str) => String(str || '').split(/[,\n]/).map((s) => s.trim()).filter(Boolean);
  function termsRe(list) {
    const a = list.map((s) => s.trim()).filter(Boolean).sort((x, y) => y.length - x.length).map(esc);
    return a.length ? new RegExp(a.join('|'), 'gi') : null;
  }
  // -> [{t, k}] k: 0 plain, 1 highlight, 2 redact
  function tokenize(text, reHl, reRd) {
    const marks = new Uint8Array(text.length);
    const apply = (re, v) => {
      if (!re) return;
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text))) {
        if (!m[0]) { re.lastIndex++; continue; }
        for (let i = m.index; i < m.index + m[0].length; i++) marks[i] = Math.max(marks[i], v);
      }
    };
    apply(reHl, 1); apply(reRd, 2);
    const segs = [];
    for (let i = 0; i < text.length;) {
      let j = i;
      while (j < text.length && marks[j] === marks[i]) j++;
      segs.push({ t: text.slice(i, j), k: marks[i] });
      i = j;
    }
    return segs;
  }
  const redactText = (t, mode) => (mode === 'text' ? '[redacted]' : '█'.repeat(Math.max(3, t.length)));
  function plainRedacted(text, reRd, mode) {
    if (!reRd || !text) return text || '';
    return tokenize(text, null, reRd).map((s) => (s.k === 2 ? redactText(s.t, mode) : s.t)).join('');
  }

  /* ---------- csv / zip ---------- */
  const csvCell = (v) => { v = v == null ? '' : String(v); return /[",\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const csvRow = (a) => a.map(csvCell).join(',');

  const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

  // A .zip made file by file (stored: pictures and PDFs are packed already). Each file
  // becomes a Blob right away, which the browser can keep on disk instead of in memory.
  function zipStream() {
    const enc = new TextEncoder(), parts = [], central = [], d = new Date();
    let offset = 0, count = 0, csize = 0;
    const dt = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
    const dd = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
    return {
      add(path, data) {
        const name = enc.encode(path), crc = crc32(data);
        if (offset + data.length + csize > 4.2e9 || count >= 65000) throw new Error('it is too big for one .zip. Tick fewer parts, or pick one format.');
        const lh = new DataView(new ArrayBuffer(30));
        lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true);
        lh.setUint16(10, dt, true); lh.setUint16(12, dd, true); lh.setUint32(14, crc, true);
        lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true);
        parts.push(new Blob([lh.buffer, name, data]));
        const ch = new DataView(new ArrayBuffer(46));
        ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
        ch.setUint16(12, dt, true); ch.setUint16(14, dd, true); ch.setUint32(16, crc, true);
        ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
        ch.setUint32(42, offset, true);
        central.push(ch.buffer, name); csize += 46 + name.length; count++;
        offset += 30 + name.length + data.length;
      },
      end() {
        const end = new DataView(new ArrayBuffer(22));
        end.setUint32(0, 0x06054b50, true); end.setUint16(8, count, true); end.setUint16(10, count, true);
        end.setUint32(12, csize, true); end.setUint32(16, offset, true);
        return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
      },
    };
  }
  // files: [{name, data: Uint8Array}] -> Blob
  function makeZip(files) { const z = zipStream(); for (const f of files) z.add(f.name, f.data); return z.end(); }
  makeZip.stream = zipStream;

  return { hash, parseSeparator, mergeMessages, fillTimestamps, fmtDate, fmtTime, dayKey, splitTerms, termsRe, tokenize, redactText, plainRedacted, csvRow, makeZip, crc32 };
})();
if (typeof module !== 'undefined') module.exports = MXP;
