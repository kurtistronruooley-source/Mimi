import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createApp } from "../server/app.js";
import { KeyPool } from "../server/key-pool.js";
import { digest, hashPassword, openStore, secret } from "../server/store.js";
import { DAY_MS, DEFAULT_QUOTA_NOTICE, parseReport, quotaDay, raiseUntouchedDefaultQuota, resetDailyAccountsTo60 } from "../server/quota.js";
import { defaultAccountExpiry } from "../server/account-defaults.js";

async function fixture() {
  const db = openStore(":memory:"), password = secret(), hash = await hashPassword(password), adminToken = secret(), csrf = secret();
  let now = Date.UTC(2026, 10, 5, 7);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('student','quota-student',?,'student',?,?)").run(hash, now + 10 * DAY_MS, now);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,created_at) VALUES('admin','quota-admin',?,'admin',?)").run(hash, now);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(adminToken), "admin", digest(csrf), now, now);
  const pool = new KeyPool(db, randomBytes(32)); pool.save({ name: "test", apiKey: "sk-" + secret(), workspaceId: "ws-test", capacity: 5 }, now);
  const app = await createApp({ db, keyPool: pool, origin: "https://unit.invalid", now: () => now });
  const admin = { cookie: `tc_admin=${adminToken}`, origin: "https://unit.invalid", "x-teacher-cui-admin": "1", "x-csrf-token": csrf };
  const report = (meterId: string, usedMs = 0, day = quotaDay(now)) => ({ meterId, days: [{ day, usedMs }] });
  const login = (meterId: string, used = 0) => app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "quota-student", password, version: "1.2.2", quotaReport: report(meterId, used) } });
  const post = (path: string, token: string, payload: unknown) => app.inject({ method: "POST", url: `/api/v1/${path}`, headers: { authorization: `Bearer ${token}` }, payload });
  return { db, app, admin, report, login, post, now: () => now, advance: (ms: number) => { now += ms; }, async close() { await app.close(); db.close(); } };
}

test("quota reports are idempotent, reordered reports never refund, logout/relogin/takeover preserve account-day total", async () => {
  const f = await fixture(); try {
    const first = randomUUID(), second = randomUUID(), login = await f.login(first);
    assert.equal(login.statusCode, 200); assert.equal(login.json().quota.remainingMs, 3600_000);
    assert.equal(login.json().quota.notice, DEFAULT_QUOTA_NOTICE);
    const token = login.json().token;
    for (const used of [120_000, 120_000, 60_000, 180_000]) {
      const response = await f.post("heartbeat", token, { translating: true, audioSources: "both", quotaReport: f.report(first, used) });
      assert.equal(response.statusCode, 200); assert.equal(response.json().quota.usedMs, Math.max(120_000, used));
    }
    await f.post("logout", token, { quotaReport: f.report(first, 200_000) });
    const again = await f.login(first, 200_000); assert.equal(again.json().quota.usedMs, 200_000);
    const pending = await f.login(second); assert.equal(pending.statusCode, 409);
    const taken = await f.app.inject({ method: "POST", url: "/api/v1/takeover", payload: { challenge: pending.json().challenge } });
    assert.equal(taken.json().quota.usedMs, 200_000); assert.equal(taken.json().quota.meterId, second);
    const active = await f.post("heartbeat", taken.json().token, { translating: true, audioSources: "microphone", quotaReport: f.report(second, 60_000) });
    assert.equal(active.json().quota.usedMs, 260_000);
  } finally { await f.close(); }
});

