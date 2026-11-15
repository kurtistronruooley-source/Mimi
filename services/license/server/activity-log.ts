import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isIP } from "node:net";
import { performance } from "node:perf_hooks";
import { digest, getAccount, usernameValid, type Store } from "./store.js";

type Identity = { id: string; username: string; role: string };
type Context = { started: number; actor?: Identity; attempted: string; targetId: string; target: string; action: string; category: string; version: string; reason: string; detail: string };
export const LOG_RETENTION_DAYS = 90;
export const LOG_ROW_LIMIT = 200_000;
export function maintainActivityLog(db: Store, now: number) {
  db.prepare("DELETE FROM activity_log WHERE at<?").run(now - LOG_RETENTION_DAYS * 86400_000);
  db.prepare("DELETE FROM activity_log WHERE seq <= COALESCE((SELECT seq FROM activity_log ORDER BY seq DESC LIMIT 1 OFFSET ?),0)").run(LOG_ROW_LIMIT);
}
export function recordServiceActivity(db: Store, action: "service_started" | "service_stopped", now: number) {
  db.prepare("INSERT INTO activity_log(at,actor_name,actor_role,action,category,status,ip) VALUES(?,'授权服务','service',?,'system',200,'local')").run(now, action);
}
const actions: Record<string, string> = {
  "/api/v1/admin/speech": "admin_speech_configuration",
  "/api/v1/admin/cockpit": "admin_cockpit", "/api/v1/admin/cockpit/:id/ips": "admin_cockpit_ips",
  "/api/v1/login": "client_login", "/api/v1/takeover": "client_takeover", "/api/v1/logout": "client_logout",
  "/api/v1/password": "client_password", "/api/v1/heartbeat": "client_heartbeat", "/api/v1/client-policy": "client_update_check",
  "/api/v1/releases/:version/installer": "client_download",
  "/api/v1/admin/setup": "admin_setup", "/api/v1/admin/login": "admin_login", "/api/v1/admin/logout": "admin_logout",
  "/api/v1/admin/me": "admin_session", "/api/v1/admin/accounts": "admin_accounts",
  "/api/v1/admin/accounts/:id": "admin_account", "/api/v1/admin/accounts/:id/events": "admin_account_history",
  "/api/v1/admin/keys": "admin_keys", "/api/v1/admin/keys/:id": "admin_key", "/api/v1/admin/keys/:id/leases": "admin_key_leases",
  "/api/v1/admin/releases": "admin_releases", "/api/v1/admin/releases/:version": "admin_release_upload",
  "/api/v1/admin/release-policy": "admin_update_policy", "/api/v1/admin/logs": "admin_logs",
  "/api/v1/admin/authorization-messages": "admin_authorization_messages",
  "/api/v1/admin/accounts/:id/billing": "admin_billing",
};
const mutationActions = new Set(["ownerName", "expiry", "quota", "disable", "enable", "resetPassword", "revoke", "delete", "release", "save"]);
const bodyOf = (request: FastifyRequest) => request.body && typeof request.body === "object" && !Array.isArray(request.body) && !Buffer.isBuffer(request.body) ? request.body as Record<string, unknown> : {};
const sources = new Set(["none", "system", "microphone", "both"]);
const version = (value: unknown) => typeof value === "string" && /^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(value) ? value : "";
const safeLabel = (value: string) => /sk-|ws-|Bearer/i.test(value) || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) ? "[已隐藏]" : value.slice(0, 80);

