import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { maintainActivityLog } from "../server/activity-log.js";
import { digest, hashPassword, openStore, secret } from "../server/store.js";
import { KeyPool } from "../server/key-pool.js";
import { randomBytes } from "node:crypto";

async function fixture(trustedTunnel = false) {
  const db = openStore(":memory:"), password = secret(), hash = await hashPassword(password), token = secret(), csrf = secret();
  let time = Date.now();
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('admin','administrator',?,'admin',NULL,?)").run(hash, time);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('student','student-one',?,'student',?,?)").run(hash, time + 86400_000, time);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), "admin", digest(csrf), time, time);
  const pool = new KeyPool(db, randomBytes(32)), providerKey = "sk-" + secret(), workspaceId = "ws-test-" + secret().replace(/_/g, "-");
  pool.save({ name: "Key", apiKey: providerKey, workspaceId, capacity: 5 }, time);
  const app = await createApp({ db, keyPool: pool, origin: "https://unit.invalid", trustedTunnel, now: () => time });
  const headers = { cookie: `tc_admin=${token}`, origin: "https://unit.invalid", "x-teacher-cui-admin": "1", "x-csrf-token": csrf, "cf-connecting-ip": "203.0.113.27" };
  const rows = () => db.prepare("SELECT * FROM activity_log ORDER BY seq").all() as Record<string, unknown>[];
  const logs = (query = "") => app.inject({ url: `/api/v1/admin/logs${query}`, headers });
  return { db, app, password, token, csrf, providerKey, workspaceId, headers, rows, logs, now: () => time, advance: (ms: number) => { time += ms; }, async close() { await app.close(); db.close(); } };
}

test("records real legacy-client protocol without needing a new client; no secret or arbitrary metadata", async () => {
  const f = await fixture(true); try {
    const login = await f.app.inject({ method: "POST", url: "/api/v1/login", headers: { "cf-connecting-ip": "203.0.113.27" }, payload: { username: "student-one", password: f.password, version: "1.2.1" } });
    assert.equal(login.statusCode, 200); const token = login.json().token;
    assert.equal(f.rows().at(-1)!.actor_name, "student-one");
    const headers = { authorization: `Bearer ${token}`, "cf-connecting-ip": "203.0.113.28" };
    await f.app.inject({ method: "POST", url: "/api/v1/heartbeat", headers, payload: { translating: true, audioSources: "both", subtitle: "PRIVATE_TRANSCRIPT", apiKey: f.providerKey } });
    assert.equal(f.rows().at(-1)!.action, "client_translation_started");
    assert.equal(f.rows().at(-1)!.ip, "203.0.113.28");
    assert.deepEqual(JSON.parse(String(f.rows().at(-1)!.detail)), { audioSources: "both", translating: true });
    const count = f.rows().length;
    for (let n = 0; n < 5; n++) await f.app.inject({ method: "POST", url: "/api/v1/heartbeat", headers, payload: { translating: true, audioSources: "both" } });
    assert.equal(f.rows().length, count);
    await f.app.inject({ method: "POST", url: "/api/v1/heartbeat", headers, payload: { translating: true, audioSources: "microphone" } });
    assert.equal(f.rows().at(-1)!.action, "client_state_changed");
    await f.app.inject({ method: "POST", url: "/api/v1/heartbeat", headers, payload: { translating: false, audioSources: "microphone" } });
    assert.equal(f.rows().at(-1)!.action, "client_translation_stopped");
    await f.app.inject({ method: "POST", url: "/api/v1/logout", headers, payload: {} });
    assert.equal(f.rows().at(-1)!.actor_name, "student-one");
    assert.equal(f.rows().at(-1)!.action, "client_logout");
    const rejected = await f.app.inject({ method: "POST", url: "/api/v1/heartbeat", headers, payload: {} });
    assert.equal(rejected.statusCode, 401);
    assert.equal(f.rows().at(-1)!.action, "client_heartbeat");
    assert.equal(f.rows().at(-1)!.reason, "invalid_session");
    const saved = JSON.stringify(f.rows());
    for (const privateValue of [f.password, f.providerKey, f.workspaceId, token, digest(token), f.csrf, "PRIVATE_TRANSCRIPT"]) assert.ok(!saved.includes(privateValue));
  } finally { await f.close(); }
});

