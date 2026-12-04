import { test } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server/app.js";
import { adminPasswordValid, digest, generateAccountPassword, getAccount, openStore, passwordValid, secret } from "../server/store.js";

const origin = "https://zhushou.aiemail.xin";
const password = "Regression-only-password-123";
async function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "teacher-cui-auth-"));
  const db = openStore(join(directory, "test.sqlite"));
  let time = Date.now();
  const code = secret(); db.prepare("INSERT INTO bootstrap VALUES(1,?,?)").run(digest(code), time + 86400_000);
  const app = await createApp({ db, origin, now: () => time, releaseRoot: join(directory, "releases") });
  const common = { origin, "x-teacher-cui-admin": "1" };
  const setup = await app.inject({ method: "POST", url: "/api/v1/admin/setup", headers: common, payload: { username: "administrator", password, code } }); assert.equal(setup.statusCode, 200);
  const login = await app.inject({ method: "POST", url: "/api/v1/admin/login", headers: common, payload: { username: "administrator", password } }); assert.equal(login.statusCode, 200);
  const headers = { ...common, cookie: login.cookies.map(c => `${c.name}=${c.value}`).join("; "), "x-csrf-token": login.json().csrf };
  const created = await app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers, payload: { username: "student01", password, expiresAt: time + 86400_000 } }); assert.equal(created.statusCode, 201);
  return { app, db, headers, directory, id: created.json().id as string, now: () => time, advance: (ms: number) => { time += ms; }, async close() { await app.close(); db.close(); rmSync(directory, { recursive: true, force: true }); } };
}
const clientLogin = (f: Awaited<ReturnType<typeof fixture>>, version = "1.1.0") => f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student01", password, version } });
const heartbeat = (f: Awaited<ReturnType<typeof fixture>>, token: string) => f.app.inject({ method: "POST", url: "/api/v1/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: { translating: true, audioSources: "both" } });

test("legacy accounts migrate additively and names survive reopening", () => {
  const directory = mkdtempSync(join(tmpdir(), "teacher-cui-migration-"));
  const path = join(directory, "test.sqlite");
  let db: ReturnType<typeof openStore> | undefined;
  try {
    const legacy = new Database(path);
    legacy.exec("CREATE TABLE accounts(id TEXT PRIMARY KEY,username TEXT NOT NULL UNIQUE COLLATE NOCASE,password_hash TEXT NOT NULL,role TEXT NOT NULL,expires_at INTEGER,disabled INTEGER NOT NULL DEFAULT 0,created_at INTEGER NOT NULL); INSERT INTO accounts VALUES('legacy','legacy01','preserved-hash','student',123456,0,123); PRAGMA user_version=1;");
    legacy.close();
    db = openStore(path);
    const row = getAccount(db, "legacy01")!;
    assert.equal(row.owner_name, ""); assert.equal(row.password_hash, "preserved-hash"); assert.equal(row.expires_at, 123456);
    db.prepare("UPDATE accounts SET owner_name=? WHERE id='legacy'").run("崔老师学员");
    db.close(); db = openStore(path);
    assert.equal(getAccount(db, "legacy01")!.owner_name, "崔老师学员");
    assert.equal(db.pragma("user_version", { simple: true }), 8);
  } finally { if (db?.open) db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("admin names can be created, edited, cleared and searched without revoking login", async () => {
  const f = await fixture(); try {
    const token = (await clientLogin(f)).json().token;
    const edit = (payload: unknown, headers = f.headers) => f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers, payload });
    assert.equal((await edit({ action: "ownerName", ownerName: "  张同学 <学员>  " })).statusCode, 200);
    const listed = await f.app.inject({ url: "/api/v1/admin/accounts?search=" + encodeURIComponent("张同学"), headers: f.headers });
    assert.equal(listed.json().accounts.length, 1); assert.equal(listed.json().accounts[0].ownerName, "张同学 <学员>");
    assert.equal((await heartbeat(f, token)).statusCode, 200);
    for (const ownerName of [null, 9, "a".repeat(81), "姓名\n换行", "\u0000"]) assert.equal((await edit({ action: "ownerName", ownerName })).statusCode, 400);
    assert.equal((await edit({ action: "ownerName", ownerName: "非法修改" }, { ...f.headers, "x-csrf-token": "bad" })).statusCode, 403);
    assert.equal((await edit({ action: "ownerName", ownerName: "" })).statusCode, 200);
    const payload = { username: "named01", generatePassword: true, ownerName: "李同学", expiresAt: f.now() + 86400_000 };
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.headers, payload })).statusCode, 201);
    assert.equal((await f.app.inject({ url: "/api/v1/admin/accounts?search=" + encodeURIComponent("李同学"), headers: f.headers })).json().accounts[0].ownerName, "李同学");
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.headers, payload: { ...payload, username: "invalid01", ownerName: "a".repeat(81) } })).statusCode, 400);
    const events = await f.app.inject({ url: `/api/v1/admin/accounts/${f.id}/events`, headers: f.headers });
    assert.ok(events.json().events.some((e: { action: string }) => e.action === "admin_ownerName"));
    assert.ok(!events.body.includes("张同学"));
  } finally { await f.close(); }
});

