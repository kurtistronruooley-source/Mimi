import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.js";
import { KeyPool, loadPoolMaster } from "../server/key-pool.js";
import { classifyAlibabaError, KEY_HEALTH_MIN_RECHECK_MS, runKeyHealthCheck, runNextKeyHealthCheck, type KeyHealthProbe } from "../server/key-health.js";
import { digest, hashPassword, openStore, secret } from "../server/store.js";

async function fixture() {
  const db = openStore(":memory:"), master = randomBytes(32), pool = new KeyPool(db, master);
  let time = Date.now();
  const password = secret(), hash = await hashPassword(password), token = secret(), csrf = secret();
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('admin','administrator',?,'admin',NULL,?)").run(hash, time);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), "admin", digest(csrf), time, time);
  for (let n = 0; n < 12; n++) db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES(?,?,?,'student',?,?)").run(`u${n}`, `user${n}`, hash, time + 86400_000, time);
  const app = await createApp({ db, keyPool: pool, origin: "https://unit.invalid", now: () => time });
  const headers = { origin: "https://unit.invalid", "x-teacher-cui-admin": "1", cookie: `tc_admin=${token}`, "x-csrf-token": csrf };
  const firstKey = "sk-" + secret(), workspaceId = "ws-regression";
  const add = (apiKey = firstKey, capacity = 5) => pool.save({ name: "Unit key", apiKey, workspaceId, capacity }, time);
  const login = (n: number) => app.inject({ method: "POST", url: "/api/v1/login", payload: { username: `user${n}`, password, version: "1.2.0" } });
  const post = (path: string, body: unknown, auth: string) => app.inject({ method: "POST", url: `/api/v1/${path}`, headers: { authorization: `Bearer ${auth}` }, payload: body });
  return { db, app, pool, master, headers, firstKey, workspaceId, add, login, post, now: () => time, advance: (ms: number) => { time += ms; }, async close() { await app.close(); db.close(); master.fill(0); } };
}
test("six racing logins allocate exactly five; short offline presence keeps reservation", async () => {
  const f = await fixture(); try {
    f.add();
    const attempts = await Promise.all(Array.from({ length: 6 }, (_, n) => f.login(n)));
    const successes = attempts.filter(value => value.statusCode === 200);
    assert.equal(successes.length, 5); assert.equal(attempts.filter(value => value.json().code === "key_capacity_exhausted").length, 1);
    for (const response of successes) { assert.equal(response.json().credential.apiKey, f.firstKey); assert.equal(response.json().credential.workspaceId, f.workspaceId); }
    const token = successes[0].json().token;
    const heartbeat = await f.post("heartbeat", { translating: true, audioSources: "both" }, token);
    assert.equal(heartbeat.statusCode, 200); assert.equal(heartbeat.json().credential, undefined);
    f.advance(310_000);
    assert.equal(f.pool.list(f.now())[0].online, 0); assert.equal(f.pool.list(f.now())[0].occupied, 5);
    assert.equal((await f.login(7)).json().code, "key_capacity_exhausted");
    assert.equal((await f.post("heartbeat", {}, token)).statusCode, 200);
    await f.post("logout", {}, token);
    assert.equal(f.pool.list(f.now())[0].occupied, 4);
    assert.equal((await f.login(7)).statusCode, 200);
  } finally { await f.close(); }
});

test("idle leases release strictly after thirty minutes; late tokens cannot revive and legacy sessions survive", async () => {
  const f = await fixture(); try {
    f.add(f.firstKey, 1);
    const token = (await f.login(0)).json().token;
    f.db.prepare("INSERT INTO sessions(token_hash,user_id,last_seen,created_at,ip,version) VALUES(?,'u11',?,?,'127.0.0.1','1.1.0')").run(digest(secret()), f.now(), f.now());
    f.advance(1800_000);
    assert.equal(f.pool.releaseIdle(f.now()), 0);
    f.advance(1);
    const results = await Promise.all([f.login(1), f.login(2)]);
    assert.equal(results.filter(row => row.statusCode === 200).length, 1);
    assert.equal(f.pool.list(f.now())[0].occupied, 1);
    assert.equal((await f.post("heartbeat", { translating: true, audioSources: "both" }, token)).json().code, "invalid_session");
    assert.equal(f.pool.releaseIdle(f.now()), 0);
    assert.ok(f.db.prepare("SELECT 1 FROM sessions WHERE user_id='u11'").get());
    const events = f.db.prepare("SELECT * FROM activity_log WHERE action='key_idle_released'").all();
    assert.equal(events.length, 1);
    for (const value of [token, digest(token), f.firstKey, f.workspaceId]) assert.ok(!JSON.stringify(events).includes(value));
  } finally { await f.close(); }
});