test("admin mutations identify operator separately from target and redact generated passwords", async () => {
  const f = await fixture(); try {
    const reset = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/student", headers: f.headers, payload: { action: "resetPassword" } });
    assert.equal(reset.statusCode, 200);
    const row = f.rows().at(-1)!;
    assert.equal(row.actor_name, "administrator"); assert.equal(row.target_name, "student-one");
    assert.equal(row.action, "admin_account_resetPassword"); assert.equal(row.category, "admin");
    assert.ok(!JSON.stringify(f.rows()).includes(reset.json().password));
    await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/student", headers: f.headers, payload: { action: "expiry", expiresAt: f.now() + 1000 } });
    assert.deepEqual(JSON.parse(String(f.rows().at(-1)!.detail)), { expiresAt: f.now() + 1000 });
    const denied = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/student", headers: { ...f.headers, "x-csrf-token": "bad" }, payload: { action: "disable" } });
    assert.equal(denied.statusCode, 403); assert.equal(f.rows().at(-1)!.reason, "csrf_failed");
    assert.ok(!JSON.stringify(f.rows()).includes(f.token));
  } finally { await f.close(); }
});

test("failed login and rate limits are recorded but untrusted IPs, URLs and bodies are not", async () => {
  const f = await fixture(); try {
    for (let i = 0; i < 11; i++) await f.app.inject({ method: "POST", url: "/api/v1/login?private=NEVER_LOG_QUERY", headers: f.headers, payload: { username: "student-one", password: "NEVER_LOG_PASSWORD", version: "1.2.1" } });
    const first = f.rows()[0], last = f.rows().at(-1)!;
    assert.equal(first.actor_name, ""); assert.equal(first.attempted_name, "student-one"); assert.equal(first.reason, "invalid_credentials");
    assert.equal(first.ip, "127.0.0.1"); assert.equal(last.status, 429); assert.equal(last.reason, "rate_limited");
    assert.ok(!JSON.stringify(f.rows()).includes("NEVER_LOG"));
    await f.app.inject({ url: "/api/v1/admin/logs" }); assert.equal(f.rows().at(-1)!.status, 401);
    const response = await f.logs("?result=failure&search=student-one");
    assert.equal(response.statusCode, 200); assert.equal(response.json().events.length, 11);
  } finally { await f.close(); }
});

test("cursor pagination stays stable under concurrent new requests, validates filters and restricts access", async () => {
  const f = await fixture(); try {
    const insert = () => f.db.prepare("INSERT INTO activity_log(at,action,category,status,ip) VALUES(?,'client_login','client',200,'127.0.0.1')").run(f.now());
    for (let i = 0; i < 58; i++) insert();
    const first = (await f.logs("?category=client")).json();
    assert.equal(first.events.length, 20); assert.equal(first.pageSize, 20); assert.equal(first.total, 58); assert.ok(first.overallTotal >= 58); assert.ok(first.nextBefore);
    insert();
    const second = (await f.logs(`?category=client&before=${first.nextBefore}`)).json();
    assert.equal(second.events.length, 20); assert.equal(second.total, 59); assert.ok(second.nextBefore);
    const third = (await f.logs(`?category=client&before=${second.nextBefore}`)).json();
    assert.equal(third.events.length, 18); assert.equal(third.total, 59); assert.equal(third.nextBefore, null);
    assert.equal(new Set([...first.events, ...second.events, ...third.events].map(row => row.seq)).size, 58);
    const ipFiltered = (await f.logs("?category=client&result=success&search=127.0.0.1")).json();
    assert.equal(ipFiltered.total, 59);
    const timeFiltered = (await f.logs(`?category=client&from=${f.now()}&to=${f.now()}`)).json();
    assert.equal(timeFiltered.total, 59);
    assert.equal((await f.logs(`?to=${f.now() - 1}`)).json().total, 0);
    const empty = (await f.logs("?search=no-such-account")).json();
    assert.equal(empty.total, 0); assert.ok(empty.overallTotal >= 59); assert.deepEqual(empty.events, []);
    assert.ok(!second.events.some((row: { seq: number }) => first.events.some((old: { seq: number }) => row.seq === old.seq)));
    assert.equal((await f.logs(`?from=${f.now() + 1}`)).json().events.length, 0);
    for (const query of ["?before=-1", "?from=no", "?from=10&to=1", "?category=secrets", "?result=unknown"]) assert.equal((await f.logs(query)).statusCode, 400);
    assert.equal((await f.app.inject({ url: "/api/v1/admin/logs" })).statusCode, 401);
    const login = await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student-one", password: f.password, version: "1.2.1" } });
    assert.equal((await f.app.inject({ url: "/api/v1/admin/logs", headers: { authorization: `Bearer ${login.json().token}` } })).statusCode, 401);
  } finally { await f.close(); }
});

