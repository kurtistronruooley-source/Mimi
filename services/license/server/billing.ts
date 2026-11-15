import { randomUUID } from "node:crypto";
import { audit, type Store } from "./store.js";

export const BILLING_VERSION = "1.2.4";
export const DEFAULT_RATE_CENTS = 200;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
export class BillingError extends Error { constructor(public code: string) { super(code); } }
type Settings = { mode: "daily" | "billing"; next_rate: number; revision: number };
type Cycle = { id: string; user_id: string; name: string; started_at: number; ended_at: number | null; rate_cents: number };
type Slice = { seq: number; start: number; end: number };
export type BillingReport = { protocol: 1; meterId: string; slices: Slice[] };
export function installBilling(db: Store) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS billing_settings(user_id TEXT PRIMARY KEY REFERENCES accounts(id),mode TEXT NOT NULL CHECK(mode IN ('daily','billing')),next_rate INTEGER NOT NULL,revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS billing_cycles(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES accounts(id),name TEXT NOT NULL,started_at INTEGER NOT NULL,ended_at INTEGER,rate_cents INTEGER NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS billing_current ON billing_cycles(user_id) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS billing_history ON billing_cycles(user_id,started_at);
    CREATE TABLE IF NOT EXISTS billing_slices(user_id TEXT NOT NULL REFERENCES accounts(id),meter_id TEXT NOT NULL,seq INTEGER NOT NULL,started_at INTEGER NOT NULL,ended_at INTEGER NOT NULL,counted_end INTEGER NOT NULL,PRIMARY KEY(user_id,meter_id,seq));
    CREATE INDEX IF NOT EXISTS billing_intervals ON billing_slices(user_id,started_at,ended_at);
    CREATE TABLE IF NOT EXISTS billing_acks(user_id TEXT NOT NULL,meter_id TEXT NOT NULL,ack_seq INTEGER NOT NULL,PRIMARY KEY(user_id,meter_id));
    CREATE TABLE IF NOT EXISTS billing_operations(user_id TEXT NOT NULL,operation_id TEXT NOT NULL,request TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(user_id,operation_id));
    CREATE TABLE IF NOT EXISTS billing_changes(id TEXT PRIMARY KEY,user_id TEXT NOT NULL,actor_id TEXT NOT NULL,at INTEGER NOT NULL,ip TEXT NOT NULL,action TEXT NOT NULL,detail TEXT NOT NULL);
  `);
  for (const table of ["sessions", "takeovers"]) {
    if (!(db.pragma(`table_info(${table})`) as { name: string }[]).some(c => c.name === "billing_meter_id")) db.exec(`ALTER TABLE ${table} ADD COLUMN billing_meter_id TEXT NOT NULL DEFAULT ''`);
  }
}
export function billingSettings(db: Store, userId: string): Settings {
  return db.prepare("SELECT mode,next_rate,revision FROM billing_settings WHERE user_id=?").get(userId) as Settings | undefined ?? { mode: "daily", next_rate: DEFAULT_RATE_CENTS, revision: 0 };
}
export function parseBillingReport(value: unknown, now: number): BillingReport {
  const r = value as BillingReport;
  if (!r || r.protocol !== 1 || typeof r.meterId !== "string" || !UUID.test(r.meterId) || !Array.isArray(r.slices) || r.slices.length > 64) throw new BillingError("invalid_billing_report");
  const seen = new Set<number>();
  for (const s of r.slices) {
    if (!s || !Number.isSafeInteger(s.seq) || s.seq < 1 || seen.has(s.seq) || !Number.isSafeInteger(s.start) || !Number.isSafeInteger(s.end) || s.start < 0 || s.end <= s.start || s.end - s.start > 3600_000 || s.end > now + 2000) throw new BillingError("invalid_billing_report");
    seen.add(s.seq);
  }
  return r;
}
function ack(db: Store, userId: string, meterId: string) {
  return (db.prepare("SELECT ack_seq FROM billing_acks WHERE user_id=? AND meter_id=?").get(userId,meterId) as {ack_seq:number}|undefined)?.ack_seq ?? 0;
}
function used(db: Store, cycle: Cycle) {
  const rows = db.prepare(`SELECT MAX(started_at,?) start,MIN(counted_end,?) end FROM billing_slices
    WHERE user_id=? AND ended_at>? AND started_at<? ORDER BY started_at,ended_at`).all(cycle.started_at, cycle.ended_at ?? Number.MAX_SAFE_INTEGER, cycle.user_id, cycle.started_at, cycle.ended_at ?? Number.MAX_SAFE_INTEGER) as { start: number; end: number }[];
  let total = 0, end = cycle.started_at;
  for (const r of rows) { if (r.end > r.start && r.end > end) { total += r.end - Math.max(end, r.start); end = r.end; } }
  return total;
}
export function amountCents(usedMs: number, rateCents: number) {
  return Number((BigInt(usedMs) * BigInt(rateCents) + 1800_000n) / 3600_000n);
}
function cycleView(db: Store, c: Cycle) { const usedMs = used(db, c); return { id: c.id, name: c.name, startedAt: c.started_at, endedAt: c.ended_at, rateCents: c.rate_cents, usedMs, amountCents: amountCents(usedMs, c.rate_cents) }; }
export function recordBilling(db: Store, userId: string, report: BillingReport, now: number) {
  const expires = (db.prepare("SELECT expires_at FROM accounts WHERE id=?").get(userId) as { expires_at: number }).expires_at;
  const insert = db.prepare("INSERT INTO billing_slices VALUES(?,?,?,?,?,?)");
  const revised = new Map<string, ReturnType<typeof cycleView>>();
  for (const s of report.slices) {
    const prior = db.prepare("SELECT started_at,ended_at FROM billing_slices WHERE user_id=? AND meter_id=? AND seq=?").get(userId, report.meterId, s.seq) as { started_at: number; ended_at: number } | undefined;
    if (prior) { if (prior.started_at !== s.start || prior.ended_at !== s.end) throw new BillingError("billing_sequence_conflict"); continue; }
    for (const c of db.prepare("SELECT * FROM billing_cycles WHERE user_id=? AND ended_at IS NOT NULL AND ended_at>? AND started_at<?").all(userId, s.start, s.end) as Cycle[]) {
      if (!revised.has(c.id)) revised.set(c.id, cycleView(db, c));
    }
    insert.run(userId, report.meterId, s.seq, s.start, s.end, Math.min(s.end, expires));
  }
  for (const [id, before] of revised) {
    const after = cycleView(db, db.prepare("SELECT * FROM billing_cycles WHERE id=?").get(id) as Cycle);
    if (before.usedMs !== after.usedMs) db.prepare("INSERT INTO billing_changes VALUES(?,?,'client',?,'','late_report',?)").run(randomUUID(), userId, now, JSON.stringify({ cycleId: id, before, after }));
  }
  let contiguous=ack(db,userId,report.meterId);
  const exists=db.prepare("SELECT 1 FROM billing_slices WHERE user_id=? AND meter_id=? AND seq=?");
  while(exists.get(userId,report.meterId,contiguous+1)) contiguous++;
  db.prepare("INSERT INTO billing_acks VALUES(?,?,?) ON CONFLICT(user_id,meter_id) DO UPDATE SET ack_seq=excluded.ack_seq").run(userId,report.meterId,contiguous);
}
export function billingSnapshot(db: Store, userId: string, meterId = "") {
  const settings = billingSettings(db, userId);
  const c = db.prepare("SELECT * FROM billing_cycles WHERE user_id=? AND ended_at IS NULL").get(userId) as Cycle | undefined;
  return { protocol: 1, mode: settings.mode, revision: settings.revision, meterId, ackSeq: ack(db, userId, meterId), period: c ? { id: c.id, name: c.name, startedAt: c.started_at, usedMs: used(db, c) } : null };
}
export function billingAdmin(db: Store, userId: string) {
  const settings = billingSettings(db, userId);
  const cycles = db.prepare("SELECT * FROM billing_cycles WHERE user_id=? ORDER BY started_at DESC,id LIMIT 100").all(userId) as Cycle[];
  return { mode: settings.mode, revision: settings.revision, nextRateCents: settings.next_rate, cycles: cycles.map(c => cycleView(db, c)), sync: "provisional" as const,
    changes: db.prepare("SELECT at,actor_id AS actorId,action,detail FROM billing_changes WHERE user_id=? ORDER BY at DESC LIMIT 100").all(userId) };
}
export function changeBilling(db: Store, userId: string, body: Record<string, unknown>, now: number, actor: string, ip: string) {
  if (typeof body.operationId !== "string" || !UUID.test(body.operationId) || !Number.isSafeInteger(body.expectedRevision) || !["configure", "reset"].includes(String(body.action))) throw new BillingError("invalid_billing_configuration");
  if (body.confirm !== true || !["daily", "billing"].includes(String(body.mode)) || !Number.isSafeInteger(body.rateCents) || Number(body.rateCents) < 0 || Number(body.rateCents) > 100_000_000 || typeof body.name !== "string" || [...body.name].length > 80 || [...body.name].some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127)) throw new BillingError("invalid_billing_configuration");
  const request = JSON.stringify([body.action,body.mode,body.rateCents,body.name,body.expectedRevision]);
  return db.transaction(() => {
    const prior = db.prepare("SELECT request,result FROM billing_operations WHERE user_id=? AND operation_id=?").get(userId, body.operationId) as { request: string; result: string } | undefined;
    if (prior) { if (prior.request !== request) throw new BillingError("billing_operation_conflict"); return JSON.parse(prior.result) as ReturnType<typeof billingAdmin>; }
    const before = billingSettings(db, userId);
    if (body.expectedRevision !== before.revision) throw new BillingError("billing_revision_conflict");
    const session = db.prepare("SELECT version FROM sessions WHERE user_id=?").get(userId) as { version: string } | undefined;
    const supported = session && session.version.split('.').map(Number);
    if (body.mode !== before.mode && supported && (supported[0] < 1 || supported[0] === 1 && supported[1] < 2 || supported[0] === 1 && supported[1] === 2 && supported[2] < 4)) throw new BillingError("billing_legacy_session");
    const release = db.prepare("SELECT 1 FROM releases WHERE version=?").get(BILLING_VERSION);
    if (body.mode === "billing" && before.mode !== "billing" && !release) throw new BillingError("billing_release_required");
    if (body.action === "reset" && (before.mode !== "billing" || body.mode !== "billing")) throw new BillingError("invalid_billing_configuration");
    const current = db.prepare("SELECT * FROM billing_cycles WHERE user_id=? AND ended_at IS NULL").get(userId) as Cycle | undefined;
    const newPeriod = before.mode !== body.mode || body.action === "reset";
    if (newPeriod && current && current.started_at >= now) throw new BillingError("billing_revision_conflict");
    if (newPeriod && current) db.prepare("UPDATE billing_cycles SET ended_at=? WHERE id=?").run(now, current.id);
    if (newPeriod && body.mode === "billing") db.prepare("INSERT INTO billing_cycles VALUES(?,?,?,?,NULL,?)").run(randomUUID(), userId, (body.name as string).trim(), now, body.rateCents);
    db.prepare("INSERT INTO billing_settings VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET mode=excluded.mode,next_rate=excluded.next_rate,revision=excluded.revision").run(userId, body.mode, body.rateCents, before.revision + 1);
    db.prepare("INSERT INTO billing_changes VALUES(?,?,?,?,?,?,?)").run(randomUUID(), userId, actor, now, ip, String(body.action), JSON.stringify({ before, after: billingSettings(db, userId), archived: current && newPeriod ? cycleView(db, current) : null }));
    const result = billingAdmin(db, userId);
    db.prepare("INSERT INTO billing_operations VALUES(?,?,?,?)").run(userId, body.operationId, request, JSON.stringify(result));
    audit(db, userId, `admin_billing_${String(body.action)}`, now, ip);
    return result;
  }).immediate();
}
