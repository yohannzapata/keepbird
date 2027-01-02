#!/usr/bin/env node
/*
 * Keepbird — saves your Messenger conversations to this computer.
 *
 *  - Started by the Keepbird app (--app), which shows Messenger in its own
 *    window. Without --app it opens its own Chrome window instead.
 *  - Reads the chat you open there and saves every message to ./data the
 *    moment it is seen. Keeps working while the window is in the background
 *    or minimized.
 *  - Each message has a stable ID, so running again never duplicates; it adds
 *    what's missing and stops once it's caught up.
 *  - A local viewer (http://127.0.0.1:8790) shows each saved chat and exports
 *    PDF / PNG / HTML / CSV / TXT / JSON.
 *
 * No dependencies (Node 22+). Nothing is sent anywhere except: Chrome talking
 * to Messenger as usual, and downloading the chat's own images from Facebook's
 * image servers so they're kept on disk.
 */
"use strict";
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const http = require("http");
const crypto = require("crypto");
const zlib = require("zlib");
const { spawn } = require("child_process");
const bundle = require("./bundle.js");
const VERSION = "2.8"; // changed by publish

/* ---------------- settings ---------------- */
const ROOT = __dirname;
const args = process.argv.slice(2);
const arg = (name, def) => { const i = args.indexOf("--" + name); return i >= 0 ? args[i + 1] : def; };
const CDP_PORT = +arg("cdp-port", 9333);
const UI_PORT = +arg("port", 8790);
const START_URL = arg("url", "https://www.messenger.com/");
const ALLOW_HOSTS = (arg("allow-host", "") || "").split(",").filter(Boolean); // for testing only
const DATA = path.resolve(arg("data", path.join(ROOT, "data")));
const PROFILE = path.resolve(arg("profile", path.join(ROOT, "chrome-profile")));
const APP = args.includes("--app");
const PACE_MS = +arg("pace", 1000);
const TOP_WAIT_MS = +arg("top-wait", 30000);
const BOTTOM_WAIT_MS = +arg("bottom-wait", 15000);
const CHATS = path.join(DATA, "chats");
const MEDIA = path.join(DATA, "media");

const LOG_FILE = path.join(DATA, "chat-saver.log");
// Shown in the console (if there is one) and kept in data/chat-saver.log
function log(...a) {
  const line = `${new Date().toLocaleString()} · ${a.join(" ")}`;
  console.log(line);
  try { fs.mkdirSync(DATA, { recursive: true }); fs.appendFileSync(LOG_FILE, line + "\n"); } catch { /* ignore */ }
}
const fmtWhen = (ms) => new Date(ms).toLocaleString(undefined, { weekday: "short", year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });

function findChrome() {
  const given = arg("chrome");
  if (given) return given;
  const env = process.env;
  const candidates = [
    path.join(env["ProgramFiles"] || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
    path.join(env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Microsoft\\Edge\\Application\\msedge.exe"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome", "/usr/bin/chromium",
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

// Who a reply is for, and how many of its first pictures belong to the message it answers.
const replyBits = (m) => ({ ...(typeof m.to === "string" && m.to ? { to: m.to.slice(0, 100) } : {}), ...(m.qi === 1 || (m.qi === 0 && m.images && m.images.length) ? { qi: m.qi } : {}), ...(m.qv ? { qv: true } : {}) }); // qv: it answers a video. // 0 = surely its own picture

// Was it edited, and what did it say before?
const moreBits = (m) => ({ ...(m.edited ? { edited: true } : {}), ...(Array.isArray(m.was) && m.was.length ? { was: m.was.filter((x) => typeof x === "string").slice(-20) } : {}) });

/* ---------------- storage ---------------- */
const safeName = (s) => String(s).replace(/[^\w.-]+/g, "_").slice(0, 80);

/* ---------------- message IDs (same as reader.js) ---------------- */
const ARCHIVE_VERSION = 2;
const NOISE_SYSTEM = /\b(is|are) typing\b|^typing\b|^loading\b/i;
const pad2 = (n) => String(n).padStart(2, "0");
const minuteKey = (ms) => { if (ms == null) return "start"; const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`; };
const contentKey = (m) => [m.system ? "system" : "message", m.system ? "" : m.mine ? "me" : "them", m.text || "", m.quote || "",
  m.images && m.images.length ? "img" + m.images.length : "", m.video ? "vid" : ""].join("|");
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

// Read a saved chat file. If it's damaged (e.g. the PC lost power while
// saving, which can leave runs of empty bytes in it), recover the good part.
// Returns { chat, fixed } or null if nothing usable is in it.
function readArchiveFile(file) {
  let s;
  try { s = fs.readFileSync(file, "utf8"); } catch { return null; }
  const ok = (j) => j && typeof j === "object" && Array.isArray(j.messages);
  try { const j = JSON.parse(s); if (ok(j)) return { chat: j, fixed: false }; } catch { /* damaged */ }
  let best = null;
  for (const part of s.split(/\u0000+/)) {
    const t = part.trim();
    if (!t.startsWith("{")) continue;
    try { const j = JSON.parse(t); if (ok(j) && (!best || j.messages.length > best.messages.length)) best = j; } catch { /* not this part */ }
  }
  return best ? { chat: best, fixed: true } : null;
}

// Where the messages of one moment are in the list (it's in time order).
function slotOf(arr, ts) {
  const find = (ok) => { let a = 0, b = arr.length; while (a < b) { const c = (a + b) >> 1; if (ok(arr[c].ts ?? -Infinity)) b = c; else a = c + 1; } return a; };
  return [find((x) => x >= ts), find((x) => x > ts)];
}
// How much two texts have in common, 0 to 1.
function alike(a, b) {
  const pairs = (s) => { const o = new Map(); s = s.toLowerCase(); for (let i = 0; i < s.length - 1; i++) { const k = s.slice(i, i + 2); o.set(k, (o.get(k) || 0) + 1); } return o; };
  const x = pairs(a), y = pairs(b); let n = 0; for (const [k, v] of x) n += Math.min(v, y.get(k) || 0);
  return (2 * n) / Math.max(1, a.length + b.length - 2);
}
const pictures = (r) => (Array.isArray(r.images) ? r.images.filter((u) => typeof u === "string").slice(0, 20) : []);
// Version 2.8 and older took the video a message answers for its own.
function ownVideo(m) {
  if (!m.video || m.system) return;
  const k = kindOf(m.text), pic = m.images.some((u) => !/\.jpg$/i.test(u));
  if (k === "Video" || !(k ? k !== "Voice message" && (m.to || m.images.length) : m.text ? m.to || !m.clip : m.to && pic)) return;
  m.video = false; m.qv = true;
  if (m.clip) { delete m.clip; if (!k && m.images.length === 1) m.qi = 1; } // the picture was taken from that video
}
// How well a saved message fits one on the page. 0: it's another message.
function fits(m, r, alias) {
  if (!!m.system !== !!r.system) return 0;
  if (m.system) return m.text === (r.text || "") ? (m.id === r.id ? 100 : 50) : 0;
  const a = m.text || "", b = r.text || "", ka = kindOf(a), kb = kindOf(b), n = (r.images || []).length;
  const same = a === b || (ka && ka === kb && (!detailOf(a) || !detailOf(b) || detailOf(a) === detailOf(b)));
  const bare = !same && ((!a && m.images.length && kb && kb !== "File") || (!b && n && ka && ka !== "File")); // saved before its description was there
  if (!same && !bare) return 0;
  if (m.quote && r.quote && m.quote !== r.quote) return 0;
  let s = bare ? 30 : 50;
  if (m.mine !== !!r.mine) { // only a message without a description can be filed under the wrong person
    if (!(bare || !a) && !(r.mine && !m.mine)) return 0;
    s = 5 + (bare || (!a && m.images.length) ? 20 : 0);
  }
  if (m.id === r.id || (alias && alias.get(r.id) === m)) s += 40;
  s += (m.images.length > 0) === (n > 0) ? 8 : 0; if (m.images.length && n && m.images.length !== n) s -= 3;
  if (!!m.quote === !!r.quote) s += 3; if (!!m.video === !!r.video) s += 2;
  return s;
}
// The same for two pictures with the same content.
function picKey(key, u) {
  const n = String(u).split("/").pop(), had = store.files.get(key), e = had && had.photos.get(n) && had.z.list.get(had.photos.get(n));
  if (e) return e.crc + "-" + e.size;
  if (!/^media\//.test(u)) return null;
  try { const b = fs.readFileSync(path.join(DATA, u)); return zlib.crc32(b) + "-" + b.length; } catch { return null; }
}

class Archive {
  constructor() { this.chats = new Map(); this.timers = new Map(); }

  has(key) { return typeof key === "string" && (this.chats.get(key)?.messages.length > 0 || store.has(key) || fs.existsSync(this.file(key))); }
  file(key) { return path.join(CHATS, safeName(key) + ".json"); }

  get(key) {
    if (this.chats.has(key)) return this.chats.get(key);
    let chat = { key, title: key, url: "", complete: false, syncedTs: null, updatedAt: 0, messages: [], v: ARCHIVE_VERSION };
    let recovered = false;
    const file = this.file(key);
    if (fs.existsSync(file)) {
      const loaded = readArchiveFile(file) || readArchiveFile(file + ".bak");
      if (loaded) {
        chat = loaded.chat;
        if (loaded.fixed) recovered = true;
        if (loaded.fixed) log(`[${chat.title}] The saved file was damaged (probably the PC shut down or slept while saving). Recovered ${chat.messages.length} messages.`);
      } else {
        // Can't read it at all: set it aside instead of ever saving over it.
        const aside = file.replace(/\.json$/, `.unreadable-${Date.now()}.json`);
        try { fs.renameSync(file, aside); } catch { /* ignore */ }
        log(`The saved file for ${key} couldn't be read. It was kept as ${path.basename(aside)}; starting this chat fresh.`);
      }
    }
    const repaired = chat.v !== ARCHIVE_VERSION && chat.messages.length > 0;
    if (repaired) this.repair(key, chat);
    chat.v = ARCHIVE_VERSION;
    chat.messages.forEach(ownVideo);
    chat.index = new Set(chat.messages.map((m) => m.id));
    this.chats.set(key, chat);
    if (repaired || recovered) this.touch(key); // write a clean copy
    return chat;
  }

  // One-time repair of archives saved by the first version: drop typing
  // notices, put everything in time order, give messages the new IDs (which
  // don't depend on how Messenger spells the sender's name) and remove the
  // copies that name spelling created. The chat is marked unfinished, since
  // the first version could stop early and think it reached the start.
  repair(key, chat) {
    const before = chat.messages.length;
    try { fs.copyFileSync(this.file(key), this.file(key).replace(/\.json$/, `.before-repair-${Date.now()}.json`)); } catch { /* nothing to back up */ }
    let arr = chat.messages.filter((m) => !(m.system && (m.ts == null || NOISE_SYSTEM.test(m.text || ""))));
    arr = arr.map((m, i) => [m, i]).sort((a, b) => (a[0].ts - b[0].ts) || (a[1] - b[1])).map((x) => x[0]);
    const out = [];
    let group = null, perContent = new Map();
    for (const m of arr) {
      const g = minuteKey(m.ts);
      if (g !== group) { group = g; perContent = new Map(); }
      const c = contentKey(m);
      // same content in the same minute: copies made by different name
      // spellings are dropped, real repeats (same spelling) are kept
      const bySender = perContent.get(c) || new Map();
      perContent.set(c, bySender);
      const mineCount = (bySender.get(m.sender) || 0) + 1;
      bySender.set(m.sender, mineCount);
      const most = Math.max(0, ...[...bySender.entries()].filter(([s]) => s !== m.sender).map(([, n]) => n));
      if (mineCount <= most) continue;
      m.id = hash(g + "|" + c) + "-" + (mineCount - 1);
      out.push(m);
    }
    chat.messages = out;
    this.normalizeSenders(chat);
    chat.complete = false;
    chat.updatedAt = Date.now();
    log(`[${chat.title}] repaired the saved file: ${before} → ${out.length} messages, now in time order.`);
  }

  // Messenger sometimes writes the same person as "Nora Bell" and
  // sometimes "Nora Bell Whitfield": use the longest spelling.
  normalizeSenders(chat, only) {
    const names = new Set();
    for (const m of chat.messages) if (!m.mine && !m.system && m.sender) names.add(m.sender);
    const best = (n) => { let b = n; for (const o of names) if (o.length > b.length && o.startsWith(b + " ")) b = o; return b; };
    for (const m of only || chat.messages) if (!m.mine && !m.system && m.sender) m.sender = best(m.sender);
  }

  list() {
    let files = [];
    try { files = fs.readdirSync(CHATS).filter((f) => /^[^.]+\.json$/.test(f)); } catch { /* none yet */ }
    return [...new Set([...files.map((f) => f.slice(0, -5)), ...store.files.keys()])].map((key) => {
      const c = this.get(key);
      return { key, title: c.title, count: c.messages.length, complete: c.complete, updatedAt: c.updatedAt };
    }).sort((a, b) => b.updatedAt - a.updatedAt);
  }

  add(key, info, minutes) {
    const chat = this.get(key), r = { added: 0, gaps: 0, fixed: 0, filled: [] };
    if (info.title) chat.title = info.title;
    if (info.url) chat.url = info.url;
    // everything added during the current run counts as "new" (not as a
    // neighbour that makes a gap); outside a run, just this batch
    const batch = chat.runAdded || new Set(), thisCall = new Set(); let moved = false;
    for (const m of minutes) if (m && Array.isArray(m.rows) && m.rows.length) moved = this.minute(key, chat, m.ts ?? null, m.rows.filter((x) => x && typeof x.id === "string"), !!m.whole, r, batch, thisCall, m.next) || moved;
    // Gaps filled = new messages that landed between messages saved earlier
    // (not new ones at the end, nor older history added at the start).
    const arr = chat.messages;
    if (r.added) {
      let first = 0, last = arr.length - 1;
      while (first < arr.length && batch.has(arr[first])) first++;
      while (last >= 0 && batch.has(arr[last])) last--;
      for (let i = first + 1; i < last; i++) if (thisCall.has(arr[i])) r.gaps++;
    }
    if (r.added || r.fixed || moved) this.touch(key);
    return r;
  }

  // One minute of the chat as it is on the page now, next to what's saved of it.
  // Each message on the page gets the saved one that fits it best. What was saved
  // half-loaded is filled in. When the whole minute was on the page, leftovers
  // that are clearly another copy of a message go away. Anything else stays:
  // it may have been unsent, and then this is the only place it still exists.
  minute(key, chat, ts, rows, whole, out, batch, thisCall, next) {
    const arr = chat.messages, at = ts == null ? [0, 0] : slotOf(arr, ts);
    if (ts == null) while (at[1] < arr.length && arr[at[1]].ts == null) at[1]++;
    const have = arr.slice(at[0], at[1]), free = new Set(have), home = new Map(), born = new Map(have.map((m) => [m, m.id.replace(/-\d+$/, "")]));
    const alias = chat.alias || (chat.alias = new Map());
    const pairs = []; rows.forEach((r, i) => { for (const m of have) { const n = fits(m, r, alias); if (n > 0) pairs.push([n, i, m]); } });
    pairs.sort((a, b) => b[0] - a[0] || a[1] - b[1] || have.indexOf(a[2]) - have.indexOf(b[2]));
    for (const [n, i, m] of pairs) if (n >= 20 && !home.has(i) && free.has(m)) { home.set(i, m); free.delete(m); }

    // An edited message: what's left over from the same person is how it was before.
    if (whole) rows.forEach((r, i) => {
      if (!r.edited || !r.text || (home.has(i) && home.get(i).was)) return;
      const was = [...free].filter((m) => !m.system && m.mine === !!r.mine && m.text && m.text !== r.text && !labelOf(m.text) && !m.images.length);
      if (was.length > 1) was.sort((a, b) => alike(b.text, r.text) - alike(a.text, r.text)); // the other may have been unsent
      if (!was.length || (was.length > 1 && alike(was[0].text, r.text) < 0.3)) return;
      if (home.has(i)) { const now = home.get(i), old = was[0]; if (now.text !== r.text) return; this.keepBefore(key, chat); now.was = [...(old.was || []), old.text].slice(-20); now.edited = true; arr.splice(arr.indexOf(old, at[0]), 1); at[1]--; free.delete(old); alias.set(old.id, now); out.fixed++; return; } // both were saved
      const m = was[0]; m.was = [...(m.was || []), m.text].slice(-20); m.text = r.text; m.edited = true; home.set(i, m); free.delete(m); out.fixed++;
    });

    const final = []; let changed = false;
    rows.forEach((r, i) => {
      let m = home.get(i);
      if (!m) {
        m = { id: r.id, ts: r.ts ?? null, exact: !!r.exact, sender: r.sender || "", mine: !!r.mine, text: r.text || "", quote: r.quote || "", images: pictures(r), video: !!r.video, system: !!r.system, ...replyBits(r), ...(r.edited ? { edited: true } : {}) };
        if (m.system && NOISE_SYSTEM.test(m.text)) return;
        if (chat.index.has(m.id)) { // the name is taken: by the same message at another time, or by one that was just matched to another row
          if (arr.some((x) => x.id === m.id && x.ts !== m.ts)) return;
          const p = m.id.replace(/-\d+$/, ""); let n = 0; while (chat.index.has(`${p}-${n}`)) n++; m.id = `${p}-${n}`; chat.index.add(m.id);
        }
        this.normalizeSenders(chat, [m]);
        let pos = -1; const prev = final[final.length - 1];
        if (prev) { pos = arr.indexOf(prev, at[0]) + 1; } else pos = at[0];
        arr.splice(pos, 0, m); at[1]++;
        batch.add(m); thisCall.add(m); out.added++; home.set(i, m); born.set(m, m.id.replace(/-\d+$/, ""));
        if (m.images.length) media.enqueue(key, m);
      } else if (this.improve(key, chat, m, r)) out.fixed++;
      if (r.thumb && m.images.length) out.filled.push(r.id);
      alias.set(r.id, m); chat.index.add(r.id); final.push(m);
    });

    if (whole && free.size) {
      const gone = new Set();
      for (const s of free) {
        for (const [i, r] of rows.entries()) {
          const m = home.get(i); if (!m || gone.has(s) || !(fits(s, r, alias) > 0)) continue;
          if (born.get(s) === born.get(m)) continue; // both were on the page at the same time once: really sent twice
          const own = s.images.slice(s.qv && s.qi ? 1 : 0).map((u) => picKey(key, u)), kept = m.images.map((u) => picKey(key, u));
          if (own.length && !kept.length) m.images = s.images;
          else if (own.length && !m.video && !own.every((u) => u && kept.includes(u))) continue; // a picture that isn't anywhere else
          if (s.clip && !m.clip) m.clip = s.clip;
          m.video ||= s.video; if (!m.quote && s.quote) m.quote = s.quote; if (!m.to && s.to) Object.assign(m, replyBits(s));
          if (s.was && !m.was) m.was = s.was;
          gone.add(s); alias.set(s.id, m);
        }
      }
      // Saved before its time was there, so it went under the minute before its own.
      for (const s of free) if (next && !s.exact && !s.system && s.text === next && !gone.has(s) && !rows.some((r) => r.text === next)) gone.add(s);
      if (gone.size) {
        this.keepBefore(key, chat);
        for (const s of gone) arr.splice(arr.indexOf(s, at[0]), 1);
        out.fixed += gone.size;
      }
    }
    // the order on the page
    const idx = final.map((m) => arr.indexOf(m, at[0])), slots = [...idx].sort((a, b) => a - b);
    slots.forEach((p, k) => { if (arr[p] !== final[k]) { arr[p] = final[k]; changed = true; } });
    return changed;
  }

  // Fills in what a saved message is missing. True when something was wrong or missing.
  improve(key, chat, m, r) {
    let did = false; const set = (k, v) => { if (m[k] !== v) { m[k] = v; did = true; } };
    if (m.system) return false;
    if (r.labelled && m.id !== r.id && pictures(r).length && !chat.index.has(r.id)) { chat.alias.set(m.id, m); m.id = r.id; } // known by its complete form from now on
    if (r.labelled && m.mine !== !!r.mine) { m.mine = !!r.mine; m.sender = r.sender || m.sender; this.normalizeSenders(chat, [m]); did = true; }
    if (r.text && (!m.text || (m.text !== r.text && labelOf(m.text) && detailOf(r.text)))) set("text", r.text);
    if (r.quote && !m.quote) set("quote", r.quote);
    if (r.video && !m.video) set("video", true);
    if (r.edited && !m.edited) set("edited", true);
    const pics = pictures(r);
    if (r.qv && !m.qv) set("qv", true);
    if (r.qv && r.qi && !m.qi && m.images.length && m.images.length === pics.length - 1) { m.images = [pics[0], ...m.images]; m.qi = 1; media.enqueue(key, m); did = true; } // only the video it answers was missing
    else if (pics.length > m.images.length && !(r.thumb && m.images.length)) { m.images = pics; if (r.qi) m.qi = r.qi; media.enqueue(key, m); did = true; }
    if (r.to && !m.to) { Object.assign(m, replyBits({ ...r, images: m.images })); did = true; }
    return did;
  }

  // Videos that aren't saved or have no picture, and answers that miss the picture of what they answer.
  incomplete(chat) {
    const need = (x) => !x.system && ((x.to && !x.quote && !x.qi) || (x.qv && !x.qi) || ((x.video || kindOf(x.text) === "Video") && (!x.images.length || !x.clip)));
    return [...chat.messages.filter(need).map((x) => x.id), ...[...(chat.alias || [])].filter(([, x]) => need(x)).map(([id]) => id)];
  }

  // Before the first copies are taken out, the chat as it was is kept inside its own file.
  keepBefore(key, chat) {
    const mark = ".before-cleaning", had = store.files.get(key);
    if (chat.keptBefore || (had && [...had.z.list.keys()].some((n) => n.includes(mark)))) return;
    chat.keptBefore = true;
    const { index, runAdded, alias, keptBefore, ...data } = chat;
    try { fs.mkdirSync(CHATS, { recursive: true }); fs.writeFileSync(path.join(CHATS, `${safeName(key)}${mark}-${Date.now()}.json`), JSON.stringify(data)); } catch (e) { chat.keptBefore = false; throw e; }
  }

  // Only after the chat is safely in a file of its own.
  async remove(key) {
    clearTimeout(this.timers.get(key)); this.timers.delete(key);
    await (this.writing?.get(key) || Promise.resolve());
    this.chats.delete(key);
    const f = this.file(key); for (const x of [f, f + ".bak", f + ".tmp"]) await fsp.rm(x, { force: true });
  }

  mark(key, fields) { Object.assign(this.get(key), fields); this.touch(key); }

  touch(key) {
    const chat = this.get(key);
    chat.updatedAt = Date.now();
    clearTimeout(this.timers.get(key));
    this.timers.set(key, setTimeout(() => this.write(key), 500));
  }

  // One save at a time per chat, and each one is crash-proof:
  //  1. write the new copy to <key>.json.tmp and force it onto the disk
  //  2. keep the previous good copy as <key>.json.bak
  //  3. swap the new copy in
  // A power cut or sleep at any point leaves at least one good copy.
  write(key) {
    const prev = this.writing?.get(key) || Promise.resolve();
    const next = prev.then(() => this.writeNow(key)).catch((e) => log(`Couldn't save ${key}: ${e.message}`));
    (this.writing ||= new Map()).set(key, next);
    next.then(() => { if (this.writing.get(key) === next) this.writing.delete(key); });
    return next;
  }

  async writeNow(key) {
    const chat = this.get(key);
    const { index, runAdded, alias, keptBefore, ...data } = chat;
    await fsp.mkdir(CHATS, { recursive: true });
    const file = this.file(key), tmp = file + ".tmp", bak = file + ".bak";
    const fh = await fsp.open(tmp, "w");
    try { await fh.writeFile(JSON.stringify(data)); await fh.sync(); } finally { await fh.close(); }
    if (fs.existsSync(file) && readArchiveFile(file)?.fixed === false) await fsp.copyFile(file, bak).catch(() => {});
    await fsp.rename(tmp, file);
  }

  async flush() { for (const key of this.timers.keys()) { clearTimeout(this.timers.get(key)); await this.write(key); } }
}

/* ---------------- images: keep a copy on disk ---------------- */
// Facebook image links expire after a while, so images are downloaded once
// and the archive points at the local copy.
const media = {
  queue: [], busy: false, busyClips: 0,
  enqueue(key, rec) { this.queue.push({ key, rec }); this.pump(); },
  async pump() {
    if (this.busy) return;
    this.busy = true;
    while (this.queue.length) {
      const { key, rec } = this.queue.shift();
      for (let i = 0; i < rec.images.length; i++) {
        const local = await this.fetchOne(key, rec.id, i, rec.images[i], rec.qv && rec.qi);
        if (local) rec.images[i] = local;
      }
      archive.touch(key);
    }
    this.busy = false;
  },
  async fetchOne(key, id, i, url, asked) {
    try {
      if (/^media\//.test(url)) return null;
      let buf, type;
      if (/^data:/.test(url)) {
        const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(url);
        if (!m) return null;
        type = m[1] || "application/octet-stream";
        buf = m[2] ? Buffer.from(m[3], "base64") : Buffer.from(decodeURIComponent(m[3]));
      } else {
        const host = new URL(url).hostname;
        if (!/(^|\.)fbcdn\.net$|(^|\.)fbsbx\.com$/.test(host)) return null; // only Facebook's image servers
        const res = await fetch(url);
        if (!res.ok) return null;
        type = res.headers.get("content-type") || "image/jpeg";
        buf = Buffer.from(await res.arrayBuffer());
      }
      const ext = { "image/png": "png", "image/gif": "gif", "image/webp": "webp", "image/svg+xml": "svg" }[type.split(";")[0]] || "jpg";
      const dir = path.join(MEDIA, safeName(key));
      await fsp.mkdir(dir, { recursive: true });
      const name = `${safeName(id)}-${asked && !i ? "q" : i}.${ext}`;
      await fsp.writeFile(path.join(dir, name), buf);
      return `media/${safeName(key)}/${name}`;
    } catch {
      return null;
    }
  },
};

/* ---------------- videos ---------------- */
// A video comes either as an address on Facebook's servers, or in pieces from the
// page (encrypted chats, where only the page can read it).
const CLIP_MAX = 200e6;
const clips = {
  open: new Map(), // chat|id → { file, fh, next }
  name: (id, type) => `${safeName(id)}-v.${/webm/.test(type) ? "webm" : "mp4"}`,
  find(key, id) { const c = archive.get(key); return c.alias?.get(id) || c.messages.find((m) => m.id === id); },
  done(key, id, name) {
    const m = this.find(key, id); if (!m) return false;
    m.clip = `media/${safeName(key)}/${name}`; m.video = true; archive.touch(key); return true;
  },
  async take(key, o) {
    const id = String(o.id || ""), m = id && this.find(key, id);
    if (!m || m.clip) return { ok: false };
    const dir = path.join(MEDIA, safeName(key)), k = key + "|" + id; await fsp.mkdir(dir, { recursive: true });
    media.busyClips++;
    try {
      if (o.src) {
        if (!/(^|\.)fbcdn\.net$|(^|\.)fbsbx\.com$/.test(new URL(o.src).hostname)) return { ok: false };
        const res = await fetch(o.src, { redirect: "error" }), type = res.headers.get("content-type") || "";
        if (!res.ok || +res.headers.get("content-length") > CLIP_MAX) return { ok: false };
        const b = Buffer.from(await res.arrayBuffer()), name = this.name(m.id, type); if (!isVideo(b) || b.length > CLIP_MAX) return { ok: false };
        await fsp.writeFile(path.join(dir, name + ".part"), b); await fsp.rename(path.join(dir, name + ".part"), path.join(dir, name));
        return { ok: this.done(key, id, name) };
      }
      const part = Buffer.from(String(o.data || ""), "base64"); let x = this.open.get(k);
      if (o.at === 0) { x = { name: this.name(m.id, String(o.mime || "")), size: 0 }; this.open.set(k, x); if (!isVideo(part)) { this.open.delete(k); return { ok: false }; } await fsp.writeFile(path.join(dir, x.name + ".part"), part); }
      else { if (!x || x.size !== o.at || x.size + part.length > CLIP_MAX) { this.open.delete(k); return { ok: false }; } await fsp.appendFile(path.join(dir, x.name + ".part"), part); }
      x.size += part.length;
      if (x.size >= o.total) { this.open.delete(k); await fsp.rename(path.join(dir, x.name + ".part"), path.join(dir, x.name)); return { ok: this.done(key, id, x.name) }; }
      return { ok: true };
    } catch (e) { this.open.delete(k); log(`A video couldn't be saved: ${e.message}`); return { ok: false }; } finally { media.busyClips--; }
  },
};
const isVideo = (b) => b.length > 64 && (b.toString("latin1", 4, 8) === "ftyp" || b.readUInt32BE(0) === 0x1a45dfa3);

const archive = new Archive();

/* ---------------- Chrome DevTools connection ---------------- */
class Cdp {
  constructor(url) {
    this.ws = new WebSocket(url);
    this.seq = 0;
    this.pending = new Map();
    this.listeners = [];
    this.ready = new Promise((res, rej) => { this.ws.onopen = res; this.ws.onerror = rej; });
    this.ws.onmessage = (e) => {
      const msg = JSON.parse(e.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { res, rej } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
      } else if (msg.method) this.listeners.forEach((f) => f(msg.method, msg.params || {}));
    };
    this.closed = new Promise((res) => { this.ws.onclose = res; });
  }
  send(method, params = {}) {
    const id = ++this.seq;
    this.ws.send(JSON.stringify({ id, method, params }));
    return new Promise((res, rej) => this.pending.set(id, { res, rej }));
  }
  on(f) { this.listeners.push(f); }
}

const READER = fs.readFileSync(path.join(ROOT, "reader.js"), "utf8");
const WORLD = "chatsaver";
const attached = new Set();
let live = null;      // what the Messenger page is doing, for the app's bar
let messenger = null; // connection to the Messenger page

function isChatUrl(u) {
  try {
    const url = new URL(u);
    if (ALLOW_HOSTS.includes(url.host)) return true;
    return url.protocol === "https:" && /(^|\.)messenger\.com$|(^|\.)facebook\.com$/.test(url.hostname);
  } catch { return false; }
}

async function attach(target) {
  attached.add(target.id);
  let focused = false;
  const cdp = new Cdp(target.webSocketDebuggerUrl);
  try { await cdp.ready; } catch { attached.delete(target.id); return; }
  const source = `const __OCA_CFG=${JSON.stringify({ allowHosts: ALLOW_HOSTS, paceMs: PACE_MS, topWaitMs: TOP_WAIT_MS, bottomWaitMs: BOTTOM_WAIT_MS, app: APP, debug: args.includes("--debug") })};\n${READER}`;

  // The page reader sends POST /__chatsaver__; we answer it here, inside
  // Chrome, so the request never goes to the network.
  cdp.on(async (method, p) => {
    if (method !== "Fetch.requestPaused") return;
    let reply = null;
    try {
      const req = p.request;
      let body = req.postData;
      if (body == null && Array.isArray(req.postDataEntries)) {
        body = Buffer.concat(req.postDataEntries.map((e) => Buffer.from(e.bytes || "", "base64"))).toString("utf8");
      }
      if (req.method === "POST" && body) reply = await handle(JSON.parse(body));
    } catch { /* bad message */ }
    cdp.send("Fetch.fulfillRequest", {
      requestId: p.requestId, responseCode: 200,
      responseHeaders: [{ name: "Content-Type", value: "application/json" }, { name: "Cache-Control", value: "no-store" }],
      body: Buffer.from(JSON.stringify(reply)).toString("base64"),
    }).catch(() => {});
  });

  function handle(m) {
    if (m && m.type === "state") {
      live = { chat: m.chat || null, title: String(m.title || ""), ready: !!m.ready, running: !!m.running, phase: m.phase || null, at: m.at ?? null, fresh: +m.fresh || 0, gaps: +m.gaps || 0,
        saved: +m.saved || 0, complete: !!m.complete, note: String(m.note || "").slice(0, 300), login: !!m.login, seen: Date.now() };
      // Messenger only believes it's being looked at while it's saving. Otherwise a
      // hidden window could mark people's messages as seen.
      if (focused !== live.running) { focused = live.running; cdp.send("Emulation.setFocusEmulationEnabled", { enabled: focused }).catch(() => {}); }
      return null;
    }
    if (m && m.type === "pics" && typeof m.chat === "string" && Array.isArray(m.pics)) { savePics(m.chat, m.pics.map(String)); return null; }
    if (!m || typeof m.chat !== "string" || !m.chat) return null;
    const chat = archive.get(m.chat);
    switch (m.type) {
      case "hello":
        if (m.title && chat.messages.length) archive.mark(m.chat, { title: m.title });
        return {
          type: "chatInfo", chat: m.chat, known: [...chat.index], complete: chat.complete,
          syncedTs: chat.syncedTs ?? null, count: chat.messages.length,
          oldestTs: chat.messages.reduce((a, x) => (x.ts != null && (a == null || x.ts < a) ? x.ts : a), null),
          newestTs: chat.messages.reduce((a, x) => (x.ts != null && (a == null || x.ts > a) ? x.ts : a), null),
          spans: chat.spans || [],
          bare: archive.incomplete(chat),
        };
      case "save": {
        const { added, gaps, fixed, filled } = archive.add(m.chat, { title: m.title, url: m.url }, Array.isArray(m.minutes) ? m.minutes : []);
        if (fixed) fixedNow.set(m.chat, (fixedNow.get(m.chat) || 0) + fixed);
        if (added) log(`[${chat.title}] +${added} saved (${chat.messages.length} total)` + (gaps ? ` — ${gaps} of them were missing in between and went back in place` : ""));
        return { type: "saveInfo", chat: m.chat, gaps, added, fixed, filled, count: chat.messages.length };
      }
      case "clip": return clips.take(m.chat, m);
      case "span": {
        // a stretch of the chat that was read from end to end
        const from = m.start ? null : (typeof m.from === "number" ? m.from : undefined);
        const to = typeof m.to === "number" ? m.to : (m.start ? -Infinity : undefined);
        if (from === undefined || to === undefined) return null;
        const spans = (chat.spans || []).concat([{ from, to: to === -Infinity ? null : to }]);
        const lo = (x) => (x.from == null ? -Infinity : x.from);
        const hi = (x) => (x.to == null ? -Infinity : x.to);
        spans.sort((a, b) => lo(a) - lo(b));
        const merged = [];
        for (const x of spans) {
          const last = merged[merged.length - 1];
          if (last && lo(x) <= hi(last)) { if (hi(x) > hi(last)) last.to = x.to; }
          else merged.push({ from: x.from, to: x.to });
        }
        archive.mark(m.chat, { spans: merged });
        return { type: "spanInfo", chat: m.chat, spans: merged };
      }
      case "complete": {
        const last = chat.messages.reduce((a, x) => (x.ts != null && x.ts > a ? x.ts : a), 0) || null;
        archive.mark(m.chat, { complete: true, syncedTs: last });
        log(`[${chat.title}] reached the first message — the whole chat is saved.`);
        return { type: "syncInfo", chat: m.chat, complete: true, syncedTs: last };
      }
      case "synced": {
        const last = chat.messages.reduce((a, x) => (x.ts != null && x.ts > a ? x.ts : a), 0) || null;
        archive.mark(m.chat, { syncedTs: last });
        return { type: "syncInfo", chat: m.chat, complete: chat.complete, syncedTs: last };
      }
      case "log":
        if (m.text) log(`[${chat.title}] ${String(m.text).slice(0, 300)}`);
        if (typeof m.running === "boolean") {
          progress.set(m.chat, { ...(progress.get(m.chat) || {}), running: m.running });
          chat.runAdded = m.running ? new Set() : null;
          if (!m.running && fixedNow.get(m.chat)) log(`[${chat.title}] corrected ${fixedNow.get(m.chat)} that were saved wrong, twice or not completely.`);
          fixedNow.delete(m.chat);
        }
        break;
      case "progress":
        if (typeof m.at === "number") {
          progress.set(m.chat, { at: m.at, running: true });
          log(`[${chat.title}] now at ${fmtWhen(m.at)} · ${m.fresh} new this run · ${chat.messages.length} saved`);
        }
        break;
      case "openViewer":
        if (APP) show = { key: m.chat, n: Date.now() };
        else openWindow(`http://127.0.0.1:${UI_PORT}/view/${encodeURIComponent(m.chat)}`);
        break;
    }
    return null;
  }

  try {
    // The reader lives in an isolated world: Messenger's own scripts can't see it.
    await cdp.send("Page.enable");
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/__chatsaver__*", requestStage: "Request" }] });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source, worldName: WORLD });
    // Keep working when the window is in the background or minimized.
    if (!APP) await cdp.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
    await cdp.send("Page.setWebLifecycleState", { state: "active" }).catch(() => {});
    const { frameTree } = await cdp.send("Page.getFrameTree");
    const { executionContextId } = await cdp.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: WORLD });
    await cdp.send("Runtime.evaluate", { contextId: executionContextId, expression: source });
    messenger = cdp;
    log("Connected to the Messenger tab.");
  } catch (e) {
    log("Could not connect to a tab:", e.message);
  }
  await cdp.closed;
  attached.delete(target.id);
  if (messenger === cdp) { messenger = null; live = null; }
}