test("valid heartbeats retain a paused reservation beyond thirty minutes", async () => {
  const f = await fixture(); try {
    f.add(f.firstKey, 1);
    const token = (await f.login(0)).json().token;
    for (let n = 0; n < 3; n++) {
      f.advance(1200_000);
      assert.equal((await f.post("heartbeat", { translating: false, audioSources: "both" }, token)).statusCode, 200);
    }
    assert.equal(f.pool.list(f.now())[0].occupied, 1);
    assert.equal((await f.login(1)).json().code, "key_capacity_exhausted");
  } finally { await f.close(); }
});
test("two keys balance reservations, replace is versioned and failed takeover retains old session", async () => {
  const f = await fixture(); try {
    const first = f.add(), second = f.add("sk-" + secret());
    for (let n = 0; n < 10; n++) assert.equal((await f.login(n)).statusCode, 200);
    assert.deepEqual(f.pool.list(f.now()).map(value => value.occupied), [5, 5]);
    const old = f.db.prepare("SELECT token_hash FROM sessions WHERE user_id='u0'").get() as { token_hash: string };
    const pending = await f.login(0); assert.equal(pending.statusCode, 409);
    for (const id of [first, second]) f.pool.save({ id, name: "Paused", capacity: 5, enabled: false }, f.now());
    const failed = await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: pending.json().challenge } });
    assert.equal(failed.json().code, "key_capacity_exhausted");
    assert.ok(f.db.prepare("SELECT 1 FROM sessions WHERE token_hash=?").get(old.token_hash));
    const replacement = "sk-" + secret();
    f.pool.save({ id: first, name: "New version", capacity: 5, apiKey: replacement, workspaceId: f.workspaceId, enabled: true }, f.now());
    f.pool.save({ id: second, name: "New version", capacity: 5, apiKey: "sk-" + secret(), workspaceId: f.workspaceId, enabled: true }, f.now());
    const taken = await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: pending.json().challenge } });
    assert.equal(taken.statusCode, 200); assert.equal(taken.json().credential.version, 2);
    assert.equal(f.db.prepare("SELECT 1 FROM sessions WHERE token_hash=?").get(old.token_hash), undefined);
    assert.equal(f.pool.list(f.now()).reduce((sum, value) => sum + value.occupied, 0), 10);
    assert.ok(f.db.prepare("SELECT 1 FROM key_leases WHERE version=1").get());
  } finally { await f.close(); }
});
test("admin key routes require CSRF, pair secrets, reject duplicates and never list plaintext", async () => {
  const f = await fixture(); try {
    const payload = { name: "Private key", apiKey: f.firstKey, workspaceId: f.workspaceId, capacity: 5 };
    assert.equal((await f.app.inject({ url: "/api/v1/admin/keys" })).statusCode, 401);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/keys", headers: { ...f.headers, "x-csrf-token": "bad" }, payload })).statusCode, 403);
    const added = await f.app.inject({ method: "POST", url: "/api/v1/admin/keys", headers: f.headers, payload }); assert.equal(added.statusCode, 201);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/keys", headers: f.headers, payload })).json().code, "duplicate_key");
    const id = added.json().id;
    assert.equal((await f.app.inject({ method: "POST", url: `/api/v1/admin/keys/${id}`, headers: f.headers, payload: { action: "save", name: "Replace", capacity: 5, apiKey: "sk-" + secret() } })).json().code, "invalid_key_configuration");
    const token = (await f.login(0)).json().token;
    const list = await f.app.inject({ url: "/api/v1/admin/keys", headers: f.headers });
    for (const privateValue of [f.firstKey, f.workspaceId, token]) assert.ok(!list.body.includes(privateValue));
    const hint = list.json().keys[0];
    assert.ok(hint.keyMask.startsWith(f.firstKey.slice(0, 10)));
    assert.ok(hint.keyMask.endsWith(f.firstKey.slice(-4)));
    assert.ok(hint.workspaceMask.includes("••••••••"));
    assert.ok(hint.workspaceMask.endsWith(f.workspaceId.slice(-4)));
    const encrypted = JSON.stringify(f.db.prepare("SELECT * FROM provider_keys").all());
    assert.ok(!encrypted.includes(f.firstKey)); assert.ok(!encrypted.includes(f.workspaceId));
    const remove = () => f.app.inject({ method: "POST", url: `/api/v1/admin/keys/${id}`, headers: f.headers, payload: { action: "delete" } });
    assert.equal((await remove()).json().code, "key_occupied");
    const released = await f.app.inject({ method: "POST", url: `/api/v1/admin/keys/${id}`, headers: f.headers, payload: { action: "release", accountId: "u0" } });
    assert.equal(released.statusCode, 200); assert.equal((await f.post("heartbeat", {}, token)).statusCode, 401);
    assert.equal((await remove()).statusCode, 200);
  } finally { await f.close(); }
});
test("corrupted ciphertext and wrong master fail closed without issuing a session", async () => {
  const f = await fixture(); try {
    const id = f.add();
    assert.throws(() => new KeyPool(f.db, randomBytes(32)).select("u0", f.now()), /key_store_unavailable/);
    f.db.prepare("UPDATE provider_keys SET encrypted='damaged' WHERE id=?").run(id);
    assert.equal(f.pool.list(f.now())[0].keyMask, "不可读取");
    assert.equal((await f.login(0)).json().code, "key_store_unavailable");
    assert.equal((f.db.prepare("SELECT count(*) n FROM sessions").get() as { n: number }).n, 0);
  } finally { await f.close(); }
});