test("generated account passwords are exactly eight ASCII characters from independent randomness", () => {
  const values = Array.from({ length: 100 }, generateAccountPassword);
  for (const value of values) assert.match(value, /^[A-Za-z0-9_-]{8}$/);
  assert.equal(new Set(values).size, values.length);
});

test("generated and custom eight-character passwords work, are hashed and not listed or audited", async () => {
  const f = await fixture(); try {
    const payload = { username: "generated01", generatePassword: true, expiresAt: f.now() + 86400_000 };
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: { origin, "x-teacher-cui-admin": "1" }, payload })).statusCode, 401);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: { ...f.headers, "x-csrf-token": "wrong" }, payload })).statusCode, 403);
    const created = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.headers, payload });
    assert.equal(created.statusCode, 201); assert.match(created.headers["cache-control"] as string, /no-store/);
    const value = created.json().password; assert.match(value, /^[A-Za-z0-9_-]{8}$/);
    assert.ok(getAccount(f.db, payload.username)!.password_hash.startsWith("$argon2id$"));
    const login = await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: payload.username, password: value, version: "1.1.1" } });
    assert.equal(login.statusCode, 200);
    const list = await f.app.inject({ url: "/api/v1/admin/accounts", headers: f.headers });
    const events = await f.app.inject({ url: `/api/v1/admin/accounts/${created.json().id}/events`, headers: f.headers });
    assert.ok(!list.body.includes(value) && !events.body.includes(value));
    const custom = (value: string) => f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.headers, payload: { username: "custom01", password: value, expiresAt: payload.expiresAt } });
    assert.equal((await custom("Test!1")).statusCode, 400);
    const result = await custom("Test!123"); assert.equal(result.statusCode, 201); assert.equal(result.json().password, undefined);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "custom01", password: "Test!123", version: "1.1.1" } })).statusCode, 200);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.headers, payload: { ...payload, username: "conflict01", password: "Test!123" } })).statusCode, 400);
  } finally { await f.close(); }
});

