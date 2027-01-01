/*
 * Keeps the app up to date by itself (the same file is in Keepbird and Tickbird).
 * Looks at updates.json on GitHub, downloads a newer setup file in the background,
 * checks it, and runs it when nobody is using the app. The list is signed with a key
 * that only the maker has: anything else is ignored.
 */
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { spawn } = require("child_process");
const REPO = "yohannzapata/keepbird";
const PUBLIC_KEY = "MCowBQYDK2VwAyEA1nTLPI/IGisLSwI+uzXJfSeKR38H8Xh6aXHNzvIRmuY=";
const newer = (a, b) => { const x = String(a).split(".").map(Number), y = String(b).split(".").map(Number); for (let i = 0; i < 4; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };

// The signed list → what it says about this app. Throws when anything is off.
function readList(text, app, o) {
  const j = JSON.parse(text), key = crypto.createPublicKey({ key: Buffer.from(o.key, "base64"), format: "der", type: "spki" });
  if (typeof j.payload !== "string" || !crypto.verify(null, Buffer.from(j.payload), key, Buffer.from(String(j.sig), "base64"))) throw new Error("the list isn't signed by the maker");
  const u = JSON.parse(j.payload).apps[app]; if (!u) return null;
  if (!/^\d+(\.\d+){1,3}$/.test(u.version) || !/^[0-9a-f]{64}$/.test(u.sha256) || !(u.size > 0 && u.size < 300e6) || !String(u.url).startsWith(o.from)) throw new Error("the list is wrong");
  return { version: u.version, sha256: u.sha256, size: u.size, url: u.url, notes: String(u.notes || "").slice(0, 300) };
}

// busy() says why now is a bad time ("It's saving a chat."), or nothing.
module.exports = ({ app, version, dir, log, busy, test }) => {
  const o = { list: `https://raw.githubusercontent.com/${REPO}/main/updates.json`, from: `https://github.com/${REPO}/releases/download/`, key: PUBLIC_KEY, first: 60e3, every: 6 * 3600e3, away: 90e3, args: [], ...test };
  const memo = path.join(dir, "tried.json"); let ready = null, seen = 0, checking = false, applying = false, trouble = "", timer;
  const tried = () => { try { return JSON.parse(fs.readFileSync(memo, "utf8")); } catch { return {}; } };
  const sha = async (f) => { const h = crypto.createHash("sha256"); for await (const b of fs.createReadStream(f)) h.update(b); return h.digest("hex"); };

  async function check() {
    if (checking || ready || applying) return; checking = true; trouble = "";
    try {
      const r = await fetch(o.list, { signal: AbortSignal.timeout(20e3), cache: "no-store" }); if (r.status === 404) return; if (!r.ok) throw new Error("GitHub answered " + r.status);
      const u = readList(await r.text(), app, o);
      if (!u || !newer(u.version, version)) return;
      const t = tried(); if (t.version === u.version && t.sha256 === u.sha256 && t.count >= 2) return; // it didn't work twice: wait for a better one
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${app}-${u.version}-setup.exe`), part = file + ".part";
      for (const f of fs.readdirSync(dir)) if (/-setup\.exe(\.part)?$/.test(f) && f !== path.basename(file)) fs.rmSync(path.join(dir, f), { force: true });
      if (!fs.existsSync(file) || (await sha(file)) !== u.sha256) {
        const d = await fetch(u.url, { signal: AbortSignal.timeout(20 * 60e3) }); if (!d.ok) throw new Error("the download answered " + d.status);
        const fh = await fs.promises.open(part, "w"); let n = 0;
        try { for await (const b of d.body) { n += b.length; if (n > u.size) break; await fh.write(b); } await fh.sync(); } finally { await fh.close(); }
        if (n !== u.size || (await sha(part)) !== u.sha256) { fs.rmSync(part, { force: true }); throw new Error("the download came out wrong"); }
        fs.renameSync(part, file);
      }
      ready = { ...u, file }; log(`Update ${u.version} is ready.`);
    } catch (e) { trouble = "Couldn't check for updates. Are you online?"; log(`Couldn't check for updates: ${e.message}`); } finally { checking = false; }
  }
  // Setup closes this app, puts the new files in, and opens it again.
  async function apply(show) {
    if (!ready) throw new Error("There's no update right now.");
    if (applying) return; const why = busy(); if (why) throw new Error(why);
    applying = true; const u = ready;
    try {
      if ((await sha(u.file)) !== u.sha256) throw new Error("The update file is damaged.");
      const t = tried(); fs.writeFileSync(memo, JSON.stringify({ version: u.version, sha256: u.sha256, count: t.version === u.version && t.sha256 === u.sha256 ? t.count + 1 : 1 }));
      log(`Updating from ${version} to ${u.version}.`);
      await new Promise((ok, no) => { const p = spawn(u.file, ["--silent", "--update", ...(show ? ["--show"] : []), ...o.args], { detached: true, stdio: "ignore", cwd: dir }); p.once("spawn", () => { p.unref(); ok(); }); p.once("error", no); });
      setTimeout(() => { applying = false; ready = null; }, 180e3).unref(); // still here? then it didn't work
    } catch (e) { applying = false; ready = null; log(`Couldn't update: ${e.message}`); throw e; }
  }
  // Setup files that are done with.
  function tidy() {
    try {
      for (const f of fs.readdirSync(dir)) { const m = /-([\d.]+)-setup\.exe(\.part)?$/.exec(f); if (m && !newer(m[1], version)) fs.rmSync(path.join(dir, f), { force: true }); }
      if (tried().version && !newer(tried().version, version)) fs.rmSync(memo, { force: true });
    } catch { /* next time */ }
  }
  return {
    start() {
      if (!o.list) return;
      if (tried().version === version) log(`Updated to ${version}.`);
      tidy(); setTimeout(tidy, 40e3); // setup may still be closing
      setTimeout(check, o.first); setInterval(check, o.every);
      timer = setInterval(() => { if (ready && !applying && Date.now() - seen > o.away && !busy()) apply(false).catch(() => {}); }, Math.min(15e3, o.away));
    },
    stop() { clearInterval(timer); }, seen() { seen = Date.now(); }, apply, check,
    // the button: look right now
    async look() { while (checking) await new Promise((r) => setTimeout(r, 200)); await check(); if (trouble) throw new Error(trouble); return { found: !!ready }; },
    state: () => ({ version, update: ready && { version: ready.version, notes: ready.notes, applying } }),
  };
};
module.exports.newer = newer; module.exports.REPO = REPO;