test("short identifiers remain concealed and replacement updates both admin hints", async () => {
  const f = await fixture(); try {
    const id = f.pool.save({ name: "Short", apiKey: "sk-12345678", workspaceId: "ws-a", capacity: 5 }, f.now());
    const first = f.pool.list(f.now())[0];
    assert.equal(first.workspaceMask, "••••••••");
    assert.ok(!first.keyMask.includes("12345678"));
    const apiKey = "sk-replacement-1234567890", workspaceId = "ws-replacement-1234567890";
    f.pool.save({ id, name: "Short", apiKey, workspaceId, capacity: 5 }, f.now());
    const second = f.pool.list(f.now())[0];
    assert.equal(second.version, 2);
    assert.equal(second.keyMask, "sk-replace••••••••7890");
    assert.equal(second.workspaceMask, "ws-rep••••••••7890");
  } finally { await f.close(); }
});
test("expired occupancy is released and renewal cannot resurrect a reservation over capacity", async () => {
  const f = await fixture(); try {
    f.add(f.firstKey, 1);
    f.db.prepare("UPDATE accounts SET expires_at=? WHERE id='u0'").run(f.now() + 1000);
    const oldToken = (await f.login(0)).json().token;
    f.advance(2000);
    assert.equal((await f.login(1)).statusCode, 200);
    const renew = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/u0", headers: f.headers, payload: { action: "expiry", expiresAt: f.now() + 86400_000 } });
    assert.equal(renew.statusCode, 200);
    assert.equal((await f.post("heartbeat", {}, oldToken)).statusCode, 401);
    assert.equal(f.pool.list(f.now())[0].occupied, 1);
    assert.equal((await f.login(0)).json().code, "key_capacity_exhausted");
  } finally { await f.close(); }
});
test("master survives restart; missing master must not regenerate when keys exist", () => {
  const dir = mkdtempSync(join(tmpdir(), "tc-master-")), db = openStore(join(dir, "store.sqlite")), path = join(dir, "master");
  try {
    const first = loadPoolMaster(path, db); assert.deepEqual(loadPoolMaster(path, db), first);
    new KeyPool(db, first).save({ name: "Key", apiKey: "sk-" + secret(), workspaceId: "ws-unit", capacity: 5 }, Date.now());
    unlinkSync(path); assert.throws(() => loadPoolMaster(path, db), /key_store_unavailable/);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("quota-exhausted key auto-disables after confirmation, evicts active leases, and re-login gets healthy key", async () => {
  const f = await fixture(); try {
    const backupKey = "sk-" + secret();
    const badId = f.add(f.firstKey, 5);
    const goodId = f.add(backupKey, 5);
    // Force user 0 onto the bad key by temporarily disabling the backup key.
    f.pool.save({ id: goodId, name: "Backup", capacity: 5, enabled: false }, f.now());
    const login0 = await f.login(0);
    assert.equal(login0.statusCode, 200);
    assert.equal(login0.json().credential.keyId, badId);
    const token0 = login0.json().token;
    f.pool.save({ id: goodId, name: "Backup", capacity: 5, enabled: true }, f.now());

    const probe: KeyHealthProbe = async (cred) =>
      cred.keyId === badId ? { status: "exhausted", code: "quota_exhausted" } : { status: "healthy" };
    const summary = await runKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 });
    assert.equal(summary.checked, 2);
    assert.equal(summary.healthy, 1);
    assert.equal(summary.disabled, 1);
    assert.equal(summary.evicted, 1);

    const listed = f.pool.list(f.now());
    const bad = listed.find(k => k.id === badId)!;
    const good = listed.find(k => k.id === goodId)!;
    assert.equal(bad.enabled, false);
    assert.equal(bad.healthStatus, "exhausted");
    assert.equal(bad.healthError, "quota_exhausted");
    assert.equal(bad.occupied, 0);
    assert.equal(good.enabled, true);
    assert.equal(good.healthStatus, "healthy");

    // Evicted client gets invalid_session on next heartbeat, then re-login allocates the healthy backup key.
    const hb = await f.post("heartbeat", { translating: true, audioSources: "system" }, token0);
    assert.equal(hb.statusCode, 401);
    assert.equal(hb.json().code, "invalid_session");
    const relogin = await f.login(0);
    assert.equal(relogin.statusCode, 200);
    assert.equal(relogin.json().credential.keyId, goodId);

    // Activity logs record quarantine/eviction without leaking secrets.
    const logs = f.db.prepare("SELECT * FROM activity_log WHERE action IN ('key_auto_disabled','key_quota_evicted')").all();
    assert.equal(logs.length, 2);
    for (const secretValue of [f.firstKey, backupKey, f.workspaceId, token0]) {
      assert.ok(!JSON.stringify(logs).includes(secretValue));
    }
  } finally { await f.close(); }
});

test("transient errors or single glitch never disable keys or evict online users; version guard protects replaced keys", async () => {
  const f = await fixture(); try {
    const id = f.add(f.firstKey, 5);
    const token0 = (await f.login(0)).json().token;
    let calls = 0;
    // First probe looks fatal, confirmation probe recovers -> must stay enabled.
    const flaky: KeyHealthProbe = async () => (++calls === 1 ? { status: "exhausted", code: "arrearage" } : { status: "healthy" });
    const s1 = await runKeyHealthCheck(f.pool, { probe: flaky, now: f.now, confirmDelayMs: 0 });
    assert.equal(s1.disabled, 0); assert.equal(s1.healthy, 1);
    assert.equal(f.pool.list(f.now())[0].enabled, true);
    assert.equal((await f.post("heartbeat", {}, token0)).statusCode, 200);

    // Transient 429/5xx records warning only, never disables.
    const transient: KeyHealthProbe = async () => classifyAlibabaError(429, "Throttling");
    const s2 = await runKeyHealthCheck(f.pool, { probe: transient, now: f.now, confirmDelayMs: 0 });
    assert.equal(s2.warnings, 1); assert.equal(s2.disabled, 0);
    assert.equal(f.pool.list(f.now())[0].healthStatus, "warning");
    assert.equal(f.pool.list(f.now())[0].enabled, true);

    // Admin replaces key while probe is in flight -> stale quarantine must not disable new version.
    const replaced: KeyHealthProbe = async () => {
      if (f.pool.list(f.now())[0].version === 1) {
        f.pool.save({ id, name: "Replaced", apiKey: "sk-" + secret(), workspaceId: f.workspaceId, capacity: 5, enabled: true }, f.now());
      }
      return { status: "invalid", code: "invalid_api_key" };
    };
    const s3 = await runKeyHealthCheck(f.pool, { probe: replaced, now: f.now, confirmDelayMs: 0 });
    assert.equal(s3.disabled, 0);
    assert.equal(f.pool.list(f.now())[0].enabled, true);
    assert.equal(f.pool.list(f.now())[0].version, 2);
  } finally { await f.close(); }
});

test("different permanent rejections do not confirm quarantine or evict a session", async () => {
  const f = await fixture(); try {
    f.add(f.firstKey, 5);
    const token = (await f.login(0)).json().token;
    let calls = 0;
    const probe: KeyHealthProbe = async () => ++calls === 1
      ? { status: "exhausted", code: "quota_exhausted" }
      : { status: "invalid", code: "permission_denied" };
    const result = await runKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 });
    assert.equal(calls, 2);
    assert.equal(result.disabled, 0);
    assert.equal(result.evicted, 0);
    assert.equal(result.warnings, 1);
    assert.equal(f.pool.list(f.now())[0].enabled, true);
    assert.equal((await f.post("heartbeat", {}, token)).statusCode, 200);
  } finally { await f.close(); }
});

