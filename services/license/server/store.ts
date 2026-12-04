import Database from "better-sqlite3";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import * as argon2 from "argon2";
import { installBilling } from "./billing.js";

export const secret = () => randomBytes(32).toString("base64url");
// Eight copy-friendly ASCII characters from 48 cryptographically random bits.
export const generateAccountPassword = () => randomBytes(6).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const passwordValid = (value: unknown): value is string => typeof value === "string" && [...value].length >= 7 && [...value].length <= 128;
// Administrator-only exception explicitly requested by the deployment owner.
export const adminPasswordValid = (value: unknown): value is string => typeof value === "string" && value.length >= 9 && value.length <= 128;
export const usernameValid = (value: unknown): value is string => typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{2,47}$/.test(value);
export const ownerNameValid = (value: unknown): value is string => typeof value === "string" && [...value].length <= 80 && ![...value].some(char => { const code = char.charCodeAt(0); return code < 32 || (code >= 127 && code <= 159); });
export const AUTHORIZATION_MESSAGE_CODES = [
  "daily_quota_exhausted", "account_expired", "account_disabled", "session_taken_over",
  "invalid_session", "key_capacity_exhausted", "authorization_unavailable", "update_required",
] as const;
export type ProviderRoute = "alibaba" | "google";
export const providerRouteValid = (value: unknown): value is ProviderRoute => value === "alibaba" || value === "google";
export type AuthorizationMessageCode = typeof AUTHORIZATION_MESSAGE_CODES[number];
export const DEFAULT_AUTHORIZATION_MESSAGES: Record<AuthorizationMessageCode, string> = {
  daily_quota_exhausted: "今日翻译额度已用完。北京时间零点恢复使用；如需继续，请联系管理员调整额度。",
  account_expired: "账号已到期，请联系管理员续期。",
  account_disabled: "账号已停用，请联系管理员。",
  session_taken_over: "账号已在其他设备登录，本机已退出。",
  invalid_session: "登录已失效，请重新登录。",
  key_capacity_exhausted: "当前翻译服务名额已满，请稍后重试或联系管理员。",
  authorization_unavailable: "授权服务暂时无法连接，请检查网络后重试。",
  update_required: "当前版本已停止授权，请更新客户端后继续使用。",
};
export const authorizationMessageValid = (value: unknown): value is string => typeof value === "string" && [...value].length <= 300 && ![...value].some(char => char < " " || char === "\u007f" || char === "<" || char === ">");
export const hashPassword = (value: string) => argon2.hash(value, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
export type Account = { id: string; username: string; owner_name: string; password_hash: string; role: "admin" | "student"; expires_at: number | null; disabled: number; created_at: number; daily_limit_minutes: number; quota_notice: string; account_notice: string; provider_route: ProviderRoute; force_latest_version: number };
export type LicenseSession = { token_hash: string; user_id: string; last_seen: number; created_at: number; ip: string; version: string; audio_sources: string; translating: number; quota_meter_id: string; billing_meter_id: string };

export function openStore(path: string) {
  if (path !== ":memory:") { mkdirSync(dirname(path), { recursive: true, mode: 0o700 }); }
  const db = new Database(path);
  if (path !== ":memory:") { chmodSync(path, 0o600); }
  db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON"); db.pragma("busy_timeout = 5000");
  db.exec(`
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL, role TEXT NOT NULL CHECK(role IN ('admin','student')),
      expires_at INTEGER, disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
      last_seen INTEGER NOT NULL, created_at INTEGER NOT NULL, ip TEXT NOT NULL,
      version TEXT NOT NULL, audio_sources TEXT NOT NULL DEFAULT 'none', translating INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS takeovers (
      challenge_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id),
      previous_hash TEXT NOT NULL, password_hash TEXT NOT NULL, expires_at INTEGER NOT NULL,
      ip TEXT NOT NULL, version TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS admin_sessions (
      token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES accounts(id),
      csrf_hash TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS audit (
      id TEXT PRIMARY KEY, user_id TEXT, action TEXT NOT NULL, at INTEGER NOT NULL,
      ip TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS audit_user_time ON audit(user_id,at);
    CREATE TABLE IF NOT EXISTS activity_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL,
      actor_id TEXT NOT NULL DEFAULT '', actor_name TEXT NOT NULL DEFAULT '', actor_role TEXT NOT NULL DEFAULT '',
      attempted_name TEXT NOT NULL DEFAULT '', target_id TEXT NOT NULL DEFAULT '', target_name TEXT NOT NULL DEFAULT '',
      action TEXT NOT NULL, category TEXT NOT NULL, status INTEGER NOT NULL,
      reason TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL, duration_ms INTEGER NOT NULL DEFAULT 0,
      version TEXT NOT NULL DEFAULT '', detail TEXT NOT NULL DEFAULT '',
      method TEXT NOT NULL DEFAULT '', route TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS activity_time ON activity_log(at);
    CREATE TABLE IF NOT EXISTS usage_daily (
      user_id TEXT NOT NULL REFERENCES accounts(id), day TEXT NOT NULL,
      connected_seconds INTEGER NOT NULL DEFAULT 0, translating_seconds INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(user_id,day)
    );
    CREATE TABLE IF NOT EXISTS quota_meters (
      user_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, meter_id TEXT NOT NULL,
      day INTEGER NOT NULL, used_ms INTEGER NOT NULL CHECK(used_ms>=0 AND used_ms<=86400000),
      updated_at INTEGER NOT NULL, PRIMARY KEY(user_id,meter_id,day)
    );
    CREATE TABLE IF NOT EXISTS rate_limits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, until_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS authorization_messages (
      code TEXT PRIMARY KEY, message TEXT NOT NULL, updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS bootstrap (id INTEGER PRIMARY KEY CHECK(id=1), code_hash TEXT NOT NULL, expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS revocations (token_hash TEXT PRIMARY KEY, reason TEXT NOT NULL, until_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS releases (version TEXT PRIMARY KEY, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS release_policy (id INTEGER PRIMARY KEY CHECK(id=1), latest TEXT NOT NULL, minimum TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_keys (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, encrypted TEXT NOT NULL,
      fingerprint TEXT NOT NULL UNIQUE, version INTEGER NOT NULL,
      capacity INTEGER NOT NULL CHECK(capacity BETWEEN 1 AND 5),
      enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL,
      health_status TEXT NOT NULL DEFAULT 'unknown',
      health_error TEXT NOT NULL DEFAULT '',
      last_checked_at INTEGER,
      last_used_at INTEGER,
      provider TEXT NOT NULL DEFAULT 'alibaba' CHECK(provider IN ('alibaba','google')),
      priority INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS speech_configuration (
      id INTEGER PRIMARY KEY CHECK(id=1), encrypted TEXT NOT NULL, version INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proxy_configuration (
      id INTEGER PRIMARY KEY CHECK(id=1),
      encrypted TEXT NOT NULL,
      version INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 0,
      region_filter TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS proxy_leases (
      token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
      node_name TEXT NOT NULL,
      node_version INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS key_leases (
      token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
      key_id TEXT NOT NULL REFERENCES provider_keys(id), version INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
  db.transaction(() => {
    const columns = db.pragma("table_info(accounts)") as { name: string }[];
    if (!columns.some(column => column.name === "owner_name")) db.exec("ALTER TABLE accounts ADD COLUMN owner_name TEXT NOT NULL DEFAULT ''");
    if (!columns.some(column => column.name === "daily_limit_minutes")) db.exec("ALTER TABLE accounts ADD COLUMN daily_limit_minutes INTEGER NOT NULL DEFAULT 60 CHECK(daily_limit_minutes BETWEEN 0 AND 1440)");
    if (!columns.some(column => column.name === "quota_notice")) db.exec("ALTER TABLE accounts ADD COLUMN quota_notice TEXT NOT NULL DEFAULT '由于模型费用昂贵，默认每日翻译时长为60分钟。'");
    if (!columns.some(column => column.name === "account_notice")) db.exec("ALTER TABLE accounts ADD COLUMN account_notice TEXT NOT NULL DEFAULT ''");
    if (!columns.some(column => column.name === "provider_route")) db.exec("ALTER TABLE accounts ADD COLUMN provider_route TEXT NOT NULL DEFAULT 'alibaba'");
    if (!columns.some(column => column.name === "force_latest_version")) db.exec("ALTER TABLE accounts ADD COLUMN force_latest_version INTEGER NOT NULL DEFAULT 0");
    for (const table of ["sessions", "takeovers"]) {
      const fields = db.pragma(`table_info(${table})`) as { name: string }[];
      if (!fields.some(column => column.name === "quota_meter_id")) db.exec(`ALTER TABLE ${table} ADD COLUMN quota_meter_id TEXT NOT NULL DEFAULT ''`);
    }
    const keyColumns = db.pragma("table_info(provider_keys)") as { name: string }[];
    if (!keyColumns.some(column => column.name === "health_status")) db.exec("ALTER TABLE provider_keys ADD COLUMN health_status TEXT NOT NULL DEFAULT 'unknown'");
    if (!keyColumns.some(column => column.name === "health_error")) db.exec("ALTER TABLE provider_keys ADD COLUMN health_error TEXT NOT NULL DEFAULT ''");
    if (!keyColumns.some(column => column.name === "last_checked_at")) db.exec("ALTER TABLE provider_keys ADD COLUMN last_checked_at INTEGER");
    if (!keyColumns.some(column => column.name === "last_used_at")) db.exec("ALTER TABLE provider_keys ADD COLUMN last_used_at INTEGER");
    if (!keyColumns.some(column => column.name === "provider")) db.exec("ALTER TABLE provider_keys ADD COLUMN provider TEXT NOT NULL DEFAULT 'alibaba'");
    if (!keyColumns.some(column => column.name === "priority")) db.exec("ALTER TABLE provider_keys ADD COLUMN priority INTEGER NOT NULL DEFAULT 0");
    if (Number(db.pragma("user_version", { simple: true })) < 8) db.pragma("user_version=8");
  }).immediate();
  installBilling(db);
  return db;
}
export type Store = ReturnType<typeof openStore>;
export function authorizationMessages(db: Store): Record<AuthorizationMessageCode, string> {
  const result = { ...DEFAULT_AUTHORIZATION_MESSAGES };
  const rows = db.prepare("SELECT code,message FROM authorization_messages").all() as { code: string; message: string }[];
  for (const row of rows) if ((AUTHORIZATION_MESSAGE_CODES as readonly string[]).includes(row.code) && authorizationMessageValid(row.message)) result[row.code as AuthorizationMessageCode] = row.message;
  return result;
}
export function updateAuthorizationMessages(db: Store, values: Record<string, unknown>, now: number) {
  const next = authorizationMessages(db);
  for (const code of AUTHORIZATION_MESSAGE_CODES) {
    if (!(code in values)) continue;
    const value = values[code];
    if (!authorizationMessageValid(value)) throw new Error("invalid_authorization_message");
    next[code] = value;
  }
  const write = db.prepare("INSERT INTO authorization_messages(code,message,updated_at) VALUES(?,?,?) ON CONFLICT(code) DO UPDATE SET message=excluded.message,updated_at=excluded.updated_at");
  db.transaction(() => { for (const code of AUTHORIZATION_MESSAGE_CODES) write.run(code, next[code], now); }).immediate();
  return next;
}
export function getAccount(db: Store, username: string) { return db.prepare("SELECT * FROM accounts WHERE username=?").get(username) as Account | undefined; }
export function accountProblem(account: Account | undefined, now: number): string | null {
  if (!account) return "invalid_session";
  if (account.disabled) return "account_disabled";
  if (account.role !== "student") return "invalid_session";
  if (account.expires_at === null || account.expires_at <= now) return "account_expired";
  return null;
}
export function audit(db: Store, userId: string | null, action: string, at: number, ip = "") {
  db.prepare("INSERT INTO audit(id,user_id,action,at,ip) VALUES(?,?,?,?,?)").run(randomUUID(), userId, action, at, ip);
}
export function revoke(db: Store, userId: string, reason = "invalid_session", now = Date.now()) {
  db.prepare("INSERT OR REPLACE INTO revocations SELECT token_hash,?,? FROM sessions WHERE user_id=?").run(reason, now + 600_000, userId);
  db.prepare("DELETE FROM sessions WHERE user_id=?").run(userId);
  db.prepare("DELETE FROM takeovers WHERE user_id=?").run(userId);
  db.prepare("DELETE FROM admin_sessions WHERE user_id=?").run(userId);
}
export function throttle(db: Store, key: string, limit: number, now: number) {
  return db.transaction(() => {
    db.prepare("INSERT INTO rate_limits(bucket,count,until_at) VALUES(?,1,?) ON CONFLICT(bucket) DO UPDATE SET count=CASE WHEN until_at<=? THEN 1 ELSE count+1 END, until_at=CASE WHEN until_at<=? THEN excluded.until_at ELSE until_at END")
      .run(key, now + 60_000, now, now);
    return (db.prepare("SELECT count FROM rate_limits WHERE bucket=?").get(key) as { count: number }).count <= limit;
  }).immediate();
}
