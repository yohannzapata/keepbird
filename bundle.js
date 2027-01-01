/*
 * One chat as one file ("Nora Bell.data"). It's an ordinary zip, so renaming
 * it to .zip opens it as a folder:
 *   Messages.txt   the messages, to read
 *   chat.json      the same messages, for Keepbird
 *   photos/        pictures and stickers, named by date
 *   picture/       the profile picture
 * New things are added at the end, with a new list of contents after them. The
 * old list stays where it was until then, so a power cut in the middle loses
 * nothing: open(file, true) goes back to the last complete list.
 * No dependencies. Big files (over 4 GB) use the zip64 parts of the format.
 */
"use strict";
const fsp = require("fs").promises;
const zlib = require("zlib");
const { promisify } = require("util");
const deflate = promisify(zlib.deflateRaw), inflate = promisify(zlib.inflateRaw);
const MAX32 = 0xffffffff, MAX16 = 0xffff, END = 0x06054b50;
const notOurs = () => new Error("This isn't a chat from Keepbird, or the file is damaged.");

async function readAt(fh, pos, len) {
  const b = Buffer.alloc(len); let got = 0;
  while (got < len) { const r = await fh.read(b, got, len - got, pos + got); if (!r.bytesRead) throw new Error("This file is cut short, so part of it is missing."); got += r.bytesRead; }
  return b;
}
async function writeAt(fh, pos, b) { let n = 0; while (n < b.length) n += (await fh.write(b, n, b.length - n, pos + n)).bytesWritten; return pos + b.length; }
function dosTime(ms) {
  const d = new Date(ms || Date.now()), y = Math.max(1980, d.getFullYear());
  return [(d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1), ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()];
}

// Writes the contents one after the other. Returns where it ended and what was written.
async function putEntries(fh, at, entries, step) {
  const ahead = new Map(), done = [], read = (i) => { const e = entries[i]; if (e && !Buffer.isBuffer(e.data) && !ahead.has(i)) { const r = e.data(); r.catch(() => {}); ahead.set(i, r); } };
  for (const [i, e] of entries.entries()) {
    for (let k = 0; k < 8; k++) read(i + k); // many small files read much faster a few at a time
    const raw = Buffer.isBuffer(e.data) ? e.data : await ahead.get(i); ahead.delete(i);
    const data = e.pack ? await deflate(raw) : raw, name = Buffer.from(e.name, "utf8"), [t, d] = e.when || dosTime(e.ts);
    const x = { name: e.name, flags: 0x800, how: e.pack ? 8 : 0, crc: zlib.crc32(raw), packed: data.length, size: raw.length, at, when: [t, d] }, h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(x.flags, 6); h.writeUInt16LE(x.how, 8); h.writeUInt16LE(t, 10); h.writeUInt16LE(d, 12);
    h.writeUInt32LE(x.crc, 14); h.writeUInt32LE(x.packed, 18); h.writeUInt32LE(x.size, 22); h.writeUInt16LE(name.length, 26);
    at = await writeAt(fh, at, Buffer.concat([h, name])); at = await writeAt(fh, at, data);
    done.push(x); if (step) step(raw.length);
  }
  return { at, done };
}
// The list of contents that ends the file.
async function putList(fh, start, list) {
  const dir = [];
  for (const e of list) {
    const far = e.at >= MAX32, name = Buffer.from(e.name, "utf8"), x = Buffer.alloc(far ? 12 : 0), c = Buffer.alloc(46);
    if (far) { x.writeUInt16LE(1, 0); x.writeUInt16LE(8, 2); x.writeBigUInt64LE(BigInt(e.at), 4); }
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(45, 4); c.writeUInt16LE(far ? 45 : 20, 6); c.writeUInt16LE(e.flags, 8); c.writeUInt16LE(e.how, 10); c.writeUInt16LE(e.when[0], 12); c.writeUInt16LE(e.when[1], 14);
    c.writeUInt32LE(e.crc, 16); c.writeUInt32LE(e.packed, 20); c.writeUInt32LE(e.size, 24); c.writeUInt16LE(name.length, 28); c.writeUInt16LE(x.length, 30); c.writeUInt32LE(far ? MAX32 : e.at, 42);
    dir.push(c, name, x);
  }
  const d = Buffer.concat(dir), n = list.length, out = [d], e = Buffer.alloc(22);
  if (start >= MAX32 || n >= MAX16 || d.length >= MAX32) {
    const z = Buffer.alloc(76);
    z.writeUInt32LE(0x06064b50, 0); z.writeBigUInt64LE(44n, 4); z.writeUInt16LE(45, 12); z.writeUInt16LE(45, 14); z.writeBigUInt64LE(BigInt(n), 24); z.writeBigUInt64LE(BigInt(n), 32); z.writeBigUInt64LE(BigInt(d.length), 40); z.writeBigUInt64LE(BigInt(start), 48);
    z.writeUInt32LE(0x07064b50, 56); z.writeBigUInt64LE(BigInt(start + d.length), 64); z.writeUInt32LE(1, 72);
    out.push(z);
  }
  e.writeUInt32LE(END, 0); e.writeUInt16LE(Math.min(n, MAX16), 8); e.writeUInt16LE(Math.min(n, MAX16), 10); e.writeUInt32LE(Math.min(d.length, MAX32), 12); e.writeUInt32LE(Math.min(start, MAX32), 16);
  out.push(e); await writeAt(fh, start, Buffer.concat(out));
}

