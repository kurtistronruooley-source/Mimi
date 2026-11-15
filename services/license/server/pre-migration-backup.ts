// Deliberately does not import openStore: backup must precede all migrations.
import Database from "better-sqlite3";
import { constants, copyFileSync, existsSync, chmodSync } from "node:fs";
const root = process.platform === "win32" ? "E:/TeacherCuiAuth/data" : "/data";
const source = `${root}/authorization.sqlite`;
if (existsSync(source)) {
  const db = new Database(source, { readonly: true, fileMustExist: true });
  try {
    const target = `${root}/authorization-pre-billing-${new Date().toISOString().replace(/[:.]/g,"-")}.sqlite`;
    const master = `${root}/key-pool.master`;
    const hasPool = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_keys'").get() && db.prepare("SELECT 1 FROM provider_keys LIMIT 1").get();
    const hasSpeech = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='speech_configuration'").get() && db.prepare("SELECT 1 FROM speech_configuration LIMIT 1").get();
    if ((hasPool || hasSpeech) && !existsSync(master)) throw new Error("Paired credential backup unavailable; deployment stopped");
    await db.backup(target); chmodSync(target,0o600);
    if (existsSync(master)) { copyFileSync(master,`${target}.master`,constants.COPYFILE_EXCL); chmodSync(`${target}.master`,0o600); }
    console.log("Pre-migration SQLite backup and matching Key-pool master saved privately.");
  } finally { db.close(); }
} else { console.log("Fresh installation: no existing database to migrate."); }