export function registerActivityLog(app: FastifyInstance, db: Store, now: () => number, ipOf: (request: FastifyRequest) => string, authorize: (request: FastifyRequest, reply: FastifyReply) => unknown) {
  const contexts = new WeakMap<FastifyRequest, Context>();
  let writable = true, writes = 0;
  const account = (id: string) => db.prepare("SELECT id,username,role FROM accounts WHERE id=?").get(id) as Identity | undefined;
  function identify(request: FastifyRequest, ctx: Context) {
    const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];
    const admin = request.cookies.tc_admin;
    const isAdmin = (request.routeOptions.url ?? "").startsWith("/api/v1/admin/");
    const row = isAdmin && typeof admin === "string" && /^[A-Za-z0-9_-]{43}$/.test(admin)
      ? db.prepare("SELECT user_id FROM admin_sessions WHERE token_hash=?").get(digest(admin)) as { user_id: string } | undefined
      : !isAdmin && token ? db.prepare("SELECT user_id FROM sessions WHERE token_hash=?").get(digest(token)) as { user_id: string } | undefined : undefined;
    if (row) ctx.actor = account(row.user_id);
  }
  app.addHook("onRequest", async request => {
    const route = request.routeOptions.url ?? "";
    // Update polling is not an account operation; omit it, including failures.
    if (route === "/api/v1/client-policy") return;
    if (!route.startsWith("/api/v1/") && !request.url.startsWith("/api/v1/")) return;
    const ctx: Context = { started: performance.now(), attempted: "", targetId: "", target: "", action: actions[route] ?? "api_unknown", category: route.startsWith("/api/v1/admin/") ? request.method === "GET" ? "read" : "admin" : "client", version: "", reason: "", detail: "" };
    identify(request, ctx); contexts.set(request, ctx);
  });
  app.addHook("preHandler", async request => {
    const ctx = contexts.get(request); if (!ctx) return;
    const body = bodyOf(request), route = request.routeOptions.url ?? "", params = request.params as Record<string, string>;
    ctx.version = version(body.version);
    if (["client_login", "admin_login", "admin_setup"].includes(ctx.action) && usernameValid(body.username)) ctx.attempted = safeLabel(body.username);
    if (ctx.action === "client_takeover" && typeof body.challenge === "string" && /^[A-Za-z0-9_-]{43}$/.test(body.challenge)) {
      const pending = db.prepare("SELECT user_id,version FROM takeovers WHERE challenge_hash=? AND expires_at>?").get(digest(body.challenge), now()) as { user_id: string; version: string } | undefined;
      if (pending) { ctx.actor = account(pending.user_id); ctx.version = version(pending.version); }
    }
    if (route.includes("/accounts/:id")) { const target = account(params.id); if (target) { ctx.targetId = target.id; ctx.target = safeLabel(target.username); } }
    if (route.includes("/keys/:id")) {
      const key = db.prepare("SELECT id FROM provider_keys WHERE id=?").get(params.id) as { id: string } | undefined;
      // Use internal ID, not a user-controlled name or credential.
      if (key) { ctx.targetId = key.id; ctx.target = `Key ${key.id}`; }
    }
    if (request.method === "POST" && ["admin_account", "admin_key"].includes(ctx.action) && mutationActions.has(String(body.action))) ctx.action += `_${String(body.action)}`;
    if (ctx.action === "admin_key_release" && typeof body.accountId === "string") {
      const target = account(body.accountId);
      if (target) ctx.target += ` / ${safeLabel(target.username)}`;
    }
    if (ctx.action === "admin_accounts" && request.method === "POST") { ctx.action = "admin_account_create"; if (usernameValid(body.username)) ctx.target = safeLabel(body.username); }
    if (ctx.action === "admin_keys" && request.method === "POST") ctx.action = "admin_key_create";
    if (ctx.action === "admin_account_expiry" && Number.isSafeInteger(body.expiresAt)) ctx.detail = JSON.stringify({ expiresAt: body.expiresAt });
    if (ctx.action === "admin_account_quota" && Number.isSafeInteger(body.dailyLimitMinutes)) ctx.detail = JSON.stringify({ dailyLimitMinutes: body.dailyLimitMinutes });
    if (ctx.action === "admin_update_policy") ctx.detail = JSON.stringify({ latest: version(body.latest), minimum: version(body.minimum) });
    if (["client_download", "admin_release_upload", "admin_release_replace"].includes(ctx.action)) ctx.version = version(params.version);
    if (ctx.action === "admin_release_upload" && request.method === "POST" && db.prepare("SELECT 1 FROM releases WHERE version=?").get(params.version)) ctx.action = "admin_release_replace";
    if (ctx.action === "client_heartbeat" && ctx.actor) {
      const session = db.prepare("SELECT audio_sources,translating,version FROM sessions WHERE user_id=?").get(ctx.actor.id) as { audio_sources: string; translating: number; version: string } | undefined;
      const source = sources.has(String(body.audioSources)) ? String(body.audioSources) : "none", translating = body.translating === true;
      ctx.version = version(session?.version);
      ctx.detail = JSON.stringify({ audioSources: source, translating });
      if (session && !!session.translating !== translating) ctx.action = translating ? "client_translation_started" : "client_translation_stopped";
      else if (session && session.audio_sources !== source) ctx.action = "client_state_changed";
    }
  });
  app.addHook("onSend", async (request, reply, payload) => {
    const ctx = contexts.get(request);
    if (ctx && reply.statusCode >= 400 && typeof payload === "string" && payload.length < 4096) {
      try { const code = JSON.parse(payload).code; if (typeof code === "string" && /^[a-z_]{1,64}$/.test(code)) ctx.reason = code; } catch { /* No raw error/body logging. */ }
    }
    return payload;
  });
  app.addHook("onResponse", async (request, reply) => {
    const ctx = contexts.get(request); if (!ctx) return;
    try {
      const status = reply.statusCode;
      // Preserve changes and failures, not repetitive successful presence checks.
      if (ctx.action === "client_heartbeat" && status < 400) return;
      if (ctx.attempted && (status < 400 || status === 409 && ctx.reason === "takeover_required")) {
        const found = getAccount(db, ctx.attempted); if (found) ctx.actor = { id: found.id, username: found.username, role: found.role };
      }
      const ip = ipOf(request);
      const route = request.routeOptions.url ?? "";
      db.prepare(`INSERT INTO activity_log(at,actor_id,actor_name,actor_role,attempted_name,target_id,target_name,action,category,status,reason,ip,duration_ms,version,detail,method,route)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(now(), ctx.actor?.id ?? "", ctx.actor ? safeLabel(ctx.actor.username) : "", ctx.actor?.role ?? "", ctx.attempted, ctx.targetId, ctx.target, ctx.action, ctx.category, status, ctx.reason, isIP(ip) ? ip : "unknown", Math.min(3600_000, Math.round(performance.now() - ctx.started)), ctx.version, ctx.detail, ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].includes(request.method) ? request.method : "OTHER", actions[route] ? route : "unmatched");
      writable = true;
      if (++writes % 1000 === 0) maintainActivityLog(db, now());
    } catch { writable = false; /* Audit failure must not interrupt an accepted audio session. */ }
  });
  app.get("/api/v1/admin/logs", async (request, reply) => {
    if (!authorize(request, reply)) return;
    const query = request.query as Record<string, unknown>;
    const readInt = (key: string) => query[key] === undefined || query[key] === "" ? undefined : typeof query[key] === "string" && /^\d{1,16}$/.test(query[key]) && Number.isSafeInteger(Number(query[key])) ? Number(query[key]) : NaN;
    const from = readInt("from"), to = readInt("to"), before = readInt("before");
    const search = typeof query.search === "string" ? query.search.trim() : "", category = query.category ?? "", result = query.result ?? "";
    if (search.length > 80 || [from, to, before].some(value => value !== undefined && !Number.isSafeInteger(value)) || from !== undefined && to !== undefined && from > to || !["", "client", "admin", "read", "system"].includes(String(category)) || !["", "success", "failure"].includes(String(result))) return reply.code(400).send({ code: "invalid_log_filter" });
    const conditions = ["1=1"], values: (string | number)[] = [];
    if (search) { conditions.push("(instr(lower(actor_name),lower(?))>0 OR instr(lower(attempted_name),lower(?))>0 OR instr(lower(target_name),lower(?))>0 OR instr(ip,?)>0 OR instr(action,?)>0)"); values.push(search, search, search, search, search); }
    if (category) { conditions.push("category=?"); values.push(String(category)); }
    if (result) conditions.push(result === "success" ? "status<400" : "status>=400");
    if (from !== undefined) { conditions.push("at>=?"); values.push(from); }
    if (to !== undefined) { conditions.push("at<=?"); values.push(to); }
    const pageSize = 20;
    const snapshot = db.transaction(() => {
      // Count the entire filtered result, not only records older than this page.
      const total = (db.prepare(`SELECT COUNT(*) AS count FROM activity_log WHERE ${conditions.join(" AND ")}`).get(...values) as { count: number }).count;
      const overallTotal = (db.prepare("SELECT COUNT(*) AS count FROM activity_log").get() as { count: number }).count;
      const pageConditions = [...conditions], pageValues = [...values];
      if (before !== undefined) { pageConditions.push("seq<?"); pageValues.push(before); }
      const rows = db.prepare(`SELECT seq,at,actor_name AS actorName,actor_role AS actorRole,attempted_name AS attemptedName,target_name AS targetName,action,category,status,reason,ip,duration_ms AS durationMs,version,detail,method,route FROM activity_log WHERE ${pageConditions.join(" AND ")} ORDER BY seq DESC LIMIT ?`).all(...pageValues, pageSize + 1) as { seq: number }[];
      const events = rows.slice(0, pageSize);
      return { events, nextBefore: rows.length > pageSize ? events.at(-1)!.seq : null, total, overallTotal };
    }).deferred();
    return { ...snapshot, pageSize, writable, retentionDays: LOG_RETENTION_DAYS, maxRows: LOG_ROW_LIMIT, serverTime: now() };
  });
}
