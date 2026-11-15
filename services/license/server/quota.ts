import { audit, type Store } from "./store.js";

export const DAY_MS = 86_400_000;
export const quotaDay = (now: number) => Math.floor((now + 8 * 3600_000) / DAY_MS);
export const DEFAULT_DAILY_LIMIT_MINUTES = 60;
// Owner explicitly keeps this client-facing wording independent of the limit.
export const DEFAULT_QUOTA_NOTICE = "由于模型费用昂贵，默认每日翻译时长为60分钟。";

// Explicit operator action only, never an automatic startup migration. Preserve
// even a 60-minute value when its administrator adjustment was recorded.
export function raiseUntouchedDefaultQuota(db: Store, now: number) {
  return db.transaction(() => {
    const targets = db.prepare(`SELECT a.id,a.username FROM accounts a
      WHERE a.role='student' AND a.daily_limit_minutes=60
      AND NOT EXISTS(SELECT 1 FROM audit x WHERE x.user_id=a.id AND x.action='admin_quota')
      AND NOT EXISTS(SELECT 1 FROM activity_log x WHERE x.target_id=a.id
        AND x.action='admin_account_quota' AND x.status BETWEEN 200 AND 299)`)
      .all() as { id: string; username: string }[];
    const update = db.prepare("UPDATE accounts SET daily_limit_minutes=? WHERE id=?");
    const log = db.prepare(`INSERT INTO activity_log(at,actor_name,actor_role,target_id,target_name,action,category,status,ip,detail)
      VALUES(?,'本地管理员操作','service',?,?,'admin_account_quota','system',200,'local',?)`);
    for (const target of targets) {
      update.run(90, target.id);
      audit(db, target.id, "default_quota_updated", now, "local");
      log.run(now, target.id, target.username, JSON.stringify({ previousDailyLimitMinutes: 60, dailyLimitMinutes: 90, source: "default_quota_update" }));
    }
    return { updated: targets.length, preserved: (db.prepare("SELECT count(*) n FROM accounts WHERE role='student'").get() as { n: number }).n - targets.length };
  }).immediate();
}
export type QuotaReport = { meterId: string; days: { day: number; usedMs: number }[] };
// Explicit operator action; includes individually customized daily quotas.
export function resetDailyAccountsTo60(db: Store, now: number) {
  return db.transaction(() => {
    const targets = db.prepare(`SELECT a.id,a.username,a.daily_limit_minutes FROM accounts a
      WHERE a.role='student' AND NOT EXISTS(SELECT 1 FROM billing_settings b WHERE b.user_id=a.id AND b.mode='billing')`).all() as { id: string; username: string; daily_limit_minutes: number }[];
    let updated = 0;
    for (const target of targets) {
      if (target.daily_limit_minutes === 60) continue;
      db.prepare("UPDATE accounts SET daily_limit_minutes=60 WHERE id=?").run(target.id);
      audit(db, target.id, "admin_quota", now, "local");
      db.prepare(`INSERT INTO activity_log(at,actor_name,actor_role,target_id,target_name,action,category,status,ip,detail)
        VALUES(?,'本地管理员操作','service',?,?,'admin_account_quota','system',200,'local',?)`).run(now, target.id, target.username, JSON.stringify({ previousDailyLimitMinutes: target.daily_limit_minutes, dailyLimitMinutes: 60, source: "all_daily_accounts_60" }));
      updated++;
    }
    return { dailyAccounts: targets.length, updated, already60: targets.length - updated,
      billingPreserved: (db.prepare("SELECT count(*) n FROM accounts a JOIN billing_settings b ON b.user_id=a.id WHERE a.role='student' AND b.mode='billing'").get() as { n: number }).n };
  }).immediate();
}
export function validLimit(value: unknown): value is number { return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1440; }
export function validNotice(value: unknown): value is string {
  return typeof value === "string" && [...value].length <= 300 && ![...value].some(char => { const code = char.charCodeAt(0); return code < 32 && code !== 9 && code !== 10 || code === 127; });
}
export function parseReport(value: unknown, now: number): QuotaReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const report = value as QuotaReport;
  if (typeof report.meterId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(report.meterId) || !Array.isArray(report.days) || report.days.length > 2) return null;
  const day = quotaDay(now), seen = new Set<number>();
  for (const entry of report.days) {
    if (!entry || !Number.isSafeInteger(entry.day) || entry.day < 0 || entry.day > day || seen.has(entry.day) || !Number.isSafeInteger(entry.usedMs) || entry.usedMs < 0 || entry.usedMs > DAY_MS) return null;
    seen.add(entry.day);
  }
  return { meterId: report.meterId, days: report.days.filter(entry => entry.day >= day - 1) };
}
// Caller owns the account/session transaction. Reports can only increase usage.
export function recordQuota(db: Store, userId: string, report: QuotaReport, now: number) {
  for (const entry of report.days) db.prepare(`INSERT INTO quota_meters(user_id,meter_id,day,used_ms,updated_at) VALUES(?,?,?,?,?)
    ON CONFLICT(user_id,meter_id,day) DO UPDATE SET used_ms=MAX(used_ms,excluded.used_ms),updated_at=excluded.updated_at`)
    .run(userId, report.meterId, entry.day, entry.usedMs, now);
}
export function quotaSnapshot(db: Store, userId: string, now: number, meterId = "") {
  const day = quotaDay(now);
  const account = db.prepare("SELECT daily_limit_minutes,quota_notice,account_notice FROM accounts WHERE id=?").get(userId) as { daily_limit_minutes: number; quota_notice: string; account_notice: string };
  const usedMs = (db.prepare("SELECT COALESCE(SUM(used_ms),0) n FROM quota_meters WHERE user_id=? AND day=?").get(userId, day) as { n: number }).n;
  const reportedMs = (db.prepare("SELECT used_ms FROM quota_meters WHERE user_id=? AND meter_id=? AND day=?").get(userId, meterId, day) as { used_ms: number } | undefined)?.used_ms ?? 0;
  const limitMs = account.daily_limit_minutes * 60_000;
  return { day, limitMs, usedMs, remainingMs: Math.max(0, limitMs - usedMs), meterId, reportedMs, notice: account.quota_notice, notification: account.account_notice };
}