// The buttons in the app's bar: start going up or down, or stop.
async function command(what) {
  if (!messenger) throw new Error("Messenger is still opening. Try again in a moment.");
  const { frameTree } = await messenger.send("Page.getFrameTree");
  const { executionContextId } = await messenger.send("Page.createIsolatedWorld", { frameId: frameTree.frame.id, worldName: WORLD }); // the one the reader is in
  const r = await messenger.send("Runtime.evaluate", { contextId: executionContextId, expression: `window.__chatSaverRun ? (window.__chatSaverRun(${JSON.stringify(what)}), true) : false`, returnByValue: true });
  if (!r.result.value) throw new Error("Messenger is still opening. Try again in a moment.");
}

async function discover() {
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json();
    for (const t of list) {
      if (t.type === "page" && !attached.has(t.id) && isChatUrl(t.url) && t.webSocketDebuggerUrl) attach(t);
    }
  } catch { /* browser starting or closed */ }
}

function openTab(url) {
  fetch(`http://127.0.0.1:${CDP_PORT}/json/new?${url}`, { method: "PUT" }).catch(() => {});
}

// The viewer opens in its own window so the Messenger tab stays the visible
// tab of its window (Chrome slows down background tabs).
async function openWindow(url) {
  try {
    const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`)).json();
    const b = new Cdp(webSocketDebuggerUrl);
    await b.ready;
    await b.send("Target.createTarget", { url, newWindow: true });
    b.ws.close();
  } catch {
    openTab(url);
  }
}

const fixedNow = new Map(); // chat key -> how many were corrected in this run
const progress = new Map(); // chat key -> { at, running }

/* ---------------- viewer (local only) ---------------- */
const VIEWER = path.join(ROOT, "viewer");
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json",
  ".png": "image/png", ".jpg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".svg": "image/svg+xml", ".mp4": "video/mp4", ".webm": "video/webm" };

function sendFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404); return res.end("Not found"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(file).toLowerCase()] || "application/octet-stream" });
    res.end(buf);
  });
}
// Videos are asked for piece by piece, so you can skip through them.
function sendBytes(req, res, b, name) {
  const type = TYPES[path.extname(name).toLowerCase()] || "application/octet-stream", m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  if (!m) { res.writeHead(200, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Length": b.length }); return res.end(b); }
  const a = +m[1], z = Math.min(b.length - 1, m[2] ? +m[2] : b.length - 1);
  if (a > z) { res.writeHead(416, { "Content-Range": `bytes */${b.length}` }); return res.end(); }
  res.writeHead(206, { "Content-Type": type, "Accept-Ranges": "bytes", "Content-Range": `bytes ${a}-${z}/${b.length}`, "Content-Length": z - a + 1 }); res.end(b.subarray(a, z + 1));
}
// resolve a URL path inside a folder, refusing anything that escapes it
function inside(base, rel) {
  const p = path.resolve(base, "." + path.sep + decodeURIComponent(rel));
  return p.startsWith(path.resolve(base) + path.sep) ? p : null;
}

// Messenger's hidden description of a message without words, e.g. "One image attached".
const LABEL = /^(?:one|\d+) (.{1,40}?)s? attached\.?$/i;
// "One sticker attached, Happy cat" and "One file attached, notes.pdf" also say what it is.
const NAMED = /^(?:one|\d+) (image|photo|sticker|video|file|audio file|voice message)s? attached, (.+)$/is;
const labelOf = (t) => LABEL.exec(t || "") || NAMED.exec(t || ""), detailOf = (t) => (NAMED.exec(t || "") || [])[2] || "";
const kindOf = (t) => { const m = labelOf(t), w = m && m[1]; return !m ? "" : /^file$/i.test(w) ? "File" : /image|photo/i.test(w) ? "Photo" : /sticker/i.test(w) ? "Sticker" : /video/i.test(w) ? "Video" : /audio|voice/i.test(w) ? "Voice message" : "Attachment"; };
// What's shown: the saved messages, without that description, with replies linked
// to what they answer, and without the copies that were saved while a picture was
// still loading. The saved file itself stays as it is.
function present(key, messages) {
  const rec = store.files.get(key);
  const print = (u) => { const n = rec && rec.photos.get(String(u).split("/").pop()), e = n && rec.z.list.get(n); return e ? e.crc + "-" + e.size : u; };
  const hide = new Set(), groups = new Map(), last = new Map(), out = [];
  for (const m of messages) if (!m.system && m.ts != null && (m.images.length || labelOf(m.text))) { const k = m.ts + "|" + m.sender; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(m); }
  for (const g of groups.values()) if (g.length > 1) {
    const all = (m) => m.images.map(print).join(), left = g.filter((m) => m.images.length && (!m.text || labelOf(m.text))), rank = (m) => (m.quote || m.to ? 2 : 0) + (m.text ? 1 : 0);
    // the fullest copy stays: a reply, then one with the description, then a bare picture
    const by = new Map(); for (const m of left) { const k = all(m); if (!by.has(k)) by.set(k, []); by.get(k).push(m); }
    for (const same of by.values()) { const kinds = [0, 1, 2, 3].map((r) => same.filter((m) => rank(m) === r)), most = Math.max(...kinds.map((x) => x.length)); const keep = new Set(kinds.reverse().flat().slice(0, most)); for (const m of same) if (!keep.has(m)) hide.add(m); }
    let pics = left.filter((m) => !hide.has(m)).length;
    for (const m of g) if (!m.images.length && !m.video && /Photo|Sticker|Attachment|Video/.test(kindOf(m.text)) && pics > 0) { hide.add(m); pics--; }
  }
  // The same words in the same minute, once without its picture or video and once with it: that's one message.
  // As many stay as were on the page at the same time.
  const twins = new Map();
  for (const m of messages) if (!m.system && m.ts != null && !hide.has(m)) { const t = kindOf(m.text) || m.text, k = `${m.ts}|${m.mine}|${t}`; if (t) { if (!twins.has(k)) twins.set(k, []); twins.get(k).push(m); } }
  for (const g of twins.values()) if (g.length > 1) {
    const form = (m) => `${m.images.length}|${m.video}|${m.quote}|${kindOf(m.text) ? m.text : ""}`, by = new Map();
    for (const m of g) { const k = form(m); if (!by.has(k)) by.set(k, []); by.get(k).push(m); }
    if (by.size < 2) continue;
    const worth = (m) => (m.clip ? 8 : 0) + (m.images.length ? 4 : 0) + (m.video ? 2 : 0) + (m.quote ? 1 : 0), most = Math.max(...[...by.values()].map((x) => x.length));
    const quotes = new Set(g.map((m) => m.quote).filter(Boolean)); if (quotes.size > 1) continue; // answers to different messages
    const seenPics = new Set(); let kept = 0;
    for (const m of [...g].sort((a, b) => worth(b) - worth(a))) {
      const p = m.images.map(print), own = p.some((x) => !seenPics.has(x)); p.forEach((x) => seenPics.add(x));
      if (kept < most || (own && !m.video)) kept++; else hide.add(m);
    }
  }
  // Saved before its description was there, and filed under the other person. (An answer to a picture carries that picture too: not a copy.)
  const mineToo = new Map(); for (const m of messages) if (m.mine && m.images.length && !hide.has(m) && !m.qi && !m.quote && !m.to && (!m.text || kindOf(m.text))) mineToo.set(m.ts + "|" + m.images.map(print).join(), m);
  for (const m of messages) if (!m.system && !m.mine && !m.text && m.images.length && !hide.has(m) && mineToo.has(m.ts + "|" + m.images.map(print).join())) hide.add(m);
  // a picture saved without a description is what it was called another time
  const seen = new Map(); for (const m of messages) if (!m.system) { const k = kindOf(m.text); if (k) for (const u of m.images) seen.set(print(u), k); }
  for (const m of messages) {
    if (hide.has(m)) continue;
    const kind = m.system ? "" : kindOf(m.text), detail = kind ? detailOf(m.text) : "", pics = m.images.map((u) => (/^media\//.test(u) ? "/" + u : u)), gif = m.images.some((u) => /\.gif$/i.test(u)) || /\bgif\b/i.test(detail),
      text = !kind ? m.text : kind === "Photo" && !gif ? detail : ""; // a photo can come with words
    // older saves don't say so, but words together with one picture are an answer to that picture
    const qi = kind && pics.length < 2 && !m.qv ? 0 : m.qi ?? (!m.system && !m.quote && text && pics.length === 1 && !/https?:\/\/|www\./i.test(text) ? 1 : 0), from = m.quote && last.get(m.quote);
    const r = { uid: m.id || "m" + out.length, sender: m.sender, mine: m.mine, text, quote: m.quote, images: pics.slice(qi), video: m.video || kind === "Video", clip: m.clip ? "/" + m.clip : "", edited: !!m.edited, was: m.was, system: m.system, ts: m.ts, exact: m.exact };
    if (kind && !r.images.length && !r.video) r.text = [text, (kind === "File" && detail ? detail : gif ? "GIF" : kind) + " (not saved)"].filter(Boolean).join("\n");
    if (r.images.length) { const k = kind || seen.get(print(m.images[qi])); r.kind = k === "Sticker" ? k : gif ? "GIF" : k || (/\.webp$/i.test(r.images[0]) ? "Sticker" : "Photo"); }
    else if (kind === "File" || kind === "Voice message") { r.kind = kind; r.file = detail; }
    if (!m.system && (m.quote || m.to || qi)) r.reply = { to: m.to || (from ? from.sender : ""), uid: from ? from.uid : "", image: qi ? pics[0] : "", film: !!m.qv, file: /^attachment$/i.test(m.quote || "") };
    out.push(r);
    if (text && !m.system) { const s = { sender: m.sender, uid: r.uid }; last.set(text, s); const line = text.split("\n")[0].trim(); if (line !== text) last.set(line, s); }
  }
  return out;
}

function jobFor(key) {
  const c = archive.get(key);
  return {
    v: 1, title: c.title, url: c.url, createdAt: c.updatedAt, stamp: c.updatedAt,
    msgs: present(key, c.messages),
  };
}

/* ---------------- PDF files (made by Chrome) ---------------- */
// The viewer sends a finished page; Chrome opens it in a hidden tab and saves
// it as a PDF. One at a time, so a long split export doesn't pile up tabs.
const pdfPages = new Map(); // id -> html, served once to the hidden tab
let pdfQueue = Promise.resolve();
function makePdf(html, opts) {
  const job = pdfQueue.then(() => Promise.race([makePdfNow(html, opts),
    new Promise((_, rej) => setTimeout(() => rej(new Error("took too long")), 10 * 60 * 1000))]));
  pdfQueue = job.catch(() => {});
  return job;
}
// The app has no Chrome window of its own, so a hidden browser (Chrome or Edge)
// makes the PDFs. It starts when needed and closes after a minute without work.
let pdfChrome = null, pdfIdle = null;
async function pdfBrowser() {
  if (!APP) return CDP_PORT;
  clearTimeout(pdfIdle); pdfIdle = setTimeout(closePdf, 60000);
  if (pdfChrome) return pdfChrome.port;
  const exe = findChrome();
  if (!exe) throw new Error("This needs Google Chrome or Microsoft Edge on the PC.");
  const dir = path.join(path.dirname(DATA), "pdf"), file = path.join(dir, "DevToolsActivePort");
  fs.rmSync(file, { force: true });
  const proc = spawn(exe, ["--headless=new", `--user-data-dir=${dir}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "--disable-extensions", "about:blank"], { stdio: "ignore", windowsHide: true });
  proc.on("exit", () => { if (pdfChrome && pdfChrome.proc === proc) pdfChrome = null; }); proc.on("error", () => {});
  for (let i = 0; i < 100; i++) {
    await new Promise((r) => setTimeout(r, 200));
    let port = 0; try { port = +fs.readFileSync(file, "utf8").split("\n")[0]; } catch { /* not yet */ }
    if (port) { pdfChrome = { proc, port }; return port; }
  }
  proc.kill(); throw new Error("the hidden browser didn't start");
}
async function closePdf() {
  clearTimeout(pdfIdle);
  if (!pdfChrome) return;
  if (pdfPages.size) { pdfIdle = setTimeout(closePdf, 60000); return; } // still working
  const { proc, port } = pdfChrome; pdfChrome = null;
  try { const v = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json(); const b = new Cdp(v.webSocketDebuggerUrl); await b.ready; await Promise.race([b.send("Browser.close"), new Promise((r) => setTimeout(r, 2000))]); } catch { proc.kill(); }
}
async function makePdfNow(html, { pageNums }) {
  const port = await pdfBrowser();
  const id = crypto.randomBytes(12).toString("hex");
  const { webSocketDebuggerUrl } = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
  pdfPages.set(id, html);
  const b = new Cdp(webSocketDebuggerUrl);
  await b.ready;
  let targetId = null, page = null;
  try {
    ({ targetId } = await b.send("Target.createTarget", { url: "about:blank", background: true })); // a background tab; the Messenger tab stays in front
    page = new Cdp(`ws://127.0.0.1:${port}/devtools/page/${targetId}`);
    await page.ready;
    await page.send("Page.enable");
    const loaded = new Promise((res) => page.on((m) => { if (m === "Page.loadEventFired") res(); }));
    await page.send("Page.navigate", { url: `http://127.0.0.1:${UI_PORT}/api/pdfsrc/${id}` });
    await Promise.race([loaded, new Promise((r) => setTimeout(r, 120000))]);
    // wait for every image to finish
    await page.send("Runtime.evaluate", { expression: "document.querySelectorAll('img[loading]').forEach(i=>i.removeAttribute('loading'));Promise.race([Promise.all([...document.images].map(i=>i.complete?0:new Promise(r=>{i.onload=i.onerror=r}))),new Promise(r=>setTimeout(r,20000))])", awaitPromise: true });
    const r = await page.send("Page.printToPDF", {
      printBackground: true, preferCSSPageSize: true,
      displayHeaderFooter: !!pageNums,
      headerTemplate: "<span></span>",
      footerTemplate: '<div style="font:9px system-ui,sans-serif;width:100%;text-align:center;color:#8a8d91"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
    });
    return Buffer.from(r.data, "base64");
  } finally {
    pdfPages.delete(id);
    try { page && page.ws.close(); } catch { /* ignore */ }
    if (targetId) await b.send("Target.closeTarget", { targetId }).catch(() => {});
    b.ws.close();
  }
}
function readBody(req, limit = 300 * 1024 * 1024) {
  return new Promise((res, rej) => {
    const chunks = []; let n = 0;
    req.on("data", (c) => { n += c.length; if (n > limit) { rej(new Error("too big")); req.destroy(); } else chunks.push(c); });
    req.on("end", () => res(Buffer.concat(chunks)));
    req.on("error", rej);
  });
}

