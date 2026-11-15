import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createApp } from "./app.js";
import { openStore } from "./store.js";
import { KeyPool, loadPoolMaster } from "./key-pool.js";
import { SpeechConfiguration } from "./speech.js";
import { maintainActivityLog, recordServiceActivity } from "./activity-log.js";
export const dataDirectory = process.platform === "win32" ? "E:/TeacherCuiAuth/data" : "/data";
const db = openStore(resolve(dataDirectory, "authorization.sqlite"));
const master = loadPoolMaster(resolve(dataDirectory, "key-pool.master"), db);
const keyPool = new KeyPool(db, master), speech = new SpeechConfiguration(db, master); master.fill(0);
const app = await createApp({ db, keyPool, speech, origin: "https://zhushou.aiemail.xin", trustedTunnel: true, releaseRoot: resolve(dataDirectory, "releases"), webRoot: fileURLToPath(new URL("../web/", import.meta.url)) });
// Bounded metadata audit; no raw request/body/error logging is enabled.
const maintenance = setInterval(() => {
  const time = Date.now();
  keyPool.releaseIdle(time);
  db.prepare("DELETE FROM takeovers WHERE expires_at<=?").run(time);
  db.prepare("DELETE FROM rate_limits WHERE until_at<=?").run(time);
  db.prepare("DELETE FROM revocations WHERE until_at<=?").run(time);
  db.prepare("DELETE FROM admin_sessions WHERE last_seen<=? OR created_at<=?").run(time - 1800_000, time - 28_800_000);
  db.prepare("DELETE FROM audit WHERE at<?").run(time - 90 * 86400_000);
  maintainActivityLog(db, time);
  db.prepare("DELETE FROM usage_daily WHERE day<?").run(new Date(time - 366 * 86400_000).toISOString().slice(0, 10));
  db.prepare("DELETE FROM quota_meters WHERE day<?").run(Math.floor((time + 8 * 3600_000) / 86400_000) - 90);
}, 60_000);
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, async () => { clearInterval(maintenance); await app.close(); try { recordServiceActivity(db, "service_stopped", Date.now()); } catch { /* No raw errors. */ } db.close(); process.exit(0); });
keyPool.releaseIdle(Date.now());
await app.listen({ host: process.platform === "win32" ? "127.0.0.1" : "0.0.0.0", port: 18460 });
try { maintainActivityLog(db, Date.now()); recordServiceActivity(db, "service_started", Date.now()); } catch { console.warn("Activity log initialization unavailable; check private storage."); }
console.log("Teacher Cui authorization 1.2.6 ready (daily quota, manual cycle billing and optional caption speech).");