test("client update polling never creates activity logs, including rejected requests", async () => {
  const f = await fixture(); try {
    const count = f.rows().length;
    for (let i = 0; i < 5; i++) {
      const response = await f.app.inject({ method: "POST", url: "/api/v1/client-policy", payload: { version: "1.2.1" } });
      assert.equal(response.statusCode, 200);
    }
    const rejected = await f.app.inject({ method: "POST", url: "/api/v1/client-policy", payload: { version: "invalid" } });
    assert.equal(rejected.statusCode, 400);
    assert.equal(f.rows().length, count);
    await f.app.inject({ url: "/api/v1/admin/logs" });
    assert.equal(f.rows().at(-1)!.status, 401);
  } finally { await f.close(); }
});

test("logging failures do not break licensing and are visible to administrators", async () => {
  const f = await fixture(); try {
    f.db.exec("CREATE TRIGGER reject_log BEFORE INSERT ON activity_log BEGIN SELECT RAISE(ABORT,'disk_failure'); END");
    const response = await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student-one", password: f.password, version: "1.2.1" } });
    assert.equal(response.statusCode, 200); assert.equal((await f.logs()).json().writable, false);
    f.db.exec("DROP TRIGGER reject_log"); await f.logs(); assert.equal((await f.logs()).json().writable, true);
  } finally { await f.close(); }
});

test("retention expires records after ninety days and caps history at two hundred thousand", () => {
  const db = openStore(":memory:"), now = Date.now();
  try {
    db.prepare("INSERT INTO activity_log(at,action,category,status,ip) VALUES(?,'old','client',200,'unknown')").run(now - 91 * 86400_000);
    db.prepare("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<200001) INSERT INTO activity_log(at,action,category,status,ip) SELECT ?,'current','client',200,'unknown' FROM n").run(now);
    maintainActivityLog(db, now);
    assert.equal((db.prepare("SELECT COUNT(*) n FROM activity_log").get() as { n: number }).n, 200000);
    assert.equal(db.prepare("SELECT 1 FROM activity_log WHERE action='old'").get(), undefined);
    assert.equal(db.pragma("user_version", { simple: true }), 5);
  } finally { db.close(); }
});

test("Key mutations and rejected unknown routes log only canonical interfaces and safe targets", async () => {
  const f = await fixture(true); try {
    const payload = { name: "Another", apiKey: "sk-" + secret(), workspaceId: "ws-another-secret", capacity: 5 };
    const added = await f.app.inject({ method: "POST", url: "/api/v1/admin/keys", headers: f.headers, payload });
    assert.equal(added.statusCode, 201); assert.equal(f.rows().at(-1)!.action, "admin_key_create");
    await f.app.inject({ method: "POST", url: `/api/v1/admin/keys/${added.json().id}`, headers: f.headers, payload: { action: "delete" } });
    assert.equal(f.rows().at(-1)!.action, "admin_key_delete");
    assert.equal(f.rows().at(-1)!.route, "/api/v1/admin/keys/:id");
    await f.app.inject({ url: "/api/v1/NEVER_STORE_PATH?secret=NEVER_STORE_QUERY", headers: { "cf-connecting-ip": "not-an-ip" } });
    assert.equal(f.rows().at(-1)!.action, "api_unknown"); assert.equal(f.rows().at(-1)!.status, 404);
    assert.equal(f.rows().at(-1)!.route, "unmatched"); assert.equal(f.rows().at(-1)!.ip, "unknown");
    const data = JSON.stringify(f.rows());
    for (const value of [payload.apiKey, payload.workspaceId, "NEVER_STORE"]) assert.ok(!data.includes(value));
  } finally { await f.close(); }
});
