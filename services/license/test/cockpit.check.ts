import { test } from "node:test";
import assert from "node:assert/strict";
import { createApp } from "../server/app.js";
import { audit, digest, openStore, secret } from "../server/store.js";

test("cockpit uses Beijing day, excludes admin/failures, preserves zero-use accounts and bounds IP details", async () => {
  const db = openStore(":memory:"), now = Date.parse("2026-11-09T00:01:00+08:00"), token = secret();
  for (const [id, role] of [["admin", "admin"], ["student", "student"], ["unused", "student"]]) db.prepare("INSERT INTO accounts(id,username,password_hash,role,created_at) VALUES(?,?,'PRIVATE_HASH',?,?)").run(id, id, role, now);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), "admin", digest(secret()), now, now);
  db.prepare("INSERT INTO usage_daily VALUES('student','2026-11-08',100,60),('student','2026-11-09',300,200),('admin','2026-11-09',999,999),('student','2020-01-01',999,999)").run();
  audit(db, "student", "login", now - 120_000, "192.0.2.1");
  audit(db, "student", "takeover", now, "192.0.2.1");
  audit(db, "student", "login", now, "192.0.2.2");
  audit(db, "student", "invalid_credentials", now, "192.0.2.3");
  audit(db, "student", "login", now - 91 * 86400_000, "192.0.2.4");
  const app = await createApp({ db, origin: "https://unit.invalid", now: () => now });
  const headers = { cookie: `tc_admin=${token}` };
  try {
    assert.equal((await app.inject({ url: "/api/v1/admin/cockpit" })).statusCode, 401);
    assert.equal((await app.inject({ url: "/api/v1/admin/cockpit/student/ips" })).statusCode, 401);
    const response = await app.inject({ url: "/api/v1/admin/cockpit", headers });
    assert.equal(response.statusCode, 200); assert.match(response.headers["cache-control"] as string, /no-store/);
    const data = response.json(); assert.equal(data.day, "2026-11-09"); assert.equal(data.accounts.length, 2);
    const row = data.accounts.find((r: { id: string }) => r.id === "student");
    assert.equal(row.totalSeconds, 260); assert.equal(row.todaySeconds, 200); assert.equal(row.connectedSeconds, 400);
    assert.equal(row.loginCount, 3); assert.equal(row.todayLogins, 2); assert.equal(row.distinctIps, 2); assert.equal(row.takeoverCount, 1);
    assert.equal(data.accounts.find((r: { id: string }) => r.id === "unused").totalSeconds, 0);
    assert.ok(!response.body.includes("PRIVATE_HASH")); assert.ok(!response.body.includes(token));
    const ips = (await app.inject({ url: "/api/v1/admin/cockpit/student/ips", headers })).json().ips;
    assert.equal(ips.length, 2); assert.equal(ips[0].ip, "192.0.2.1"); assert.equal(ips[0].count, 2);
    for (let i = 0; i < 25; i++) audit(db, "student", "login", now, `198.51.100.${i}`);
    assert.equal((await app.inject({ url: "/api/v1/admin/cockpit/student/ips", headers })).json().ips.length, 20);
    assert.equal((await app.inject({ url: "/api/v1/admin/cockpit/admin/ips", headers })).statusCode, 404);
    assert.equal((await app.inject({ url: "/api/v1/admin/cockpit/missing/ips", headers })).statusCode, 404);
  } finally { await app.close(); db.close(); }
});
