import { resolve } from "node:path";
import { existsSync, writeFileSync, copyFileSync, constants, chmodSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { digest, openStore, secret } from "./store.js";
import { KeyPool, loadPoolMaster } from "./key-pool.js";
import { SpeechConfiguration } from "./speech.js";
import { raiseUntouchedDefaultQuota, resetDailyAccountsTo60 } from "./quota.js";
import { publishRelease } from "./release.js";
const directory = process.platform === "win32" ? "E:/TeacherCuiAuth/data" : "/data";
const db = openStore(resolve(directory, "authorization.sqlite"));
const command = process.argv[2];
if (command === "bootstrap") {
  if (db.prepare("SELECT 1 FROM accounts WHERE role='admin'").get()) throw new Error("Administrator already initialized; bootstrap refused.");
  const path = resolve(directory, "operator-setup.json");
  if (existsSync(path)) throw new Error("Private bootstrap file exists; inspect it locally before requesting another code.");
  const code = secret(), expiresAt = Date.now() + 86400_000;
  db.prepare("INSERT OR REPLACE INTO bootstrap VALUES(1,?,?)").run(digest(code), expiresAt);
  writeFileSync(path, JSON.stringify({ setupUrl: "https://zhushou.aiemail.xin/admin/#setup", code, expiresAt }, null, 2), { mode: 0o600, flag: "wx" });
  console.log("One-use administrator setup code saved to the private operator-setup.json. Valid for 24 hours; never share it.");
} else if (command === "backup") {
  const target = resolve(directory, `authorization-backup-${new Date().toISOString().replace(/[:.]/g, "-")}.sqlite`);
  await db.backup(target);
  const master = resolve(directory, "key-pool.master");
  if (existsSync(master)) {
    copyFileSync(master, `${target}.master`, constants.COPYFILE_EXCL);
    chmodSync(`${target}.master`, 0o600);
  }
  console.log("Consistent SQLite backup created; existing Key-pool master copied separately inside the private data directory.");
} else if (command === "pool-import-stdin") {
  // Operator-only bounded pipe. Never accept credentials as argv or environment.
  let input = "";
  for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 16_384) throw new Error("Input too large"); }
  let items: unknown;
  try { items = JSON.parse(input); } catch { throw new Error("Invalid private import input"); }
  input = "";
  if (!Array.isArray(items) || items.length < 1 || items.length > 10) throw new Error("Expected one to ten paired configurations");
  const master = loadPoolMaster(resolve(directory, "key-pool.master"), db);
  const pool = new KeyPool(db, master); master.fill(0);
  let added = 0, skipped = 0;
  db.transaction(() => {
    for (const item of items) {
      try { pool.save({ name: item.name, provider: item.provider, apiKey: item.apiKey, workspaceId: item.workspaceId, capacity: 5, enabled: true }, Date.now()); added++; }
      catch (error) { if (error instanceof Error && error.message === "duplicate_key") skipped++; else throw new Error("Paired configuration import failed"); }
    }
  }).immediate();
  console.log(JSON.stringify({ added, duplicateSkipped: skipped, total: pool.list(Date.now()).length }));
} else if (command === "speech-import-stdin") {
  let input = "";
  for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 4096) throw new Error("Input too large"); }
  let item: { key: unknown; region: unknown };
  try { item = JSON.parse(input); } catch { throw new Error("Invalid private import input"); }
  input = "";
  const master = loadPoolMaster(resolve(directory, "key-pool.master"), db);
  const speech = new SpeechConfiguration(db, master); master.fill(0);
  const status = speech.save(item.key, item.region);
  console.log(JSON.stringify({ configured: status.configured, region: status.region, version: status.version }));
} else if (command === "quota-all-daily-60") {
  console.log(JSON.stringify(resetDailyAccountsTo60(db, Date.now())));
} else if (command === "quota-default-90") {
  console.log(JSON.stringify(raiseUntouchedDefaultQuota(db, Date.now())));
} else if (command === "publish") {
  const [version, source] = process.argv.slice(3);
  if (!version || !/^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(\.(0|[1-9]\d{0,3}))?$/.test(version) || !source) throw new Error("Usage: publish VERSION INSTALLER_PATH");
  const bytes = await readFile(resolve(source));
  if (bytes.length < 1024 || bytes.length > 64 * 1024 * 1024 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) throw new Error("Expected Windows EXE installer, 1KiB to 64MiB.");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const published = publishRelease(db, resolve(directory, "releases"), version, bytes, Date.now(), sha256);
  console.log(`${published.replaced ? "Replaced" : "Published"} ${version}: ${bytes.length} bytes, SHA-256 ${sha256}. Existing update policy preserved.`);
} else { throw new Error("Usage: operator.js bootstrap | backup | pool-import-stdin | quota-default-90 | publish VERSION INSTALLER_PATH"); }
db.close();