test("admin manual key health check route enforces CSRF and updates status", async () => {
  const db = openStore(":memory:"), master = randomBytes(32), pool = new KeyPool(db, master);
  const time = Date.now(), password = secret(), hash = await hashPassword(password), token = secret(), csrf = secret();
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('admin','administrator',?,'admin',NULL,?)").run(hash, time);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), "admin", digest(csrf), time, time);
  pool.save({ name: "Live", apiKey: "sk-" + secret(), workspaceId: "ws-unit", capacity: 5 }, time);
  const app = await createApp({
    db, keyPool: pool, origin: "https://unit.invalid", now: () => time,
    keyHealthProbe: async () => ({ status: "healthy" }), keyHealthConfirmDelayMs: 0,
  });
  const headers = { origin: "https://unit.invalid", "x-teacher-cui-admin": "1", cookie: `tc_admin=${token}`, "x-csrf-token": csrf };
  try {
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/keys/check", headers: { ...headers, "x-csrf-token": "bad" } })).statusCode, 403);
    const res = await app.inject({ method: "POST", url: "/api/v1/admin/keys/check", headers, payload: {} });
    assert.equal(res.statusCode, 200);
    assert.equal(res.json().summary.healthy, 1);
    assert.equal(res.json().keys[0].healthStatus, "healthy");
  } finally { await app.close(); db.close(); master.fill(0); }
});

