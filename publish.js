/*
 * Puts a new version of Keepbird on GitHub. The installed apps find it by themselves.
 *   node publish.js 2.4 "What's new"
 *   add --dry to only build and sign it, without putting anything online
 * It commits the new version number, uploads the setup file as a release, then updates the signed
 * list (updates.json) that the installed apps read. Commit your other changes first.
 * The key that signs updates is kept outside this folder. Keep it private and keep a copy:
 * without it, installed apps can't get updates any more.
 */
"use strict";
const fs = require("fs"), path = require("path"), crypto = require("crypto"), { execFileSync } = require("child_process");
const ROOT = __dirname, KEY = path.join(ROOT, "..", "update-key.pem"), app = "keepbird", dry = process.argv.includes("--dry"), [version, notes = ""] = process.argv.slice(2).filter((a) => a !== "--dry");
const A = { name: "Keepbird", js: "keepbird.js" };
const stop = (m) => { console.error("Stopped: " + m); process.exit(1); };
if (!/^\d+\.\d+$/.test(version || "")) stop('use it like: node publish.js 2.4 "What\'s new"');
if (!fs.existsSync(KEY)) stop("the update key isn't at " + KEY);
const { REPO, newer } = require(path.join(ROOT, "updater.js"));
const git = (...a) => execFileSync("git", a, { cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const gh = (...a) => execFileSync("gh", a, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1e8 });

// what's online now
let old = { apps: {} };
const LIST = path.join(ROOT, "updates.json");
if (!dry) {
  let info; try { info = JSON.parse(gh("api", "repos/" + REPO)); } catch { stop(`GitHub can't open ${REPO}. Are you online and signed in (gh auth login)?`); }
  if (info.private) stop(`${REPO} is private, so the apps can't see updates. It has to be public.`);
  try { git("pull", "--ff-only"); } catch (e) { stop("the copy on GitHub has changes this folder doesn't. Sort that out first.\n" + e.stderr); }
  if (git("status", "--porcelain")) stop("there are changes that aren't committed yet. Commit them first:\n" + git("status", "--short"));
}
if (fs.existsSync(LIST)) old = JSON.parse(JSON.parse(fs.readFileSync(LIST, "utf8")).payload);
if (old.apps[app] && !newer(version, old.apps[app].version)) stop(`version ${old.apps[app].version} is already online. Use a higher number.`);

// the number goes in the app and in its setup, then build
const edit = (file, pairs) => { let s = fs.readFileSync(file, "utf8"); for (const [re, to] of pairs) { if (!re.test(s)) stop("couldn't set the version in " + file); s = s.replace(re, to); } fs.writeFileSync(file, s); };
edit(path.join(ROOT, A.js), [[/const VERSION = "[\d.]+"/, `const VERSION = "${version}"`]]);
edit(path.join(ROOT, "app", "Setup.cs"), [[/([ ,]Version = )"[\d.]+"/, `$1"${version}"`], [/AssemblyVersion\("[\d.]+"\)/, `AssemblyVersion("${version}.0.0")`]]);
const exe = path.join(ROOT, `${A.name} Setup.exe`), t0 = Date.now() - 2000;
console.log(`Building ${A.name} ${version}…`);
try { execFileSync("cmd", ["/c", "app\\build.cmd"], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"] }); } catch (e) { stop("it doesn't build.\n" + e.stdout + e.stderr); }
if (!fs.existsSync(exe) || fs.statSync(exe).mtimeMs < t0) stop("the build made no setup file.");

const bytes = fs.readFileSync(exe), tag = `v${version}`, asset = `${A.name}-Setup.exe`;
old.apps[app] = { version, url: `https://github.com/${REPO}/releases/download/${tag}/${asset}`, size: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex"), notes };
const payload = JSON.stringify(old), list = JSON.stringify({ payload, sig: crypto.sign(null, Buffer.from(payload), fs.readFileSync(KEY)).toString("base64") }, null, 1) + "\n";
if (dry) { fs.writeFileSync(path.join(__dirname, "updates.test.json"), list); console.log("Built and signed. Nothing was put online."); process.exit(); }

// the setup file first, the list last: apps never hear of a file that isn't there
const README = path.join(ROOT, "README.md"), page = fs.readFileSync(README, "utf8");
fs.writeFileSync(README, page.replace(new RegExp(`releases/download/v[\\d.]+/`, "g"), `releases/download/${tag}/`));
if (git("status", "--porcelain")) git("commit", "-am", `${A.name} ${version}`);
git("push");
const tmp = path.join(require("os").tmpdir(), asset); fs.copyFileSync(exe, tmp);
try { gh("release", "create", tag, tmp, "--repo", REPO, "--target", git("rev-parse", "HEAD"), "--title", `${A.name} ${version}`, "--notes", notes || `${A.name} ${version}`); } catch (e) { stop("the upload didn't work. " + (e.stderr || e.message)); } finally { fs.rmSync(tmp, { force: true }); }
fs.writeFileSync(LIST, list); git("add", "updates.json"); git("commit", "-m", `Send ${A.name} ${version} to installed apps`); git("push");
console.log(`${A.name} ${version} is online. Installed apps update within about 6 hours, or right after they start.`);