// entries: [{ name, ts, pack, data: Buffer | () => Promise<Buffer> }]. Writes next to
// `file` first, and only takes its name once everything is safely on the disk.
async function write(file, entries, step) {
  const part = file + ".part", fh = await fsp.open(part, "w");
  try { const r = await putEntries(fh, 0, entries, step); await putList(fh, r.at, r.done); await fh.sync(); await fh.close(); await fsp.rename(part, file); }
  catch (x) { await fh.close().catch(() => {}); await fsp.rm(part, { force: true }).catch(() => {}); throw x; }
}
// Adds entries to a file that open() read (as z). Same names and `drop` are left out of the new list.
async function append(file, z, entries, drop = [], step) {
  const fh = await fsp.open(file, "r+"), out = new Set([...drop, ...entries.map((e) => e.name)]);
  try { await fh.truncate(z.end); const r = await putEntries(fh, z.end, entries, step); await fh.sync(); await putList(fh, r.at, [...z.list.values()].filter((e) => !out.has(e.name)).concat(r.done)); await fh.sync(); }
  catch (x) { await fh.truncate(z.end).catch(() => {}); throw x; } finally { await fh.close().catch(() => {}); }
}

async function readEntry(fh, e, max) {
  const damaged = () => new Error(`This file is damaged (${e.name.split("/").pop()}).`);
  if (e.flags & 1) throw new Error("This zip has a password. Take the password off first.");
  if (e.size > max || e.packed > max + 1e6 || (e.how !== 0 && e.how !== 8)) throw damaged();
  const h = await readAt(fh, e.at, 30); if (h.readUInt32LE(0) !== 0x04034b50) throw damaged();
  let b = await readAt(fh, e.at + 30 + h.readUInt16LE(26) + h.readUInt16LE(28), e.packed);
  if (e.how === 8) try { b = await inflate(b, { maxOutputLength: Math.max(1, e.size) }); } catch { throw damaged(); }
  if (b.length !== e.size || zlib.crc32(b) !== e.crc) throw damaged();
  return b;
}
// One thing out of a file, without keeping the file open (so it can be moved any time).
async function readOne(file, e, max = 200e6) { const fh = await fsp.open(file, "r"); try { return await readEntry(fh, e, max); } finally { await fh.close(); } }