test("google provider keys allocate only to google-routed accounts and skip workspace requirement", async () => {
  const f = await fixture(); try {
    const alibabaId = f.add(f.firstKey, 5);
    const googleKey = "AQ.test-google-key-" + "0".repeat(24);
    assert.throws(() => f.pool.save({ name: "Google Over Cap", provider: "google", apiKey: googleKey, capacity: 4 }, f.now()), /invalid_key_configuration/);
    const googleId = f.pool.save({ name: "Google API Key 03", provider: "google", apiKey: googleKey, capacity: 3 }, f.now());
    f.db.prepare("UPDATE accounts SET provider_route='google' WHERE id='u1'").run();

    const alibabaLogin = await f.login(0);
    assert.equal(alibabaLogin.statusCode, 200);
    assert.equal(alibabaLogin.json().credential.keyId, alibabaId);
    assert.equal(alibabaLogin.json().credential.provider, "alibaba");
    assert.equal(alibabaLogin.json().credential.apiKey, f.firstKey);

    const googleLogin = await f.login(1);
    assert.equal(googleLogin.statusCode, 200);
    assert.equal(googleLogin.json().credential.keyId, googleId);
    assert.equal(googleLogin.json().credential.provider, "google");
    assert.equal(googleLogin.json().credential.apiKey, googleKey);
    assert.equal(googleLogin.json().credential.workspaceId, "");
  } finally { await f.close(); }
});
test("staggered background check skips idle keys, probes at most one active key per tick, and respects 30-min recheck", async () => {
  const f = await fixture(); try {
    const k1 = f.add(f.firstKey, 1);
    const k2 = f.add("sk-" + secret(), 1);
    const t0 = (await f.login(0)).json().token;
    const t1 = (await f.login(1)).json().token;
    const probed: string[] = [];
    const probe: KeyHealthProbe = async (cred) => { probed.push(cred.keyId); return { status: "healthy" }; };

    // Paused heartbeats do not mark keys as used -> skipped completely.
    await f.post("heartbeat", { translating: false, audioSources: "none" }, t0);
    await f.post("heartbeat", { translating: false, audioSources: "none" }, t1);
    assert.equal((await runNextKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 })).checked, 0);
    assert.deepEqual(probed, []);

    // Both keys actively translating -> each tick probes at most ONE key (no burst).
    await f.post("heartbeat", { translating: true, audioSources: "system" }, t0);
    await f.post("heartbeat", { translating: true, audioSources: "system" }, t1);
    assert.equal((await runNextKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 })).checked, 1);
    assert.equal(probed.length, 1);
    assert.equal((await runNextKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 })).checked, 1);
    assert.equal(probed.length, 2);
    assert.deepEqual(new Set(probed), new Set([k1, k2]));

    // Within 30 minutes, even with new translation, neither key is re-probed.
    f.advance(KEY_HEALTH_MIN_RECHECK_MS - 10_000);
    await f.post("heartbeat", { translating: true, audioSources: "system" }, t0);
    assert.equal((await runNextKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 })).checked, 0);

    // After 30 minutes, only the key with new translation usage after last_checked_at is due.
    f.advance(20_000);
    assert.equal((await runNextKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 })).checked, 1);
    assert.equal(probed.length, 3);
    // Second key had no new translation since last check -> still skipped.
    assert.equal((await runNextKeyHealthCheck(f.pool, { probe, now: f.now, confirmDelayMs: 0 })).checked, 0);
  } finally { await f.close(); }
});

