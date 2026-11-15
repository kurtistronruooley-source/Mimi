import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { Store } from "./store.js";

export type PublishedRelease = { version: string; sha256: string; bytes: number; replaced: boolean };

/**
 * Publish an installer with a durable, same-version replacement path.
 *
 * The old installer is retained as a timestamped .previous file. The new
 * installer is first written and flushed to a private temporary file, then
 * swapped into place. SQLite metadata is updated only after the file swap;
 * failures restore the old file and leave its metadata untouched.
 */
export function publishRelease(db: Store, releaseRoot: string, version: string, bytes: Buffer, createdAt: number, sha256: string): PublishedRelease {
  mkdirSync(releaseRoot, { recursive: true, mode: 0o700 });
  const target = resolve(releaseRoot, `TeacherCui-Translate_${version}_x64-setup.exe`);
  const existing = db.prepare("SELECT version,sha256,bytes,created_at FROM releases WHERE version=?").get(version) as { version: string; sha256: string; bytes: number; created_at: number } | undefined;
  const targetExists = existsSync(target);
  if (existing && !targetExists) throw new Error("release_file_missing");
  if (!existing && targetExists) throw new Error("release_file_orphaned");

  const id = `${process.pid}-${randomUUID()}`;
  const temporary = `${target}.incoming-${id}`;
  const displaced = existing ? `${target}.swap-old-${id}` : "";
  const previous = existing ? `${target}.${new Date(createdAt).toISOString().replace(/[:.]/g, "-")}.${randomUUID().slice(0, 8)}.previous` : "";
  let tempOpen = false;
  let swapped = false;
  let committed = false;
  try {
    const fd = openSync(temporary, "wx", 0o600); tempOpen = true;
    try { writeSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); tempOpen = false; }
    if (existing) {
      copyFileSync(target, previous);
      renameSync(target, displaced);
    }
    renameSync(temporary, target); swapped = true;
    db.transaction(() => {
      if (existing) db.prepare("UPDATE releases SET sha256=?,bytes=?,created_at=? WHERE version=?").run(sha256, bytes.length, createdAt, version);
      else db.prepare("INSERT INTO releases VALUES(?,?,?,?)").run(version, sha256, bytes.length, createdAt);
      // Establish a baseline only; never override an administrator's policy.
      db.prepare("INSERT OR IGNORE INTO release_policy VALUES(1,?,?)").run(version, version);
    }).immediate();
    committed = true;
    if (displaced) { try { unlinkSync(displaced); } catch { /* the .previous backup remains recoverable */ } }
    return { version, sha256, bytes: bytes.length, replaced: !!existing };
  } catch (error) {
    if (committed) throw error;
    if (tempOpen || existsSync(temporary)) { try { unlinkSync(temporary); } catch { /* preserve the original failure */ } }
    if (swapped) { try { unlinkSync(target); } catch { /* restore below */ } }
    if (displaced && existsSync(displaced)) { try { renameSync(displaced, target); } catch { /* operator must restore from .previous */ } }
    throw error;
  }
}