test("administrator quota and notice changes sync without revoking login or clearing usage; exhaustion retains login", async () => {
  const f = await fixture(); try {
    const meter = randomUUID(), token = (await f.login(meter)).json().token;
    await f.post("heartbeat", token, { quotaReport: f.report(meter, 120_000), translating: false });
    const changed = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/student", headers: f.admin, payload: { action: "quota", dailyLimitMinutes: 1, quotaNotice: "模型费用说明", accountNotice: "您的课程已调整。" } });
    assert.equal(changed.statusCode, 200);
    let response = await f.post("heartbeat", token, { quotaReport: f.report(meter, 120_000), translating: false });
    assert.equal(response.statusCode, 200); assert.equal(response.json().quota.remainingMs, 0);
    assert.equal(response.json().quota.notice, "模型费用说明"); assert.equal(response.json().quota.notification, "您的课程已调整。");
    await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/student", headers: f.admin, payload: { action: "quota", dailyLimitMinutes: 90, quotaNotice: "", accountNotice: "" } });
    response = await f.post("heartbeat", token, { quotaReport: f.report(meter, 120_000), translating: false });
    assert.equal(response.json().quota.remainingMs, 5280_000);
    const logs = JSON.stringify(f.db.prepare("SELECT * FROM activity_log WHERE action='admin_account_quota'").all());
    assert.ok(logs.includes('dailyLimitMinutes')); assert.ok(!logs.includes("您的课程"));
    const accounts = await f.app.inject({ url: "/api/v1/admin/accounts", headers: f.admin });
    assert.equal(accounts.json().accounts[0].quota.limitMs, 5400_000);
    for (const value of [-1, 0.5, 1441, "60"]) assert.equal((await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts/student", headers: f.admin, payload: { action: "quota", dailyLimitMinutes: value, quotaNotice: "", accountNotice: "" } })).statusCode, 400);
  } finally { await f.close(); }
});

test("authorization messages are admin-controlled, validated, and returned on login/heartbeat", async () => {
  const f = await fixture(); try {
    const before = await f.app.inject({ method: "GET", url: "/api/v1/admin/authorization-messages", headers: f.admin });
    assert.equal(before.statusCode, 200);
    assert.match(before.json().messages.daily_quota_exhausted, /今日翻译额度/);
    const custom = "本账号今天的翻译时间已用完，请明天再试。";
    const saved = await f.app.inject({ method: "POST", url: "/api/v1/admin/authorization-messages", headers: f.admin, payload: { messages: { daily_quota_exhausted: custom } } });
    assert.equal(saved.statusCode, 200); assert.equal(saved.json().messages.daily_quota_exhausted, custom);
    const login = await f.login(randomUUID());
    assert.equal(login.statusCode, 200); assert.equal(login.json().messages.daily_quota_exhausted, custom);
    const policy = await f.app.inject({ method: "POST", url: "/api/v1/client-policy", payload: { version: "1.2.2" } });
    assert.equal(policy.statusCode, 200); assert.equal(policy.json().messages.daily_quota_exhausted, custom);
    for (const value of ["<script>alert(1)</script>", "x".repeat(301), "bad\u0000text", "bad\ntext", "bad\ttext"]) {
      const rejected = await f.app.inject({ method: "POST", url: "/api/v1/admin/authorization-messages", headers: f.admin, payload: { messages: { daily_quota_exhausted: value } } });
      assert.equal(rejected.statusCode, 400);
    }
  } finally { await f.close(); }
});

test("Beijing midnight resets server quota and stale offline report is reconciled only into its original day", async () => {
  const f = await fixture(); try {
    const meter = randomUUID(), token = (await f.login(meter)).json().token, oldDay = quotaDay(f.now());
    await f.post("heartbeat", token, { quotaReport: f.report(meter, 3600_000) });
    f.advance((oldDay + 1) * DAY_MS - 8 * 3600_000 - f.now() + 1);
    // Pool idle policy retires this token: fresh online password login reconciles
    // yesterday, but cannot consume today's new allowance.
    const login = await f.app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "quota-student", password: "invalid", version: "1.2.2", quotaReport: f.report(meter, 3600_000, oldDay) } });
    assert.equal(login.statusCode, 401);
    const renewed = await f.login(meter, 0);
    assert.equal(renewed.statusCode, 200); assert.equal(renewed.json().quota.remainingMs, 3600_000);
    const report = { meterId: meter, days: [{ day: oldDay, usedMs: 3600_000 }, { day: quotaDay(f.now()), usedMs: 5_000 }] };
    const result = await f.post("heartbeat", renewed.json().token, { quotaReport: report });
    assert.equal(result.json().quota.remainingMs, 3595_000);
  } finally { await f.close(); }
});