// Only this PC's own Keepbird page may use it: the Host check stops other
// websites from reaching it, and every request needs the page's token.
const TOKEN = crypto.randomBytes(16).toString("hex");
const HOSTS = [`127.0.0.1:${UI_PORT}`, `localhost:${UI_PORT}`];
let show = null; // a chat the page should open
function chatList() {
  return archive.list().map((c) => {
    const ms = archive.get(c.key).messages, last = ms[ms.length - 1], first = ms.find((m) => m.ts != null);
    return { ...c, complete: !!c.complete, from: first ? first.ts : null, to: last ? last.ts : null, pics: picCount(c.key),
      last: last ? { text: kindOf(last.text) || last.text || (last.images.length ? "Photo" : last.video ? "Video" : ""), mine: last.mine, system: last.system } : null };
  });
}
const server = http.createServer(async (req, res) => {
  if (ready) await ready; // the saved files are still being read
  const url = new URL(req.url, "http://127.0.0.1");
  const p = url.pathname;
  const json = (o, code = 200) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(o)); };
  const gone = () => { res.writeHead(404); res.end("Not found"); };
  if (!HOSTS.includes(req.headers.host)) { res.writeHead(403); return res.end(); }
  res.setHeader("X-Content-Type-Options", "nosniff"); res.setHeader("X-Frame-Options", "DENY"); res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
  let m;
  if (p === "/") {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
    return res.end(fs.readFileSync(path.join(VIEWER, "app.html"), "utf8").replace("__TOKEN__", TOKEN));
  }
  if ((m = /^\/view\/([^/]+)$/.exec(p))) { res.writeHead(302, { Location: "/#" + m[1] }); return res.end(); }
  if ((m = /^\/api\/pdfsrc\/([0-9a-f]+)$/.exec(p)) && pdfPages.has(m[1])) { // opened by the hidden PDF maker; the id is the secret
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    return res.end(pdfPages.get(m[1]));
  }
  if (p.startsWith("/api/")) {
    if (req.headers["x-token"] !== TOKEN) return json({ error: "reload" }, 403);
    if (p === "/api/state" && req.headers["x-seen"]) updates.seen();
    if (p === "/api/state") return json({ app: APP, ...updates.state(), chats: chatList(), live: live && Date.now() - live.seen < 15000 ? live : null, show, problems: [...store.bad.values()].map(([name, error]) => ({ name, error })) });
    if ((m = /^\/api\/job\/([^/]+)$/.exec(p))) return archive.has(decodeURIComponent(m[1])) ? json(jobFor(decodeURIComponent(m[1]))) : json({ error: "That chat isn't saved." }, 404);
    if (req.method !== "POST") return json({ error: "no" }, 404);
    if (p === "/api/pdf") {
      readBody(req).then((body) => makePdf(body.toString("utf8"), { pageNums: url.searchParams.get("pageNums") === "1" }))
        .then((pdf) => { res.writeHead(200, { "Content-Type": "application/pdf" }); res.end(pdf); })
        .catch((e) => { log("Couldn't make a PDF:", e.message); res.writeHead(500); res.end(e.message); });
      return;
    }
    if (p === "/api/look") { updates.look().then((r) => json(r), (e) => json({ error: e.message }, 400)); return; }
    if (p === "/api/update") { updates.apply(true).then(() => json({ ok: true }), (e) => json({ error: e.message }, 400)); return; }
    if (p === "/api/quit") { json({ ok: true }); quit(); return; }
    readBody(req, 10000).then(async (b) => {
      const o = JSON.parse(b.toString("utf8") || "{}");

      if (p === "/api/folder") { // shows the chat's file in File Explorer
        const rec = store.files.get(String(o.key)); fs.mkdirSync(SAVED, { recursive: true });
        spawn("explorer.exe", [rec ? `/select,"${store.path(rec)}"` : `"${SAVED}"`], { windowsVerbatimArguments: true, detached: true, stdio: "ignore" }).unref(); return json({ ok: true });
      }


      if (p === "/api/run" && ["first", "up", "down", "stop"].includes(o.what)) { await command(o.what); return json({ ok: true }); }
      if (p === "/api/open") { // show this chat in Messenger
        const c = archive.has(o.key) && archive.get(o.key);
        if (!c || !isChatUrl(c.url)) return json({ error: "Open this chat in Messenger yourself." }, 400);
        if (!messenger) return json({ wait: true }); // still opening
        await messenger.send("Page.navigate", { url: c.url }); return json({ ok: true });
      }
      json({ error: "no" }, 404);
    }).catch((e) => json({ error: e.message }, 400));
    return;
  }
  if ((m = /^\/pic\/([\w.-]+)\/([01])$/.exec(p))) {
    const send = (b) => { if (!b) return gone(); res.writeHead(200, { "Content-Type": b[0] === 0x89 ? "image/png" : b[0] === 0x52 ? "image/webp" : "image/jpeg" }); res.end(b); };
    if (fs.existsSync(picFile(m[1], 0))) { let b = null; try { b = fs.readFileSync(picFile(m[1], m[2])); } catch { /* none */ } return send(b); }
    store.pic(m[1], +m[2]).then(send, () => gone()); return;
  }
  if (p === "/icon.png") return sendFile(res, path.join(ROOT, "app", "icon.png"));
  if (p.startsWith("/viewer/")) { const f = inside(VIEWER, p.slice(8)); return f ? sendFile(res, f) : gone(); }
  if (p.startsWith("/media/")) { 
    const f = inside(MEDIA, p.slice(7)); if (!f) return gone();
    const key = path.basename(path.dirname(f)), name = path.basename(f); if (!store.files.get(key)?.photos.has(name)) return fsp.readFile(f).then((b) => sendBytes(req, res, b, name), () => gone());
    store.photo(key, name).then((b) => sendBytes(req, res, b, name), () => sendFile(res, f)); return;
  }
  gone();
});

