import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "../server/store.js";
import { SpeechConfiguration } from "../server/speech.js";
import { createApp } from "../server/app.js";
import { KeyPool } from "../server/key-pool.js";
import { digest, hashPassword, secret } from "../server/store.js";
import { randomUUID } from "node:crypto";
import { quotaDay } from "../server/quota.js";
test("speech configuration is encrypted, masked, versioned and fails closed on corruption", () => {
  const db = openStore(":memory:"), master = Buffer.alloc(32, 7), speech = new SpeechConfiguration(db, master);
  assert.equal(speech.status().configured, false);
  assert.equal(speech.save("a".repeat(84), "eastus2").version, 1);
  const row = db.prepare("SELECT encrypted FROM speech_configuration").get() as { encrypted: string };
  assert.ok(!row.encrypted.includes("a".repeat(84)));
  assert.ok(!JSON.stringify(speech.status()).includes("a".repeat(84)));
  assert.equal(speech.issue()?.key, "a".repeat(84));
  assert.equal(speech.save("b".repeat(32), "eastus").version, 2);
  assert.throws(() => speech.save("bad", "eastus"));
  assert.throws(() => speech.save("c".repeat(32), "eastus.attacker.test"));
  db.prepare("UPDATE speech_configuration SET encrypted='corrupt'").run();
  assert.throws(() => speech.issue()); db.close();
});
test("speech admin routes require session and CSRF, audit without secrets, and issue only on compatible login", async () => {
  const db = openStore(":memory:"), master = Buffer.alloc(32, 8), speech = new SpeechConfiguration(db, master), pool = new KeyPool(db, master);
  const time = Date.now(), password = secret(), hash = await hashPassword(password), token = secret(), csrf = secret();
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('s','speech-student',?,'student',?,?)").run(hash, time + 86400_000, time);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,created_at) VALUES('a','speech-admin',?,'admin',?)").run(hash, time);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), "a", digest(csrf), time, time);
  pool.save({ name: "test", apiKey: "sk-" + secret(), workspaceId: "ws-test", capacity: 5 }, time);
  const app = await createApp({ db, keyPool: pool, speech, origin: "https://unit.invalid", now: () => time });
  try {
    assert.equal((await app.inject({ url: "/api/v1/admin/speech" })).statusCode, 401);
    const headers = { cookie: `tc_admin=${token}`, origin: "https://unit.invalid", "x-teacher-cui-admin": "1", "x-csrf-token": csrf };
    const payload = { key: "a".repeat(32), region: "eastus2" };
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/speech", headers: { ...headers, "x-csrf-token": "bad" }, payload })).statusCode, 403);
    const saved = await app.inject({ method: "POST", url: "/api/v1/admin/speech", headers, payload });
    assert.equal(saved.statusCode, 200); assert.ok(!saved.body.includes(payload.key));
    const login = (version: string) => app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "speech-student", password, version, quotaReport: { meterId: randomUUID(), days: [{ day: quotaDay(time), usedMs: 0 }] }, billingReport: { protocol: 1, meterId: randomUUID(), slices: [] } } });
    const old = await login("1.2.5"); assert.equal(old.statusCode, 200); assert.equal(old.json().speechCredential, undefined);
    db.prepare("DELETE FROM sessions").run();
    const current = await login("1.2.6"); assert.equal(current.statusCode, 200); assert.equal(current.json().speechCredential.key, payload.key);
    await app.inject({ url: "/api/v1/admin/speech", headers });
    const logs = JSON.stringify(db.prepare("SELECT * FROM activity_log").all());
    assert.ok(logs.includes("admin_speech_configuration")); assert.ok(!logs.includes(payload.key)); assert.ok(!logs.includes(current.json().token));
  } finally { await app.close(); db.close(); }
});