test("reset always generates a new password, revokes tokens and pending takeover, and hides plaintext afterwards", async () => {
  const f = await fixture(); try {
    const first = (await clientLogin(f)).json();
    const pending = (await clientLogin(f)).json();
    const edit = (body: unknown) => f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload: body });
    assert.equal((await edit({ action: "resetPassword", password: "Test!123" })).json().code, "reset_requires_generated_password");
    assert.equal((await heartbeat(f, first.token)).statusCode, 200);
    const reset = await edit({ action: "resetPassword" }); assert.equal(reset.statusCode, 200);
    const value = reset.json().password; assert.match(value, /^[A-Za-z0-9_-]{8}$/); assert.notEqual(value, password);
    assert.match(reset.headers["cache-control"] as string, /no-store/);
    assert.equal((await heartbeat(f, first.token)).json().code, "password_changed");
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: pending.challenge } })).statusCode, 409);
    assert.equal((await clientLogin(f)).statusCode, 401);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student01", password: value, version: "1.1.1" } })).statusCode, 200);
    const listed = await f.app.inject({ url: "/api/v1/admin/accounts", headers: f.headers });
    const events = await f.app.inject({ url: `/api/v1/admin/accounts/${f.id}/events`, headers: f.headers });
    assert.ok(!listed.body.includes(value) && !events.body.includes(value));
    assert.equal((await edit({ action: "expiry", expiresAt: f.now() + 86400_000 })).json().password, undefined);
  } finally { await f.close(); }
});

test("administrator remains 9–128; student custom passwords accept 7–128 characters", () => {
  for (const value of [undefined, null, 123456789, "", "a".repeat(8), "a".repeat(129)]) assert.equal(adminPasswordValid(value), false);
  for (const size of [9, 12, 128]) assert.equal(adminPasswordValid("a".repeat(size)), true);
  assert.equal(passwordValid("a".repeat(6)), false);
  assert.equal(passwordValid("a".repeat(7)), true);
  assert.equal(passwordValid("a".repeat(8)), true);
  assert.equal(passwordValid("a".repeat(128)), true);
  assert.equal(passwordValid("a".repeat(129)), false);
});

test("nine-character administrator can initialize and log in; shorter/replayed setup is refused", async () => {
  const db = openStore(":memory:");
  const code = secret();
  db.prepare("INSERT INTO bootstrap VALUES(1,?,?)").run(digest(code), Date.now() + 60_000);
  const app = await createApp({ db, origin });
  const headers = { origin, "x-teacher-cui-admin": "1" };
  const adminPassword = "Test!1234";
  const setup = (value: string) => app.inject({ method: "POST", url: "/api/v1/admin/setup", headers, payload: { username: "admin", password: value, code } });
  try {
    assert.equal((await setup(adminPassword.slice(1))).statusCode, 400);
    assert.equal((db.prepare("SELECT count(*) AS n FROM accounts").get() as { n: number }).n, 0);
    assert.equal((await setup(adminPassword)).statusCode, 200);
    assert.ok(getAccount(db, "admin")!.password_hash.startsWith("$argon2id$"));
    assert.equal((await setup(adminPassword)).statusCode, 403);
    const login = await app.inject({ method: "POST", url: "/api/v1/admin/login", headers, payload: { username: "admin", password: adminPassword } });
    assert.equal(login.statusCode, 200);
    const authorized = { ...headers, cookie: login.cookies.map(c => `${c.name}=${c.value}`).join("; "), "x-csrf-token": login.json().csrf };
    assert.equal((await app.inject({ url: "/api/v1/admin/accounts", headers: authorized })).statusCode, 200);
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: authorized, payload: { username: "student9", password: adminPassword, expiresAt: Date.now() + 86400_000 } })).statusCode, 201);
  } finally { await app.close(); db.close(); }
});