test("invalid/future/oversized reports are refused, long stale days ignored, unknown meter cannot update a session", async () => {
  const f = await fixture(); try {
    const meter = randomUUID(), token = (await f.login(meter)).json().token;
    for (const report of [null, { meterId: "invalid", days: [] }, f.report(meter, -1), f.report(meter, DAY_MS + 1), f.report(meter, 0, quotaDay(f.now()) + 1), { meterId: meter, days: Array.from({ length: 3 }, () => ({ day: quotaDay(f.now()), usedMs: 1 })) }]) {
      assert.equal((await f.post("heartbeat", token, { quotaReport: report })).statusCode, 400);
    }
    assert.equal((await f.post("heartbeat", token, { quotaReport: f.report(randomUUID(), 1) })).statusCode, 400);
    assert.deepEqual(parseReport(f.report(meter, 1, quotaDay(f.now()) - 30), f.now())?.days, []);
    assert.equal((await f.post("heartbeat", token, { quotaReport: f.report(meter), translating: false })).statusCode, 200);
    assert.equal((await f.app.inject({ url: "/api/v1/admin/accounts" })).statusCode, 401);
  } finally { await f.close(); }
});

test("new accounts default to 60 minutes and three months while explicit creation limits remain unchanged", async () => {
  const f = await fixture(); try {
    assert.equal(DEFAULT_QUOTA_NOTICE, "由于模型费用昂贵，默认每日翻译时长为60分钟。");
    for (const [username, fields, expected] of [
      ["new-default", {}, 60], ["new-custom", { dailyLimitMinutes: 80, quotaNotice: "custom" }, 80],
    ] as const) {
      const response = await f.app.inject({ method: "POST", url: "/api/v1/admin/accounts", headers: f.admin,
        payload: { username, generatePassword: true, ...fields } });
      assert.equal(response.statusCode, 201);
      const row = f.db.prepare("SELECT daily_limit_minutes,quota_notice FROM accounts WHERE id=?").get(response.json().id) as { daily_limit_minutes: number; quota_notice: string };
      assert.equal(row.daily_limit_minutes, expected);
      assert.equal(row.quota_notice, expected === 60 ? DEFAULT_QUOTA_NOTICE : "custom");
      assert.equal((f.db.prepare("SELECT expires_at n FROM accounts WHERE id=?").get(response.json().id) as { n: number }).n, defaultAccountExpiry(f.now()));
    }
  } finally { await f.close(); }
});

test("bulk 60-minute reset preserves billing accounts, expiry, usage, sessions and notices; repeat is a no-op", async () => {
  const f = await fixture(); try {
    f.db.prepare("UPDATE accounts SET daily_limit_minutes=240 WHERE id='student'").run();
    f.db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at,daily_limit_minutes) SELECT 'cycle','cycle-user',password_hash,'student',expires_at,created_at,123 FROM accounts WHERE id='student'").run();
    f.db.prepare("INSERT INTO billing_settings VALUES('cycle','billing',200,1)").run();
    const token = (await f.login(randomUUID())).json().token;
    assert.ok(token);
    const before = JSON.stringify(f.db.prepare("SELECT * FROM sessions").all());
    const cycle = JSON.stringify(f.db.prepare("SELECT * FROM accounts WHERE id='cycle'").get());
    const account = f.db.prepare("SELECT expires_at,quota_notice,account_notice FROM accounts WHERE id='student'").get();
    assert.deepEqual(resetDailyAccountsTo60(f.db, f.now()), { dailyAccounts: 1, updated: 1, already60: 0, billingPreserved: 1 });
    assert.equal(JSON.stringify(f.db.prepare("SELECT * FROM sessions").all()), before);
    assert.equal(JSON.stringify(f.db.prepare("SELECT * FROM accounts WHERE id='cycle'").get()), cycle);
    assert.deepEqual(f.db.prepare("SELECT expires_at,quota_notice,account_notice FROM accounts WHERE id='student'").get(), account);
    assert.deepEqual(resetDailyAccountsTo60(f.db, f.now()), { dailyAccounts: 1, updated: 0, already60: 1, billingPreserved: 1 });
  } finally { await f.close(); }
});