// The list of contents whose end mark is at `pos`.
async function readList(fh, size, pos, strict) {
  const e = await readAt(fh, pos, 22); let count = e.readUInt16LE(10), len = e.readUInt32LE(12), start = e.readUInt32LE(16), until = pos;
  if (pos >= 20) {
    const l = await readAt(fh, pos - 20, 20);
    if (l.readUInt32LE(0) === 0x07064b50) {
      until = Number(l.readBigUInt64LE(8)); const z = await readAt(fh, until, 56); if (z.readUInt32LE(0) !== 0x06064b50) throw notOurs();
      count = Number(z.readBigUInt64LE(32)); len = Number(z.readBigUInt64LE(40)); start = Number(z.readBigUInt64LE(48));
    }
  }
  if (start + len > size || len > 200e6 || (strict && start + len !== until)) throw notOurs();
  const d = await readAt(fh, start, len), list = new Map();
  for (let p = 0, k = 0; k < count; k++) {
    if (p + 46 > d.length || d.readUInt32LE(p) !== 0x02014b50) throw notOurs();
    const nl = d.readUInt16LE(p + 28), xl = d.readUInt16LE(p + 30), cl = d.readUInt16LE(p + 32);
    const name = d.toString("utf8", p + 46, p + 46 + nl).replace(/\\/g, "/");
    const x = { name, flags: d.readUInt16LE(p + 8), how: d.readUInt16LE(p + 10), when: [d.readUInt16LE(p + 12), d.readUInt16LE(p + 14)], crc: d.readUInt32LE(p + 16), packed: d.readUInt32LE(p + 20), size: d.readUInt32LE(p + 24), at: d.readUInt32LE(p + 42) };
    for (let q = p + 46 + nl, end = q + xl; q + 4 <= end;) {
      const id = d.readUInt16LE(q), l = d.readUInt16LE(q + 2);
      if (id === 1) { let y = q + 4; for (const f of ["size", "packed", "at"]) if (x[f] === MAX32 && y + 8 <= q + 4 + l) { x[f] = Number(d.readBigUInt64LE(y)); y += 8; } }
      q += 4 + l;
    }
    if (!name.endsWith("/")) list.set(name, x);
    p += 46 + nl + xl + cl;
  }
  return { list, end: pos + 22 + e.readUInt16LE(20), dirSize: len };
}

// Opens one (also one that was unpacked and zipped again by Windows).
// Returns { names, list, end, size, get(name, max), close() }; get() checks the contents.
async function open(file, repair) {
  const fh = await fsp.open(file, "r");
  try {
    const size = (await fh.stat()).size; if (size < 22) throw notOurs();
    let r = null;
    { const n = Math.min(size, 22 + MAX16), tail = await readAt(fh, size - n, n);
      let i = n - 22; while (i >= 0 && !(tail.readUInt32LE(i) === END && i + 22 + tail.readUInt16LE(i + 20) <= n)) i--;
      if (i >= 0) try { r = await readList(fh, size, size - n + i, repair); } catch (x) { if (!repair) throw x; } }
    if (!r && repair) { // look back for the last complete list
      const mark = Buffer.from([0x50, 0x4b, 5, 6]), CH = 4 << 20;
      for (let hi = size; hi > 22 && !r; hi -= CH) {
        const lo = Math.max(0, hi - CH), b = await readAt(fh, lo, Math.min(size, hi + 21) - lo);
        for (let i = b.length; !r && (i = b.lastIndexOf(mark, i - 1)) >= 0;) { if (lo + i + 22 <= size) try { r = await readList(fh, size, lo + i, true); } catch { /* not it */ } if (i === 0) break; }
      }
    }
    if (!r) throw notOurs();
    return { ...r, size, names: [...r.list.keys()], sizeOf: (name) => r.list.get(name).size, close: () => fh.close(), get: (name, max) => readEntry(fh, r.list.get(name), max) };
  } catch (x) { await fh.close(); throw x; }
}
module.exports = { write, append, open, readOne };