test("higher priority key fills to capacity before allocating lower priority keys", async () => {
  const f = await fixture(); try {
    const normalId = f.add(f.firstKey, 5);
    const priorityKey = "sk-" + secret();
    // Invalid priority is rejected.
    const bad = await f.app.inject({
      method: "POST", url: "/api/v1/admin/keys", headers: f.headers,
      payload: { name: "Bad Priority", apiKey: priorityKey, workspaceId: f.workspaceId, capacity: 2, priority: 1000 },
    });
    assert.equal(bad.json().code, "invalid_key_configuration");

    const added = await f.app.inject({
      method: "POST", url: "/api/v1/admin/keys", headers: f.headers,
      payload: { name: "Priority Key", apiKey: priorityKey, workspaceId: f.workspaceId, capacity: 2, priority: 100 },
    });
    assert.equal(added.statusCode, 201);
    const priorityId = added.json().id as string;

    // List orders highest priority first and returns priority value.
    const listed = f.pool.list(f.now());
    assert.equal(listed[0].id, priorityId);
    assert.equal(listed[0].priority, 100);
    assert.equal(listed[1].id, normalId);
    assert.equal(listed[1].priority, 0);

    // First two logins must both take the priority key, even while normal key has more free slots.
    const login0 = await f.login(0);
    const login1 = await f.login(1);
    assert.equal(login0.statusCode, 200);
    assert.equal(login1.statusCode, 200);
    assert.equal(login0.json().credential.keyId, priorityId);
    assert.equal(login1.json().credential.keyId, priorityId);

    // Priority key is now full (2/2) -> third login spills over to normal key.
    const login2 = await f.login(2);
    assert.equal(login2.statusCode, 200);
    assert.equal(login2.json().credential.keyId, normalId);

    // Once a slot frees on the priority key, the next login prefers it again.
    await f.post("logout", {}, login0.json().token);
    const login3 = await f.login(3);
    assert.equal(login3.statusCode, 200);
    assert.equal(login3.json().credential.keyId, priorityId);
  } finally { await f.close(); }
});
