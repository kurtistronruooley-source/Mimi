// Explicit operator-only smoke against the deployed HTTPS authority. No audio,
// owner setup code or administrator credentials. Temporary real student only.
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { digest, hashPassword, openStore, revoke, secret } from "./store.js";

if (process.argv[2] !== "--run") throw new Error("Explicit --run required.");
const origin = "https://zhushou.aiemail.xin";
const directory = process.platform === "win32" ? "E:/TeacherCuiAuth/data" : "/data";
const db = openStore(resolve(directory, "authorization.sqlite"));
const id = randomUUID(), username = `qa_${id.slice(0, 12)}`, password = secret();
const tokenHashes: string[] = [];
const check = (condition: unknown, label: string) => { if (!condition) throw new Error(label); };
async function post(path: string, body: unknown, token?: string) {
  const response = await fetch(`${origin}/api/v1/${path}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const data = await response.json() as Record<string, unknown>;
  if (typeof data.token === "string") tokenHashes.push(digest(data.token));
  return { status: response.status, data, noStore: response.headers.get("cache-control")?.includes("no-store") };
}
try {
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,disabled,created_at) VALUES(?,?,?,'student',?,0,?)").run(id, username, await hashPassword(password), Date.now() + 180_000, Date.now());
  const loginBody = { username, password, version: "1.2.1" };
  const bad = await post("login", { ...loginBody, password: secret() }); check(bad.status === 401, "incorrect password rejection failed");
  const login = await post("login", loginBody); check(login.status === 200 && login.noStore, "HTTPS login or cache policy failed");
  const credential = login.data.credential as Record<string, unknown> | undefined;
  check(credential && typeof credential.apiKey === "string" && credential.apiKey.startsWith("sk-") && typeof credential.workspaceId === "string" && credential.workspaceId.startsWith("ws-") && Number.isSafeInteger(credential.version) && Number(credential.version) > 0, "paired credential issuance failed");
  const first = login.data.token as string;
  const beat = (token: string) => post("heartbeat", { translating: true, audioSources: "both" }, token);
  const heartbeat = await beat(first);
  check(heartbeat.status === 200 && !("credential" in heartbeat.data), "dual-source heartbeat failed or credential reissued");
  check((db.prepare("SELECT count(*) n FROM key_leases l JOIN sessions s ON s.token_hash=l.token_hash WHERE s.user_id=?").get(id) as { n: number }).n === 1, "dual source must reserve one slot");
  const pending = await post("login", loginBody); check(pending.status === 409 && pending.data.code === "takeover_required", "takeover confirmation missing");
  check((await beat(first)).status === 200, "unconfirmed login revoked existing session");
  const taken = await post("takeover", { challenge: pending.data.challenge }); check(taken.status === 200, "confirmed takeover failed");
  const second = taken.data.token as string;
  check(!!taken.data.credential, "takeover missing credential");
  check((await beat(first)).data.code === "session_taken_over", "old token not revoked");
  check((await beat(second)).status === 200, "new token failed");
  const row = db.prepare("SELECT COUNT(*) AS count FROM sessions WHERE user_id=?").get(id) as { count: number };
  check(row.count === 1, "multiple sessions for one account");
  const renewedExpiry = Date.now() + 240_000;
  db.prepare("UPDATE accounts SET expires_at=? WHERE id=?").run(renewedExpiry, id);
  check((await beat(second)).data.expiresAt === renewedExpiry, "renewed expiry not propagated");
  db.prepare("UPDATE accounts SET expires_at=? WHERE id=?").run(Date.now() - 1, id);
  check((await beat(second)).data.code === "account_expired", "shortened expiry not enforced");
  db.prepare("UPDATE accounts SET expires_at=?,disabled=1 WHERE id=?").run(renewedExpiry, id);
  check((await beat(second)).data.code === "account_disabled", "disabled account accepted");
  db.prepare("UPDATE accounts SET disabled=0 WHERE id=?").run(id);
  const changed = await post("password", { password, newPassword: secret() }, second); check(changed.status === 200, "password change failed");
  check((await beat(second)).data.code === "password_changed", "password change did not revoke token");
  const events = db.prepare("SELECT action,ip FROM audit WHERE user_id=?").all(id) as { action: string; ip: string }[];
  check(events.some(e => e.action === "login" && e.ip !== "unknown" && e.ip !== "127.0.0.1"), "tunnel login IP not recorded");
  check(events.some(e => e.action === "takeover"), "takeover history missing");
  console.log("PASS: deployed V1.2 HTTPS paired issuance, no heartbeat reissue, dual-source single reservation, rejection, explicit takeover, single session, renewal/shortening, disable, password revocation and historical IP. No audio/API billing. Not two-computer/native UI acceptance.");
} finally {
  db.transaction(() => {
    revoke(db, id);
    for (const table of ["audit", "usage_daily"]) db.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(id);
    db.prepare("DELETE FROM accounts WHERE id=?").run(id);
    for (const hash of tokenHashes) db.prepare("DELETE FROM revocations WHERE token_hash=?").run(hash);
    db.prepare("DELETE FROM rate_limits WHERE bucket=?").run(`account:${digest(username)}`);
  }).immediate();
  db.close();
  console.log("Temporary smoke account and its sessions/history removed; owner accounts and setup code untouched.");
}