/* ---------------- each chat is one file: data/saved/<name>.data ---------------- */
// While a chat is being saved, its new parts are loose files (chats/, media/, pics/): quick and
// crash-proof. When saving stops they go into the chat's own file, that file is read back and
// checked, and only then the loose ones are deleted. Files can be moved out of the folder and
// back in at any time, also while Keepbird is open.
const SAVED = path.join(DATA, "saved");
const PHOTO = /^[\w-][\w.-]*\.(png|gif|webp|svg|jpg|mp4|webm)$/;
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
const sigOf = (name, s) => `${name}|${s.size}|${s.mtimeMs}`;
const OLDER = (key, f) => f.startsWith(safeName(key) + ".") && /^[\w.-]+$/.test(f) && !/^[^.]+\.json(\.bak|\.tmp)?$/.test(f);
const fileTitle = (t) => (t.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-").replace(/^[ .]+|[ .]+$/g, "").slice(0, 80).trim().replace(/^(con|prn|aux|nul|com\d|lpt\d)$/i, "$1-") || "Chat");
async function swap(from, to) { for (let i = 0; ; i++) try { return await fsp.rename(from, to); } catch (e) { if (i > 9) throw e; await nap(200); } } // virus scanners can hold it for a moment

const store = {
  files: new Map(), // chat key → { name, sig, z (list of contents), root, photos, pics }
  bad: new Map(), merged: new Set(), busy: false, later: new Map(),
  has(key) { return this.files.has(key); },
  path(rec) { return path.join(SAVED, rec.name); },
  freeName(title) { const t = fileTitle(title); for (let i = 1; ; i++) { const n = t + (i > 1 ? ` (${i})` : "") + ".data"; if (!fs.existsSync(path.join(SAVED, n))) return n; } },

  // Reads what's in a file. Its chat is only parsed when asked for.
  async look(file, repair) {
    const z = await bundle.open(file, repair);
    try {
      const main = z.names.filter((n) => /(^|\/)chat\.json$/.test(n)).sort((a, b) => a.length - b.length)[0];
      if (!main) throw new Error("There's no Keepbird chat in this file.");
      const root = main.slice(0, -9), raw = await z.get(main, 500e6); let o; // zipping the folder again can put everything one folder deeper
      try { o = JSON.parse(raw.toString("utf8")); } catch { throw new Error("The messages in this file are damaged."); }
      const chat = cleanChat(o), photos = new Map(), pics = [];
      for (const n of z.names) {
        if (!n.startsWith(root)) continue; const r = n.slice(root.length); let m;
        if (/^photos\/[^/]+$/.test(r)) { const f = r.slice(7).split(" - ").pop(); if (PHOTO.test(f)) photos.set(f, n); }
        else if ((m = /^picture\/([01])\.(png|webp|jpg)$/.exec(r))) pics[+m[1]] = n;
      }
      return { chat, rec: { name: path.basename(file), sig: sigOf(path.basename(file), fs.statSync(file)), z: { list: z.list, end: z.end, size: z.size, dirSize: z.dirSize }, root, photos, pics } };
    } finally { await z.close(); }
  },
  read(key, name) { const r = this.files.get(key); return bundle.readOne(this.path(r), r.z.list.get(name)); },
  async photo(key, f) { const n = this.files.get(key)?.photos.get(f); return n ? this.read(key, n) : null; },
  async pic(key, i) { const n = this.files.get(key)?.pics[i]; return n ? this.read(key, n) : null; },

  adopt(key, chat, rec) {
    this.files.set(key, rec);
    if (!looseJson(key)) { chat.index = new Set(chat.messages.map((m) => m.id)); archive.chats.set(key, chat); }
  },
  // What's in the folder now? Files may have been moved in or out, or renamed.
  async scan(first) {
    if (this.busy || (moving && !first)) return; this.busy = true; const twice = [];
    try {
      const now = new Map(); // sig → name
      for (const n of fs.existsSync(SAVED) ? fs.readdirSync(SAVED) : []) if (/\.(data|zip)$/i.test(n)) try { now.set(sigOf(n, fs.statSync(path.join(SAVED, n))), n); } catch { /* just moved */ }
      for (const sig of this.bad.keys()) if (!now.has(sig)) this.bad.delete(sig);
      const gone = new Map([...this.files].filter(([, r]) => !now.has(r.sig))), known = new Set([...this.files.values()].map((r) => r.sig));
      for (const [sig, n] of now) {
        if (known.has(sig) || this.bad.has(sig) || this.merged.has(sig)) continue;
        try {
          const file = path.join(SAVED, n); let got = await this.look(file, first);
          if (first && got.rec.z.end < got.rec.z.size) { // it was turned off in the middle of adding: that part is still there as loose files
            log(`${n}: removed a half-written end.`); await fsp.truncate(file, got.rec.z.end); got = await this.look(file);
          }
          const { chat, rec } = got, key = chat.key;
          if (this.files.has(key) && !gone.has(key)) { if (!savingNow(key)) twice.push([sig, n]); continue; } // while it's being saved: next time
          this.adopt(key, chat, rec); gone.delete(key);
          if (!first) { log(`[${chat.title}] is in the folder (${n}).`); await forget(key); }
        } catch (e) { if (!/^E[A-Z]+$/.test(e.code || "")) { this.bad.set(sig, [n, e.message]); log(`${n}: ${e.message}`); } } // still being copied, or not a chat
      }
      for (const [key, r] of gone) {
        this.files.delete(key); log(`${r.name} is no longer in the folder.`);
        if (!looseJson(key) && !savingNow(key) && !(Date.now() - (archive.chats.get(key)?.updatedAt || 0) < 3000)) { archive.chats.delete(key); await forget(key); }
      }
    } finally { this.busy = false; }
    // The same chat a second time: its messages are added to the first. The file itself is left alone.
    for (const [sig, n] of twice) try { await addFrom(path.join(SAVED, n)); this.merged.add(sig); fs.writeFileSync(path.join(DATA, "merged.json"), JSON.stringify([...this.merged])); } catch (e) { this.bad.set(sig, [n, e.message]); log(`${n}: ${e.message}`); }
  },

  loose(key) {
    const k = safeName(key), dir = path.join(MEDIA, k), ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
    return { json: looseJson(key), dir, photos: ls(dir).filter((f) => PHOTO.test(f)), pics: [0, 1].filter((i) => fs.existsSync(picFile(key, i))), older: ls(CHATS).filter((f) => OLDER(key, f)) };
  },
  // Puts a chat's loose parts into its own file.
  async pack(key, tick = () => {}) {
    const c = archive.get(key); if (!c.messages.length) return;
    await (archive.writing?.get(key) || Promise.resolve());
    const L = this.loose(key), had = this.files.get(key), stamp = c.updatedAt; if (!L.json && !L.photos.length && !L.pics.length && !L.older.length) return;
    const { index, runAdded, alias, keptBefore, ...data } = c, dates = new Map(); for (const m of c.messages) for (const u of m.clip ? [...m.images, m.clip] : m.images) dates.set(u.split("/").pop(), m.ts);
    const check = (n) => { if (leaving) throw new Error("Keepbird is turning off."); tick(n); };
    const clipsUsed = new Set(c.messages.filter((m) => m.clip).map((m) => m.clip.split("/").pop())), stale = (f) => /-v\.(mp4|webm)$/.test(f) && !clipsUsed.has(f); // videos saved with the wrong message
    for (const f of L.photos.filter(stale)) await fsp.rm(path.join(L.dir, f), { force: true });
    L.photos = L.photos.filter((f) => !stale(f));
    const add = [{ name: "Messages.txt", pack: true, data: readable(c) }, { name: "chat.json", pack: true, data: Buffer.from(JSON.stringify({ keepbird: 1, ...data })) }], drop = had ? [...had.photos].filter(([f]) => stale(f)).map(([, n]) => n) : [];
    for (const f of L.photos) { // "2026-03-01 09.05 - name.jpg", so they're in order when you open it as a folder
      if (had && had.photos.has(f)) continue; const ts = dates.get(f);
      add.push({ name: `photos/${ts ? minuteKey(ts).replace("T", " ").replace(":", ".") + " - " : ""}${f}`, ts, data: () => fsp.readFile(path.join(L.dir, f)) });
    }
    if (L.pics.length) { if (had) drop.push(...had.pics.filter(Boolean)); for (const i of L.pics) { const b = fs.readFileSync(picFile(key, i)); add.push({ name: `picture/${i}.${b[0] === 0x89 ? "png" : b[0] === 0x52 ? "webp" : "jpg"}`, data: b }); } }
    for (const f of L.older) add.push({ name: "older copies/" + f, pack: true, data: () => fsp.readFile(path.join(CHATS, f)) });
    await fsp.mkdir(SAVED, { recursive: true });
    const z = had && had.z, used = z ? [...z.list.values()].reduce((n, e) => n + e.packed + 76 + 2 * e.name.length, 0) + z.dirSize : 0;
    const name = had ? had.name : this.freeName(c.title), file = path.join(SAVED, name);
    if (had && !had.root && z.size - used < Math.max(4e6, used / 2)) await bundle.append(file, z, add, drop, check);
    else { // a new file, or one with a lot of outdated parts in it
      const names = new Set([...add.map((e) => e.name), ...drop]), old = had ? await bundle.open(file) : null, keep = [];
      try {
        if (had) for (const e of z.list.values()) { const n = e.name.startsWith(had.root) ? e.name.slice(had.root.length) : e.name; if (!names.has(n) && !names.has(e.name) && !/(^|\/)\.\.(\/|$)|^\/|:/.test(n)) { names.add(n); keep.push({ name: n, when: e.when, pack: e.how === 8, data: () => old.get(e.name, 2 ** 31 - 1) }); } }
        await bundle.write(file + ".new", [...add, ...keep], check);
      } finally { if (old) await old.close(); }
      await swap(file + ".new", file);
    }
    // Read it back from the disk before the loose files go.
    const { chat, rec } = await this.look(file); if (chat.messages.length !== c.messages.length && stamp === c.updatedAt) throw new Error("The saved file didn't come out right.");
    const back = await bundle.open(file); try { for (const e of add) check((await back.get(e.name, 2 ** 31 - 1)).length); } finally { await back.close(); }
    this.files.set(key, rec);
    for (const f of L.photos) if (rec.photos.has(f)) await fsp.rm(path.join(L.dir, f), { force: true });
    for (const d of [L.dir]) await fsp.rmdir(d).catch(() => {});
    for (const i of L.pics) fs.rmSync(picFile(key, i), { force: true });
    for (const f of L.older) fs.rmSync(path.join(CHATS, f), { force: true });
    await (archive.writing?.get(key) || Promise.resolve());
    if (c.updatedAt === stamp) for (const x of [".bak", ".tmp", ""]) fs.rmSync(archive.file(key) + x, { force: true });
    log(`[${c.title}] is in ${name}: ${c.messages.length} messages, ${rec.photos.size} photos.`);
  },
  // Every few seconds: look at the folder, then pack whatever isn't being saved anymore.
  async round() {
    if (this.busy || moving || leaving) return;
    await this.scan(); if (this.busy || moving || leaving || media.busy || media.busyClips) return;
    const ls = (d) => { try { return fs.readdirSync(d); } catch { return []; } };
    const keys = new Set([...ls(CHATS).map((f) => f.split(".")[0]), ...ls(MEDIA), ...ls(PICS).map((f) => f.replace(/_[01]$/, ""))]);
    for (const key of keys) {
      if (!/^[\w-]{1,80}$/.test(key) || !archive.has(key) || savingNow(key) || Date.now() - archive.get(key).updatedAt < 3000 || this.later.get(key) > Date.now() || moving || leaving) continue;
      this.busy = true;
      try { await this.pack(key); this.later.delete(key); } catch (e) { this.later.set(key, Date.now() + 120000); log(`Couldn't put ${key} into its file yet: ${e.message}`); } finally { this.busy = false; }
    }
    // Work folders are only there while something is in them.
    if (!this.busy && !moving && !media.busy && !archive.writing?.size && !(live && live.running)) for (const d of [CHATS, MEDIA, PICS]) try { fs.rmdirSync(d); } catch { /* in use, or not there */ }
  },
};
const looseJson = (key) => fs.existsSync(archive.file(key));

/* ---------------- adding one file to another ---------------- */
/* ---------------- updates ---------------- */
const testFile = path.join(DATA, "update-test.json"); // for testing only: the installed app never looks at it
const updates = require("./updater.js")({
  app: "keepbird", version: VERSION, dir: path.join(DATA, "update"), log, test: UI_PORT === 8790 ? {} : fs.existsSync(testFile) ? JSON.parse(fs.readFileSync(testFile, "utf8")) : { list: "" },
  busy: () => (live && live.running && Date.now() - live.seen < 15000 ? "It's saving a chat right now. It updates when that's done." : moving || store.busy || media.busy || pdfPages.size ? "It's finishing something. Try again in a moment." : leaving ? "Keepbird is turning off." : ""),
});
let ready = null; // while the saved files are first read
let moving = null; // { what, title, done, total } while it's working
const plainError = (e) => new Error({ ENOSPC: "There isn't enough space there.", EFBIG: "The file is too big for that drive.", EACCES: "Windows doesn't allow saving there. Pick another folder.", EPERM: "Windows doesn't allow saving there. Pick another folder.", EBUSY: "That file is open in another program.", ENOENT: "That folder or drive isn't there anymore." }[e.code] || e.message);
async function move(what, title, work) {
  if (moving) throw new Error("It's still working on another chat.");
  if (leaving) throw new Error("Keepbird is turning off.");
  moving = { what, title, done: 0, total: 0 };
  try { while (store.busy) { step(0); await nap(100); } return await work(); } catch (e) { log(`${what} ${title}: ${e.message}`); throw plainError(e); } finally { moving = null; }
}
const step = (n) => { if (leaving) throw new Error("Keepbird is turning off."); moving.done += n; };
const savingNow = (key) => !!(live && live.running && Date.now() - live.seen < 15000 && live.chat === key);

function readable(c) {
  const out = [c.title, "=".repeat(40)]; let day = "";
  for (const m of c.messages) {
    const d = m.ts == null ? null : new Date(m.ts), now = d && d.toDateString();
    if (now && now !== day) { out.push("", `--- ${d.toLocaleDateString("en-US", { weekday: "long", year: "numeric", month: "long", day: "numeric" })} ---`); day = now; }
    const body = [m.quote && `(replying to: ${m.quote})`, m.text, ...(m.video ? [] : m.images).map((u) => (/^media\//.test(u) ? `[photo: ${u.split("/").pop()}]` : "[photo]")), m.video && (m.clip ? `[video: ${m.clip.split("/").pop()}]` : "[video]"), m.edited && "(edited)"].filter(Boolean).join(" ");
    out.push(m.system ? `* ${m.text}` : `${d ? `[${pad2(d.getHours())}:${pad2(d.getMinutes())}] ` : ""}${m.sender}: ${body}`);
  }
  return Buffer.from("\ufeff" + out.join("\r\n").replace(/\r?\n/g, "\r\n"), "utf8");
}
// What comes out of the file may have been changed by someone, so only the
// parts that belong to a chat are used.
function cleanChat(o) {
  const key = String(o.key || "");
  if (o.keepbird !== 1 || !Array.isArray(o.messages) || !/^[\w-]{1,80}$/.test(key)) throw new Error("This isn't a chat from Keepbird, or the file is damaged.");
  if (o.v !== ARCHIVE_VERSION) throw new Error("This file is from another version of Keepbird.");
  const s = (x) => (typeof x === "string" ? x : ""), num = (x) => (Number.isFinite(x) ? x : null), ids = new Set();
  const image = (u) => { u = s(u); const m = /^media\/[^/]+\/([^/]+)$/.exec(u); if (m) return PHOTO.test(m[1]) ? `media/${key}/${m[1]}` : null; try { const x = new URL(u); return x.protocol === "https:" && /(^|\.)fbcdn\.net$|(^|\.)fbsbx\.com$/.test(x.hostname) ? u : null; } catch { return null; } };
  const messages = [];
  for (const m of o.messages) {
    if (!m || !s(m.id) || ids.has(m.id)) continue; ids.add(m.id);
    messages.push({ id: m.id, ts: num(m.ts), exact: !!m.exact, sender: s(m.sender), mine: !!m.mine, text: s(m.text), quote: s(m.quote), images: (Array.isArray(m.images) ? m.images : []).map(image).filter(Boolean).slice(0, 20), video: !!m.video, system: !!m.system, ...replyBits(m), ...moreBits(m), ...(m.clip && image(m.clip) && /\.(mp4|webm)$/.test(m.clip) ? { clip: image(m.clip) } : {}) });
  }
  messages.forEach(ownVideo);
  return { key, title: s(o.title) || key, url: isChatUrl(s(o.url)) ? o.url : "", complete: !!o.complete, syncedTs: num(o.syncedTs), updatedAt: num(o.updatedAt) || 0, messages, v: ARCHIVE_VERSION,
    spans: (Array.isArray(o.spans) ? o.spans : []).filter((x) => x && typeof x === "object").map((x) => ({ from: num(x.from), to: num(x.to) })) };
}
// Both lists are in time order. Within one minute, a message goes right after
// the one it followed in its own copy.
function mergeMessages(a, b) {
  const groups = new Map(), known = new Map();
  for (const m of a) { known.set(m.id, m); if (!groups.has(m.ts)) groups.set(m.ts, []); groups.get(m.ts).push(m); }
  let prev = null, added = 0;
  for (const m of b) {
    const old = known.get(m.id);
    if (old && !old.to && m.to) Object.assign(old, replyBits(m));
    if (old) { if (m.clip && !old.clip) old.clip = m.clip; if (m.edited && !old.edited) Object.assign(old, moreBits(m)); m.images.forEach((u, i) => { if (/^media\//.test(u) && old.images[i] && !/^media\//.test(old.images[i])) old.images[i] = u; }); prev = old; continue; }
    if (!groups.has(m.ts)) groups.set(m.ts, []);
    const g = groups.get(m.ts); g.splice(prev && prev.ts === m.ts ? g.indexOf(prev) + 1 : 0, 0, m); known.set(m.id, m); prev = m; added++;
  }
  return { added, list: [...groups.entries()].sort((x, y) => (x[0] ?? -Infinity) - (y[0] ?? -Infinity)).flatMap((x) => x[1]) };
}
function mergeSpans(list) {
  const lo = (x) => (x.from == null ? -Infinity : x.from), hi = (x) => (x.to == null ? -Infinity : x.to), out = [];
  for (const x of [...list].sort((a, b) => lo(a) - lo(b))) { const l = out[out.length - 1]; if (l && lo(x) <= hi(l)) { if (hi(x) > hi(l)) l.to = x.to; } else out.push({ from: x.from, to: x.to }); }
  return out;
}

// A second file of a chat that's already here: its missing messages and photos are added.
async function addFrom(file) {
  return move("Adding", path.basename(file).replace(/\.\w+$/, ""), async () => {
    const { chat: c, rec } = await store.look(file), stop = () => { if (savingNow(c.key)) throw new Error("This chat is being saved right now. Stop that first."); };
    moving.title = c.title; stop();
    // Everything is unpacked and checked before the saved chat is touched.
    const temp = path.join(DATA, "incoming"), z = await bundle.open(file); fs.rmSync(temp, { recursive: true, force: true }); fs.mkdirSync(temp, { recursive: true });
    try {
      const mdir = path.join(MEDIA, c.key), have = (f) => store.files.get(c.key)?.photos.has(f) || fs.existsSync(path.join(mdir, f));
      const photos = [...rec.photos].filter(([f]) => !have(f)); moving.total = z.names.reduce((n, x) => n + z.sizeOf(x), 0);
      const fresh = new Map(photos.map(([f, n]) => [n, f])), left = z.names.slice(), pics = [];
      const unpack = async () => { for (let n; (n = left.shift());) { const b = await z.get(n, 500e6); if (fresh.has(n)) await fsp.writeFile(path.join(temp, fresh.get(n)), b); const i = rec.pics.indexOf(n); if (i >= 0) pics.push([i, b]); step(b.length); } };
      const done = await Promise.allSettled(Array.from({ length: 8 }, unpack)), bad = done.find((x) => x.status === "rejected"); // all of them stop before anything is tidied up
      if (bad) throw bad.reason;
      stop(); const had = archive.get(c.key); if (photos.length) fs.mkdirSync(mdir, { recursive: true });
      for (const [f] of photos) await fsp.rename(path.join(temp, f), path.join(mdir, f));
      if (!picCount(c.key)) for (const [i, b] of pics) { fs.mkdirSync(PICS, { recursive: true }); fs.writeFileSync(picFile(c.key, i), b); }
      const bits = (l) => JSON.stringify(l.map((x) => [x.images, x.to, x.clip, x.edited])), before = bits(had.messages), m = mergeMessages(had.messages, c.messages);
      if (m.added || before !== bits(m.list)) {
        had.messages = m.list; had.complete = had.complete || c.complete; had.syncedTs = Math.max(had.syncedTs || 0, c.syncedTs || 0) || null; had.url = had.url || c.url; had.spans = mergeSpans([...(had.spans || []), ...c.spans]);
        archive.normalizeSenders(had); had.index = new Set(had.messages.map((x) => x.id)); had.alias = null; had.updatedAt = Date.now();
        clearTimeout(archive.timers.get(c.key)); await archive.write(c.key);
        await forget(c.key);
      }
      await store.pack(c.key).catch((e) => log(`Later: ${e.message}`)); // it's safe as loose files too
      log(`[${had.title}] ${m.added} messages added from ${path.basename(file)}, ${had.messages.length} in total.`);
      return { key: c.key, title: had.title, added: m.added, photos: photos.length, count: had.messages.length, had: true };
    } finally { await z.close(); fs.rmSync(temp, { recursive: true, force: true }); }
  });
}
// The open Messenger page remembers what's saved, so it has to ask again.
async function forget(key) { if (live && live.chat === key) try { await command("again"); } catch { /* not open */ } }

/* ---------------- profile pictures (kept in data/pics) ---------------- */
const PICS = path.join(DATA, "pics");
const picFile = (key, i) => path.join(PICS, `${safeName(key)}_${i}`);
const picCount = (key) => (fs.existsSync(picFile(key, 0)) ? (fs.existsSync(picFile(key, 1)) ? 2 : 1) : store.files.get(key)?.pics.filter(Boolean).length || 0);
async function savePics(key, urls) {
  try {
    const got = await Promise.all(urls.slice(0, 2).map(async (u) => {
      if (!/(^|\.)fbcdn\.net$|(^|\.)fbsbx\.com$/.test(new URL(u).hostname)) return null; // only Facebook's picture servers
      const r = await fetch(u); return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    }));
    if (!got.length || got.includes(null)) return;
    fs.mkdirSync(PICS, { recursive: true });
    got.forEach((b, i) => fs.writeFileSync(picFile(key, i), b));
    if (got.length === 1) fs.rmSync(picFile(key, 1), { force: true });
  } catch { /* keep the old picture, or the letter */ }
}

/* ---------------- start ---------------- */
async function cdpUp() {
  try { await fetch(`http://127.0.0.1:${CDP_PORT}/json/version`); return true; } catch { return false; }
}

async function main() {
  let opened; ready = new Promise((r) => { opened = r; });
  const listening = await new Promise((res) => {
    server.once("error", (e) => res(e.code === "EADDRINUSE" ? "busy" : e.message));
    server.listen(UI_PORT, "127.0.0.1", () => res("ok"));
  });
  if (listening === "busy") {
    // Already running: just bring up a Messenger tab in its window.
    log("Keepbird is already running.");
    if (!APP && await cdpUp()) openTab(START_URL);
    process.exit(0);
  }
  log(`Viewer: http://127.0.0.1:${UI_PORT}`);
  for (const f of fs.existsSync(SAVED) ? fs.readdirSync(SAVED) : []) if (/\.(new|part)$/.test(f)) fs.rmSync(path.join(SAVED, f), { force: true }); // stopped halfway; the original is still there
  try { for (const x of JSON.parse(fs.readFileSync(path.join(DATA, "merged.json"), "utf8"))) store.merged.add(x); } catch { /* none */ }
  await store.scan(true).catch((e) => log(e.message)); opened(); ready = null;
  if (APP) updates.start();
  setInterval(() => store.round().catch((e) => log(e.message)), 2000);

  let chrome = null;
  if (!APP && !(await cdpUp())) {
    const exe = findChrome();
    if (!exe) { console.error("Chrome was not found. Start with --chrome \"C:\\path\\to\\chrome.exe\""); process.exit(1); }
    chrome = spawn(exe, [
      `--user-data-dir=${PROFILE}`,
      `--remote-debugging-port=${CDP_PORT}`,
      "--no-first-run", "--no-default-browser-check",
      // don't slow the tab down when the window is in the background
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      ...(args.includes("--headless") ? ["--headless=new"] : []), // used by the self-test only
      START_URL,
    ], { stdio: "ignore" });
    chrome.on("exit", async () => { log("Chrome window closed. Saving and exiting."); await archive.flush(); process.exit(0); });
    for (let i = 0; i < 50 && !(await cdpUp()); i++) await new Promise((r) => setTimeout(r, 200));
  }
  log("Keepbird is running.");
  log("Saved chats are in", DATA);
  setInterval(discover, 1500);
  discover();
}

// Turned off from the app: finish downloading pictures (Facebook's links
// expire), save everything, then stop.
let leaving = false;
async function quit() {
  if (leaving) return; leaving = true;
  try { await Promise.race([command("stop"), new Promise((r) => setTimeout(r, 2000))]); } catch { /* not open */ }
  for (let i = 0; i < 300 && (moving || store.busy); i++) await new Promise((r) => setTimeout(r, 200)); // it stops itself and tidies up
  for (let i = 0; i < 100 && media.busy; i++) await new Promise((r) => setTimeout(r, 200));
  pdfPages.clear(); await closePdf();
  await archive.flush(); log("Turned off."); process.exit(0);
}
process.on("SIGINT", async () => { await archive.flush(); process.exit(0); });
main();