test("three calendar months clamp month-end in Beijing including leap year", () => {
  assert.equal(defaultAccountExpiry(Date.parse('2026-11-30T16:30:00+08:00')), Date.parse('2027-02-28T16:30:00+08:00'));
  assert.equal(defaultAccountExpiry(Date.parse('2023-11-30T16:30:00+08:00')), Date.parse('2024-02-29T16:30:00+08:00'));
});

test("explicit default upgrade preserves individually edited 60, other limits, notices, sessions and usage", async () => {
  const f = await fixture(); try {
    const oldNotice = "由于模型费用昂贵，默认每日翻译时长为60分钟。";
    f.db.prepare("UPDATE accounts SET daily_limit_minutes=60,quota_notice=? WHERE id='student'").run(oldNotice);
    const insert = f.db.prepare(`INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at,daily_limit_minutes,quota_notice,account_notice)
      SELECT ?,?,password_hash,'student',expires_at,created_at,?,?,? FROM accounts WHERE id='student'`);
    for (const [id, limit] of [["edited-60", 60], ["logged-60", 60], ["custom-80", 80], ["custom-240", 240], ["failed-edit", 60], ["custom-notice", 60]] as const)
      insert.run(id, id, limit, id === "custom-notice" ? "Keep this notice" : oldNotice, "Keep this notification");
    f.db.prepare("INSERT INTO audit(id,user_id,action,at) VALUES(?,?,'admin_quota',?)").run(randomUUID(), "edited-60", f.now());
    const log = f.db.prepare("INSERT INTO activity_log(at,target_id,action,category,status,ip) VALUES(?,?,'admin_account_quota','admin',?,'local')");
    log.run(f.now(), "logged-60", 200); log.run(f.now(), "failed-edit", 400);
    const meter = randomUUID(), token = (await f.login(meter)).json().token;
    await f.post("heartbeat", token, { quotaReport: f.report(meter, 120_000) });
    const before = JSON.stringify({ sessions: f.db.prepare("SELECT * FROM sessions").all(), usage: f.db.prepare("SELECT * FROM quota_meters").all() });
    const preserved = JSON.stringify(f.db.prepare("SELECT * FROM accounts WHERE id IN ('admin','edited-60','logged-60','custom-80','custom-240') ORDER BY id").all());
    assert.deepEqual(raiseUntouchedDefaultQuota(f.db, f.now()), { updated: 3, preserved: 4 });
    assert.equal(JSON.stringify(f.db.prepare("SELECT * FROM accounts WHERE id IN ('admin','edited-60','logged-60','custom-80','custom-240') ORDER BY id").all()), preserved);
    assert.equal(JSON.stringify({ sessions: f.db.prepare("SELECT * FROM sessions").all(), usage: f.db.prepare("SELECT * FROM quota_meters").all() }), before);
    assert.deepEqual(f.db.prepare("SELECT daily_limit_minutes,quota_notice FROM accounts WHERE id='student'").get(), { daily_limit_minutes: 90, quota_notice: DEFAULT_QUOTA_NOTICE });
    assert.deepEqual(f.db.prepare("SELECT quota_notice,account_notice FROM accounts WHERE id='custom-notice'").get(), { quota_notice: "Keep this notice", account_notice: "Keep this notification" });
    assert.deepEqual(raiseUntouchedDefaultQuota(f.db, f.now()), { updated: 0, preserved: 7 });
    const response = await f.post("heartbeat", token, { quotaReport: f.report(meter, 120_000) });
    assert.equal(response.statusCode, 200); assert.equal(response.json().quota.remainingMs, 5280_000);
  } finally { await f.close(); }
});