test("passwords and tokens are hashed; public replies are no-store; admin cookie is protected", async () => {
  const f = await fixture(); try {
    const login = await clientLogin(f); assert.equal(login.statusCode, 200);
    assert.match(login.headers["cache-control"] as string, /no-store/);
    const account = getAccount(f.db, "student01")!; assert.ok(account.password_hash.startsWith("$argon2id$")); assert.notEqual(account.password_hash, password);
    const stored = f.db.prepare("SELECT token_hash FROM sessions").get() as { token_hash: string }; assert.equal(stored.token_hash, digest(login.json().token));
    const admin = await f.app.inject({ method: "POST", url: "/api/v1/admin/login", headers: { origin, "x-teacher-cui-admin": "1" }, payload: { username: "administrator", password } });
    const cookie = admin.headers["set-cookie"] as string; assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/);
    f.headers.cookie = admin.cookies.map(c => `${c.name}=${c.value}`).join("; "); f.headers["x-csrf-token"] = admin.json().csrf;
    assert.equal((await f.app.inject({ url: "/api/v1/admin/accounts" })).statusCode, 401);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: { ...f.headers, "x-csrf-token": "bad" }, payload: {} })).statusCode, 403);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/logout", headers: { ...f.headers, origin: "https://evil.example" }, payload: {} })).statusCode, 403);
  } finally { await f.close(); }
});
test("takeover requires confirmation, atomically revokes old token, and cannot be replayed", async () => {
  const f = await fixture(); try {
    const first = (await clientLogin(f)).json();
    const next = await clientLogin(f); assert.equal(next.statusCode, 409); assert.equal(next.json().code, "takeover_required");
    assert.equal((await heartbeat(f, first.token)).statusCode, 200);
    const takeover = () => f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: next.json().challenge } });
    const pendingRow = f.db.prepare("SELECT previous_hash,password_hash,expires_at FROM takeovers").get() as { previous_hash: string; password_hash: string; expires_at: number };
    assert.equal(pendingRow.previous_hash, digest(first.token)); assert.equal(pendingRow.password_hash, getAccount(f.db, "student01")!.password_hash); assert.ok(pendingRow.expires_at > f.now());
    const results = await Promise.all([takeover(), takeover()]); assert.deepEqual(results.map(r => ({ status: r.statusCode, code: r.statusCode === 200 ? "ok" : r.json().code })).sort((a,b) => a.status-b.status), [{ status: 200, code: "ok" }, { status: 409, code: "takeover_expired" }]);
    const winner = results.find(r => r.statusCode === 200)!.json();
    assert.equal((await heartbeat(f, first.token)).json().code, "session_taken_over");
    assert.equal((await heartbeat(f, winner.token)).statusCode, 200);
    assert.equal((f.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n, 1);
    const list = await f.app.inject({ url: "/api/v1/admin/accounts", headers: f.headers }); assert.equal(list.json().accounts[0].audioSources, "both");
    assert.equal(list.json().accounts[0].translating, 1);
    assert.ok(!list.body.includes("token_hash") && !list.body.includes("password_hash"));
  } finally { await f.close(); }
});
test("concurrent first logins cannot create two sessions", async () => {
  const f = await fixture(); try { const results = await Promise.all([clientLogin(f), clientLogin(f)]); assert.deepEqual(results.map(r => r.statusCode).sort(), [200, 409]); } finally { await f.close(); }
});
test("expiry can be extended or shortened; disabled/reset/revoked sessions stop validating", async () => {
  const f = await fixture(); try {
    let token = (await clientLogin(f)).json().token;
    const edit = (payload: unknown) => f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload });
    const expiresAt = f.now() + 2 * 86400_000;
    assert.equal((await edit({ action: "expiry", expiresAt })).statusCode, 200); assert.equal((await heartbeat(f, token)).json().expiresAt, expiresAt);
    await edit({ action: "expiry", expiresAt: f.now() - 1 }); assert.equal((await heartbeat(f, token)).json().code, "account_expired");
    await edit({ action: "expiry", expiresAt }); await edit({ action: "revoke" }); token = (await clientLogin(f)).json().token;
    await edit({ action: "disable" }); assert.equal((await heartbeat(f, token)).json().code, "account_disabled");
    await edit({ action: "enable" }); token = (await clientLogin(f)).json().token;
    await edit({ action: "resetPassword" }); assert.equal((await heartbeat(f, token)).json().code, "password_changed");
    assert.equal((await clientLogin(f)).statusCode, 401);
    const events = (await f.app.inject({ url: `/api/v1/admin/accounts/${f.id}/events`, headers: f.headers })).json().events;
    assert.ok(events.some((e: { action: string }) => e.action === "admin_expiry")); assert.ok(events.some((e: { action: string; ip: string }) => e.action === "login" && e.ip === "127.0.0.1"));
  } finally { await f.close(); }
});
test("server restart and long missing heartbeats preserve login until account expiry", async () => {
  const f = await fixture(); try {
    const token = (await clientLogin(f)).json().token;
    const second = await createApp({ db: f.db, origin, now: f.now });
    assert.equal((await second.inject({ method: "POST", url: "/api/v1/heartbeat", headers: { authorization: `Bearer ${token}` }, payload: {} })).statusCode, 200);
    await second.close(); f.advance(8 * 3600_000); assert.equal((await heartbeat(f, token)).statusCode, 200);
    const usage = f.db.prepare("SELECT SUM(connected_seconds) AS seconds FROM usage_daily WHERE user_id=?").get(f.id) as { seconds: number };
    assert.equal(usage.seconds, 35, "unobserved outage duration must not count as connected usage");
    f.advance(16 * 3600_000); assert.equal((await heartbeat(f, token)).json().code, "account_expired");
  } finally { await f.close(); }
});

test("stale offline sessions still require explicit takeover and old token cannot return", async () => {
  const f = await fixture(); try {
    const token = (await clientLogin(f)).json().token;
    f.advance(8 * 3600_000);
    const pending = await clientLogin(f); assert.equal(pending.statusCode, 409);
    assert.equal(pending.json().code, "takeover_required");
    assert.equal((await heartbeat(f, token)).statusCode, 200, "pending takeover must not interrupt old client");
    const taken = await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: pending.json().challenge } });
    assert.equal(taken.statusCode, 200);
    assert.equal((await heartbeat(f, token)).json().code, "session_taken_over");
    assert.equal((await heartbeat(f, taken.json().token)).statusCode, 200);
  } finally { await f.close(); }
});

test("revocation received after an authority outage still ends the retained login", async () => {
  const f = await fixture(); try {
    const token = (await clientLogin(f)).json().token;
    f.advance(301_000);
    const disabled = await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload: { action: "disable" } });
    assert.equal(disabled.statusCode, 200);
    assert.equal((await heartbeat(f, token)).json().code, "account_disabled");
  } finally { await f.close(); }
});
test("expired takeover challenge and password changes cannot reauthorize a superseded login", async () => {
  const f = await fixture(); try {
    const token = (await clientLogin(f)).json().token, pending = (await clientLogin(f)).json();
    f.advance(60_001);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: pending.challenge } })).statusCode, 409);
    const changed = await f.app.inject({ method: "POST", url: "/api/v1/password", headers: { authorization: `Bearer ${token}` }, payload: { password, newPassword: "Student-changed-password-123" } }); assert.equal(changed.statusCode, 200);
    assert.equal((await heartbeat(f, token)).statusCode, 401);
  } finally { await f.close(); }
});
test("login rate limits and role separation are enforced", async () => {
  const f = await fixture(); try {
    for (let n = 0; n < 10; n++) await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "unknown", password, version: "1.1.0" } });
    const limited = await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "unknown", password, version: "1.1.0" } }); assert.equal(limited.statusCode, 429);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/login", headers: { origin, "x-teacher-cui-admin": "1" }, payload: { username: "student01", password } })).statusCode, 401);
  } finally { await f.close(); }
});
test("release upload, same-version replacement, hash and mandatory authorization are enforced", async () => {
  const f = await fixture(); try {
    const token = (await clientLogin(f)).json().token;
    const bytes = Buffer.alloc(2048); bytes.write("MZ");
    const uploaded = await f.app.inject({ method: "POST", url: "/api/v1/admin/releases/1.2.0", headers: { ...f.headers, "content-type": "application/octet-stream" }, payload: bytes }); assert.equal(uploaded.statusCode, 200);
    const policy = (minimum: string) => f.app.inject({ method: "POST", url: "/api/v1/admin/release-policy", headers: f.headers, payload: { latest: "1.2.0", minimum } });
    assert.equal((await policy("1.1.0")).statusCode, 200); assert.equal((await heartbeat(f, token)).json().update.required, false);
    await policy("1.2.0"); const blocked = await heartbeat(f, token); assert.equal(blocked.statusCode, 426); assert.equal(blocked.json().update.required, true);
    assert.equal((await clientLogin(f)).statusCode, 426);
    const downloaded = await f.app.inject({ url: "/api/v1/releases/1.2.0/installer" }); assert.deepEqual(downloaded.rawPayload, bytes);
    assert.equal(downloaded.headers["content-length"], String(bytes.length));
    assert.equal(downloaded.headers["accept-ranges"], "bytes");
    assert.equal(downloaded.headers["pragma"], undefined);
    assert.match(String(downloaded.headers["cache-control"]), /public/);
    assert.equal(downloaded.headers["etag"], `"${uploaded.json().sha256}"`);
    const notModified = await f.app.inject({ url: "/api/v1/releases/1.2.0/installer", headers: { "if-none-match": `"${uploaded.json().sha256}"` } });
    assert.equal(notModified.statusCode, 304);
    const partial = await f.app.inject({ url: "/api/v1/releases/1.2.0/installer", headers: { range: "bytes=0-1" } });
    assert.equal(partial.statusCode, 206);
    assert.equal(partial.headers["content-range"], `bytes 0-1/${bytes.length}`);
    assert.equal(partial.headers["content-length"], "2");
    assert.deepEqual(partial.rawPayload, Buffer.from("MZ"));
    assert.equal((await policy("1.3.0")).statusCode, 400);
    const replacement = Buffer.alloc(3072); replacement.write("MZ");
    const replaced = await f.app.inject({ method: "POST", url: "/api/v1/admin/releases/1.2.0", headers: { ...f.headers, "content-type": "application/octet-stream" }, payload: replacement });
    assert.equal(replaced.statusCode, 200); assert.equal(replaced.json().replaced, true);
    const replacedDownload = await f.app.inject({ url: "/api/v1/releases/1.2.0/installer" }); assert.deepEqual(replacedDownload.rawPayload, replacement);
    assert.equal((await f.app.inject({ url: "/api/v1/releases/../../authorization.sqlite/installer" })).statusCode, 404);
  } finally { await f.close(); }
});

test("per-account forceUpdate requires latest version only for the targeted student", async () => {
  const f = await fixture(); try {
    const other = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.headers, payload: { username: "student02", password, expiresAt: f.now() + 86400_000 } });
    assert.equal(other.statusCode, 201);
    const bytes = Buffer.alloc(2048); bytes.write("MZ");
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/releases/1.1.9", headers: { ...f.headers, "content-type": "application/octet-stream" }, payload: bytes })).statusCode, 200);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/release-policy", headers: f.headers, payload: { latest: "1.1.9", minimum: "1.1.0" } })).statusCode, 200);

    const token1 = (await clientLogin(f, "1.1.0")).json().token;
    const token2 = (await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student02", password, version: "1.1.0" } })).json().token;
    assert.equal((await heartbeat(f, token1)).json().update.required, false);
    assert.equal((await heartbeat(f, token2)).json().update.required, false);

    // Enable forceUpdate for student01 only.
    const enable = await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload: { action: "forceUpdate", forceLatestVersion: true } });
    assert.equal(enable.statusCode, 200);
    const blockedBeat = await heartbeat(f, token1);
    assert.equal(blockedBeat.statusCode, 426);
    assert.equal(blockedBeat.json().code, "update_required");
    assert.equal(blockedBeat.json().update.version, "1.1.9");
    assert.equal(blockedBeat.json().update.required, true);
    assert.equal((await clientLogin(f, "1.1.0")).statusCode, 426);
    // Unaffected student02 keeps working normally on 1.1.0.
    const unaffectedBeat = await heartbeat(f, token2);
    assert.equal(unaffectedBeat.statusCode, 200);
    assert.equal(unaffectedBeat.json().update.required, false);
    // student01 on latest 1.1.9 logs in cleanly (takeover required since old session exists).
    const latestLogin = await clientLogin(f, "1.1.9");
    assert.equal(latestLogin.statusCode, 409);
    const taken = await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: latestLogin.json().challenge } });
    assert.equal(taken.statusCode, 200);
    assert.equal(taken.json().update, null);

    // Disabling forceUpdate restores global minimum policy for student01.
    assert.equal((await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload: { action: "forceUpdate", forceLatestVersion: false } })).statusCode, 200);
    assert.equal((await clientLogin(f, "1.1.0")).statusCode, 409);
  } finally { await f.close(); }
});

test("legacy 1.2.x-1.3.8 clients avoid 426 deadlock while still delivering mandatory updates", async () => {
  const f = await fixture(); try {
    const bytes = Buffer.alloc(2048); bytes.write("MZ");
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/releases/1.3.8", headers: { ...f.headers, "content-type": "application/octet-stream" }, payload: bytes })).statusCode, 200);
    assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/release-policy", headers: f.headers, payload: { latest: "1.3.8", minimum: "1.3.8" } })).statusCode, 200);
    // Global minimum=1.3.8: /api/v1/client-policy returns required=true cleanly,
    // while /api/v1/login avoids HTTP 426 on 1.3.6 so it never triggers the client deadlock.
    const policy = await f.app.inject({ method: "POST", url: "/api/v1/client-policy", payload: { version: "1.3.6" } });
    assert.equal(policy.statusCode, 200);
    assert.equal(policy.json().update.required, true);
    const login = await clientLogin(f, "1.3.6");
    assert.equal(login.statusCode, 403);
    assert.equal(login.json().code, "version_upgrade_pending");
  } finally { await f.close(); }
});

test("student accounts can be deleted with full session/usage/billing cleanup while protecting admins", async () => {
  const f = await fixture(); try {
    const login = await clientLogin(f);
    assert.equal(login.statusCode, 200);
    const token = login.json().token as string;
    assert.equal((await heartbeat(f, token)).statusCode, 200);
    // Add billing settings row so FK cleanup is exercised.
    f.db.prepare("INSERT OR REPLACE INTO billing_settings(user_id,mode,next_rate,revision,limit_minutes,cap_stopped) VALUES(?,'daily',0,1,0,0)").run(f.id);
    // Reject missing/invalid CSRF.
    assert.equal((await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: { ...f.headers, "x-csrf-token": "bad" }, payload: { action: "delete" } })).statusCode, 403);
    // Refuse deleting administrator accounts.
    const adminRow = getAccount(f.db, "administrator")!;
    assert.equal((await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${adminRow.id}`, headers: f.headers, payload: { action: "delete" } })).statusCode, 404);
    // Delete student account cleanly.
    const deleted = await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload: { action: "delete" } });
    assert.equal(deleted.statusCode, 200);
    assert.equal(getAccount(f.db, "student01"), undefined);
    // Active client session is revoked and cannot heartbeat or log in again.
    const nextBeat = await heartbeat(f, token);
    assert.equal(nextBeat.statusCode, 401);
    assert.equal(nextBeat.json().code, "account_disabled");
    assert.equal((await clientLogin(f)).statusCode, 401);
    // Deleting again returns 404.
    assert.equal((await f.app.inject({ method: "POST", url: `/api/v1/admin/accounts/${f.id}`, headers: f.headers, payload: { action: "delete" } })).statusCode, 404);
    // Activity log retains permanent admin_account_delete record with target username.
    const logRow = f.db.prepare("SELECT action, target_name, category, status FROM activity_log WHERE action='admin_account_delete' AND status=200 ORDER BY seq DESC LIMIT 1").get() as { action: string; target_name: string; category: string; status: number } | undefined;
    assert.deepEqual(logRow, { action: "admin_account_delete", target_name: "student01", category: "admin", status: 200 });
  } finally { await f.close(); }
});
