import Fastify, { type FastifyRequest, type FastifyReply } from "fastify";
import cookie from "@fastify/cookie";
import serveStatic from "@fastify/static";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { resolve } from "node:path";
import * as argon2 from "argon2";
import { KeyPool, PoolError } from "./key-pool.js";
import { runKeyHealthCheck, type KeyHealthProbe } from "./key-health.js";
import type { SpeechConfiguration } from "./speech.js";
import type { ProxyPool } from "./proxy-pool.js";
import { registerActivityLog } from "./activity-log.js";
import { registerCockpit } from "./cockpit.js";
import { defaultAccountExpiry } from "./account-defaults.js";
import { publishRelease } from "./release.js";
import { BillingError, BILLING_VERSION, billingCapStatus, billingSettings, billingSnapshot, billingAdmin, changeBilling, formatCapHours, markBillingCapStopped, parseBillingReport, recordBilling } from "./billing.js";
import { DEFAULT_DAILY_LIMIT_MINUTES, DEFAULT_QUOTA_NOTICE, parseReport, quotaSnapshot, recordQuota, validLimit, validNotice } from "./quota.js";
import { accountProblem, adminPasswordValid, audit, authorizationMessages, authorizationMessageValid, AUTHORIZATION_MESSAGE_CODES, digest, generateAccountPassword, getAccount, hashPassword, ownerNameValid, passwordValid, providerRouteValid, revoke, secret, throttle, usernameValid, updateAuthorizationMessages, type Account, type LicenseSession, type ProviderRoute, type Store } from "./store.js";

type Body = Record<string, unknown>;
type AdminSession = { token_hash: string; user_id: string; csrf_hash: string; created_at: number; last_seen: number };
export type AppOptions = { db: Store; origin: string; webRoot?: string; releaseRoot?: string; now?: () => number; trustedTunnel?: boolean; keyPool?: KeyPool; speech?: SpeechConfiguration; proxyPool?: ProxyPool; keyHealthProbe?: KeyHealthProbe; keyHealthConfirmDelayMs?: number };
const validVersion = (value: unknown): value is string => typeof value === "string" && /^(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})\.(0|[1-9]\d{0,3})(\.(0|[1-9]\d{0,3}))?$/.test(value);
// Desktop versions 1.2.0..1.3.8 hold `self.state` mutex across `self.publish()`
// inside `set_required_update()`, causing a permanent self-deadlock on HTTP 426.
const hasSetRequiredUpdateDeadlock = (version: string) =>
  compareVersion(version, "1.2.0") >= 0 && compareVersion(version, "1.3.9") < 0;

const compareVersion = (a: string, b: string) => { const aa = a.split(".").map(Number), bb = b.split(".").map(Number); for (let n = 0; n < 4; n++) { const av = aa[n] ?? 0, bv = bb[n] ?? 0; if (av !== bv) return av - bv; } return 0; };
const digestBuffer = (value: Buffer) => createHash("sha256").update(value).digest("hex");
const sameHash = (a: string, b: string) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(b));
const bodyOf = (request: FastifyRequest): Body => request.body && typeof request.body === "object" && !Array.isArray(request.body) ? request.body as Body : {};
const versionOf = (body: Body) => typeof body.version === "string" && /^\d+\.\d+\.\d+(\.\d+)?$/.test(body.version) ? body.version : "unknown";
const bearer = (request: FastifyRequest) => /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? "")?.[1];

export async function createApp(options: AppOptions) {
  const { db, origin } = options;
  const now = options.now ?? Date.now;
  const app = Fastify({ logger: false, bodyLimit: 8 * 1024, requestTimeout: 10_000, connectionTimeout: 10_000 });
  const proxySwitchAt = new Map<string, number>();
  const problem = (reply: FastifyReply, code: string, status = 400) => {
    const messages = authorizationMessages(db);
    const message = (AUTHORIZATION_MESSAGE_CODES as readonly string[]).includes(code) ? messages[code as keyof typeof messages] : undefined;
    reply.code(status).send({ code, ...(message ? { message } : {}) });
  };
  app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: 64 * 1024 * 1024 }, (_request, body, done) => done(null, body));
  await app.register(cookie);
  // Only the loopback tunnel origin may supply this header. No public host port.
  const ipOf = (request: FastifyRequest) => {
    const value = options.trustedTunnel ? request.headers["cf-connecting-ip"] : request.ip;
    return typeof value === "string" && /^[a-fA-F0-9:.]{3,64}$/.test(value) ? value : "unknown";
  };
  // Register before security hooks so denied requests also have a safe context.
  registerActivityLog(app, db, now, ipOf, adminSession);
  registerCockpit(app, db, now, adminSession);
  app.addHook("onRequest", async (request, reply) => {
    options.keyPool?.releaseIdle(now());
    reply.headers({ "cache-control": "no-store, private", "pragma": "no-cache", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "referrer-policy": "no-referrer", "permissions-policy": "camera=(), microphone=(), geolocation=()", "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'" });
    if (request.url.startsWith("/api/v1/admin/") && request.method !== "GET") {
      if (request.headers.origin !== origin || request.headers["x-teacher-cui-admin"] !== "1") return problem(reply, "invalid_origin", 403);
      if (!["/api/v1/admin/login", "/api/v1/admin/setup"].includes(request.url) && !adminSession(request, reply, true)) return;
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof BillingError) return problem(reply, error.code, error.code.includes("conflict") ? 409 : 400);
    if (error instanceof PoolError) return problem(reply, error.code, ["key_store_unavailable", "key_capacity_exhausted"].includes(error.code) ? 503 : 400);
    problem(reply, "request_failed");
  });
  const limited = (request: FastifyRequest, reply: FastifyReply, username: unknown) => {
    const safeUser = typeof username === "string" ? username.toLowerCase().slice(0, 48) : "invalid";
    const ip = ipOf(request), time = now();
    const allowed = throttle(db, `ip:${ip}`, 30, time) && throttle(db, `account:${digest(safeUser)}`, 10, time);
    if (!allowed) { reply.header("retry-after", "60"); problem(reply, "rate_limited", 429); }
    return allowed;
  };
  app.get("/api/v1/admin/speech", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    if (!options.speech) throw new PoolError("key_store_unavailable");
    return options.speech.status();
  });
  app.post("/api/v1/admin/speech", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    if (!options.speech) throw new PoolError("key_store_unavailable");
    const body = bodyOf(request);
    return options.speech.save(body.key, body.region);
  });
  // Equal-cost unknown-account checks avoid a cheap username enumeration oracle.
  const dummyHash = await hashPassword(secret());
  const verify = async (account: Account | undefined, password: unknown) => {
    if (typeof password !== "string" || [...password].length > 128) return false;
    return argon2.verify(account?.password_hash ?? dummyHash, password).catch(() => false);
  };
  const accountById = (id: string) => db.prepare("SELECT * FROM accounts WHERE id=?").get(id) as Account | undefined;
  const sessionResponse = (account: Account, token?: string, meterId = "", billingMeter = "") => ({ ...(token ? { token } : {}), username: account.username, expiresAt: account.expires_at, serverTime: now(), messages: authorizationMessages(db), quota: quotaSnapshot(db, account.id, now(), meterId), ...(billingMeter ? { billing: billingSnapshot(db, account.id, billingMeter) } : {}) });
  function billingRequired(accountId: string, version: string, reply: FastifyReply) {
    if (billingSettings(db, accountId).mode !== "billing" || compareVersion(version, BILLING_VERSION) >= 0) return false;
    const release = db.prepare("SELECT version,sha256,bytes FROM releases WHERE version=?").get(BILLING_VERSION) as { version: string; sha256: string; bytes: number } | undefined;
    reply.code(426).send({ code: "update_required", message: authorizationMessages(db).update_required, ...(release ? { update: { ...release, required: true } } : {}) }); return true;
  }
  function enforceBillingCap(accountId: string, time: number, reply: FastifyReply) {
    const cap = billingCapStatus(db, accountId);
    if (!cap.exceeded) return false;
    markBillingCapStopped(db, accountId, time, cap.limitMinutes, cap.usedMs);
    revoke(db, accountId, "account_disabled", time);
    reply.code(403).send({
      code: "account_disabled",
      message: `当前总计费周期时长（${formatCapHours(cap.limitMinutes)}）已用完，账号已自动停止使用，请联系管理员续期或开启新周期。`,
    });
    return true;
  }
  function receiveBilling(userId: string, body: Body, time: number, version: string) {
    if (body.billingReport === undefined) { if (compareVersion(version, BILLING_VERSION) >= 0) throw new BillingError("invalid_billing_report"); return ""; }
    const report = parseBillingReport(body.billingReport, time);
    recordBilling(db, userId, report, time); return report.meterId;
  }
  function issue(account: Account, ip: string, version: string, action: string, meterId = "", billingMeter = "") {
    const needsKey = compareVersion(version, "1.2.0") >= 0;
    if (needsKey && !options.keyPool) throw new PoolError("key_store_unavailable");
    const route: ProviderRoute = account.provider_route === "google" ? "google" : "alibaba";
    const credential = needsKey ? options.keyPool!.select(account.id, now(), route) : undefined;
    const token = secret(), time = now();
    revoke(db, account.id, "session_taken_over", time);
    db.prepare("INSERT INTO sessions(token_hash,user_id,last_seen,created_at,ip,version,quota_meter_id) VALUES(?,?,?,?,?,?,?)").run(digest(token), account.id, time, time, ip, version, meterId);
    db.prepare("UPDATE sessions SET billing_meter_id=? WHERE token_hash=?").run(billingMeter, digest(token));
    audit(db, account.id, action, time, ip);
    if (credential) options.keyPool!.reserve(digest(token), credential, time);
    let speechCredential;
    // A damaged optional TTS configuration must not deny translation access.
    if (compareVersion(version, "1.2.6") >= 0) { try { speechCredential = options.speech?.issue(); } catch { /* Administrator status reports the configuration failure. */ } }
    let proxyNode;
    if (account.provider_route === "google" && compareVersion(version, "1.3.3.1") >= 0) {
      try { proxyNode = options.proxyPool?.assignForSession(digest(token), time); } catch { /* Optional proxy failure must not block login. */ }
    }
    const issuedUpdate = releaseFor(version, account.force_latest_version === 1);
    const safeIssuedUpdate = issuedUpdate?.required && hasSetRequiredUpdateDeadlock(version)
      ? { ...issuedUpdate, required: false }
      : issuedUpdate;
    return { ...sessionResponse(account, token, meterId, billingMeter), update: safeIssuedUpdate, ...(credential ? { credential } : {}), ...(speechCredential ? { speechCredential } : {}), ...(proxyNode ? { proxyNode } : {}) };
  }
  function clientSession(request: FastifyRequest, reply: FastifyReply) {
    const token = bearer(request);
    const session = token ? db.prepare("SELECT * FROM sessions WHERE token_hash=?").get(digest(token)) as LicenseSession | undefined : undefined;
    const account = session ? accountById(session.user_id) : undefined;
    const error = accountProblem(account, now());
    // Non-pool legacy sessions retain the original outage policy. Pool sessions
    // are retired after the idle deadline before a late heartbeat can revive them.
    if (error || !session) {
      const revoked = token ? db.prepare("SELECT reason FROM revocations WHERE token_hash=? AND until_at>?").get(digest(token), now()) as { reason: string } | undefined : undefined;
      problem(reply, revoked?.reason ?? error ?? "invalid_session", 401); return null;
    }
    return { session, account: account! };
  }
  function adminSession(request: FastifyRequest, reply: FastifyReply, mutation = false) {
    const token = request.cookies.tc_admin;
    const session = token && /^[A-Za-z0-9_-]{43}$/.test(token) ? db.prepare("SELECT * FROM admin_sessions WHERE token_hash=?").get(digest(token)) as AdminSession | undefined : undefined;
    const account = session ? accountById(session.user_id) : undefined;
    const time = now();
    if (!session || !account || account.role !== "admin" || account.disabled || session.created_at + 28_800_000 <= time || session.last_seen + 1_800_000 <= time) {
      problem(reply, "admin_login_required", 401); return null;
    }
    const csrf = request.headers["x-csrf-token"];
    if (mutation && (typeof csrf !== "string" || !sameHash(csrf, session.csrf_hash))) { problem(reply, "csrf_failed", 403); return null; }
    db.prepare("UPDATE admin_sessions SET last_seen=? WHERE token_hash=?").run(time, session.token_hash);
    return { session, account };
  }
  app.get("/health", async () => ({ status: "ok", version: "1.2.6" }));
  function releaseFor(version: string, forceLatest = false) {
    const policy = db.prepare("SELECT * FROM release_policy WHERE id=1").get() as { latest: string; minimum: string } | undefined;
    if (!policy || compareVersion(version, policy.latest) >= 0) return null;
    const release = db.prepare("SELECT * FROM releases WHERE version=?").get(policy.latest) as { version: string; sha256: string; bytes: number } | undefined;
    const effectiveMinimum = forceLatest ? policy.latest : policy.minimum;
    return release ? { version: release.version, sha256: release.sha256, bytes: release.bytes, required: compareVersion(version, effectiveMinimum) < 0 } : null;
  }
  app.post("/api/v1/client-policy", async (request, reply) => {
    const version = bodyOf(request).version;
    if (!validVersion(version)) return problem(reply, "invalid_version");
    return { update: releaseFor(version), messages: authorizationMessages(db), serverTime: now() };
  });
  app.get("/api/v1/releases/:version/installer", async (request, reply) => {
    const { version } = request.params as { version: string };
    if (!validVersion(version) || !options.releaseRoot) return problem(reply, "not_found", 404);
    const release = db.prepare("SELECT * FROM releases WHERE version=?").get(version) as { sha256: string; bytes: number } | undefined;
    const path = resolve(options.releaseRoot, `TeacherCui-Translate_${version}_x64-setup.exe`);
    if (!release || !existsSync(path)) return problem(reply, "not_found", 404);
    const etag = `"${release.sha256}"`;
    reply.removeHeader("pragma");
    reply.header("cache-control", "public, max-age=3600, s-maxage=86400");
    reply.header("cloudflare-cdn-cache-control", "public, max-age=86400");
    reply.header("etag", etag);
    reply.header("accept-ranges", "bytes");
    reply.header("content-type", "application/octet-stream");
    reply.header("content-disposition", `attachment; filename="TeacherCui-Translate_${version}_x64-setup.exe"`);
    if (request.headers["if-none-match"] === etag) return reply.code(304).send();
    const rangeHeader = typeof request.headers.range === "string" ? request.headers.range.trim() : "";
    if (rangeHeader) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      if (!match || (match[1] === "" && match[2] === "")) {
        reply.header("content-range", `bytes */${release.bytes}`);
        return reply.code(416).send();
      }
      let start: number, end: number;
      if (match[1] === "") {
        const suffix = Number(match[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) {
          reply.header("content-range", `bytes */${release.bytes}`);
          return reply.code(416).send();
        }
        start = Math.max(0, release.bytes - suffix);
        end = release.bytes - 1;
      } else {
        start = Number(match[1]);
        end = match[2] === "" ? release.bytes - 1 : Math.min(Number(match[2]), release.bytes - 1);
      }
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start >= release.bytes || start > end) {
        reply.header("content-range", `bytes */${release.bytes}`);
        return reply.code(416).send();
      }
      reply.code(206);
      reply.header("content-range", `bytes ${start}-${end}/${release.bytes}`);
      reply.header("content-length", String(end - start + 1));
      return reply.send(createReadStream(path, { start, end }));
    }
    reply.header("content-length", String(release.bytes));
    return reply.send(createReadStream(path));
  });

  app.post("/api/v1/login", async (request, reply) => {
    const body = bodyOf(request);
    if (!limited(request, reply, body.username)) return;
    const account = typeof body.username === "string" ? getAccount(db, body.username) : undefined;
    if (!await verify(account, body.password) || !account || account.role !== "student") return problem(reply, "invalid_credentials", 401);
    if (!validVersion(body.version)) return problem(reply, "invalid_version");
    const update = releaseFor(body.version, account.force_latest_version === 1);
    if (update?.required) {
      if (!hasSetRequiredUpdateDeadlock(body.version)) {
        return reply.code(426).send({ code: "update_required", message: authorizationMessages(db).update_required, update });
      }
      const globalUpdate = releaseFor(body.version, false);
      if (globalUpdate?.required) {
        return reply.code(403).send({
          code: "version_upgrade_pending",
          message: `检测到必须更新至 ${update.version}，请等待几秒或重启软件自动弹出更新下载界面。`,
        });
      }
      // Per-account force update on a legacy client: allow login with required=false
      // so the first heartbeat can safely deliver update.required=true via HTTP 200
      // without triggering the client's 426 set_required_update() deadlock.
    }
    const report = body.quotaReport === undefined ? null : parseReport(body.quotaReport, now());
    if (body.quotaReport !== undefined && !report || compareVersion(body.version, "1.2.2") >= 0 && !report) return problem(reply, "invalid_usage_report");
    return db.transaction(() => {
      const current = accountById(account.id), error = accountProblem(current, now());
      if (error) return problem(reply, error, 403);
      if (current!.password_hash !== account.password_hash) return problem(reply, "invalid_credentials", 401);
      if (billingRequired(account.id, versionOf(body), reply)) return;
      const billingMeter = receiveBilling(account.id, body, now(), versionOf(body));
      if (enforceBillingCap(account.id, now(), reply)) return;
      if (report) recordQuota(db, account.id, report, now());
      const active = db.prepare("SELECT * FROM sessions WHERE user_id=?").get(account.id) as LicenseSession | undefined;
      if (active) {
        const challenge = secret();
        db.prepare("DELETE FROM takeovers WHERE user_id=?").run(account.id);
        db.prepare("INSERT INTO takeovers(challenge_hash,user_id,previous_hash,password_hash,expires_at,ip,version,quota_meter_id) VALUES(?,?,?,?,?,?,?,?)").run(digest(challenge), account.id, active.token_hash, account.password_hash, now() + 60_000, ipOf(request), versionOf(body), report?.meterId ?? "");
        db.prepare("UPDATE takeovers SET billing_meter_id=? WHERE challenge_hash=?").run(billingMeter, digest(challenge));
        reply.code(409).send({ code: "takeover_required", challenge });
        return;
      }
      return issue(current!, ipOf(request), versionOf(body), "login", report?.meterId, billingMeter);
    }).immediate();
  });
  app.post("/api/v1/takeover", async (request, reply) => {
    const body = bodyOf(request);
    if (!limited(request, reply, "takeover")) return;
    if (typeof body.challenge !== "string" || body.challenge.length !== 43) return problem(reply, "takeover_expired", 409);
    return db.transaction(() => {
      const pending = db.prepare("SELECT * FROM takeovers WHERE challenge_hash=?").get(digest(body.challenge as string)) as { user_id: string; previous_hash: string; password_hash: string; expires_at: number; ip: string; version: string; quota_meter_id: string; billing_meter_id: string } | undefined;
      if (!pending || pending.expires_at <= now()) return problem(reply, "takeover_expired", 409);
      const account = accountById(pending.user_id);
      const update = releaseFor(pending.version, account?.force_latest_version === 1);
      if (update?.required) {
        if (!hasSetRequiredUpdateDeadlock(pending.version)) {
          reply.code(426).send({ code: "update_required", message: authorizationMessages(db).update_required, update }); return;
        }
        const globalUpdate = releaseFor(pending.version, false);
        if (globalUpdate?.required) {
          reply.code(403).send({
            code: "version_upgrade_pending",
            message: `检测到必须更新至 ${update.version}，请等待几秒或重启软件自动弹出更新下载界面。`,
          }); return;
        }
      }
      db.prepare("DELETE FROM takeovers WHERE challenge_hash=?").run(digest(body.challenge as string));
      const error = accountProblem(account, now());
      if (error) return problem(reply, error, 403);
      if (billingRequired(pending.user_id, pending.version, reply)) return;
      if (enforceBillingCap(pending.user_id, now(), reply)) return;
      const active = db.prepare("SELECT token_hash FROM sessions WHERE user_id=?").get(pending.user_id) as { token_hash: string } | undefined;
      if (account!.password_hash !== pending.password_hash || active?.token_hash !== pending.previous_hash) return problem(reply, "takeover_expired", 409);
      return issue(account!, pending.ip, pending.version, "takeover", pending.quota_meter_id, pending.billing_meter_id);
    }).immediate();
  });
  app.post("/api/v1/heartbeat", async (request, reply) => {
    const found = clientSession(request, reply); if (!found) return;
    const body = bodyOf(request), time = now(), { account, session } = found;
    if (billingRequired(account.id, session.version, reply)) return;
    const report = body.quotaReport === undefined ? null : parseReport(body.quotaReport, time);
    if (session.quota_meter_id && (!report || report.meterId !== session.quota_meter_id) || body.quotaReport !== undefined && !report) return problem(reply, "invalid_usage_report");
    const update = releaseFor(session.version, account.force_latest_version === 1);
    if (update?.required && !hasSetRequiredUpdateDeadlock(session.version)) {
      return reply.code(426).send({ code: "update_required", message: authorizationMessages(db).update_required, update });
    }
    const sources = ["none", "system", "microphone", "both"].includes(String(body.audioSources)) ? String(body.audioSources) : "none";
    const seconds = Math.min(35, Math.max(0, Math.floor((time - session.last_seen) / 1000)));
    const capExceeded = db.transaction(() => {
      const meter = receiveBilling(account.id, body, time, session.version);
      if (meter && meter !== session.billing_meter_id) throw new BillingError("invalid_billing_report");
      if (report) recordQuota(db, account.id, report, time);
      db.prepare("UPDATE sessions SET last_seen=?,ip=?,audio_sources=?,translating=? WHERE token_hash=?").run(time, ipOf(request), sources, body.translating === true ? 1 : 0, session.token_hash);
      if (body.translating === true || session.translating) options.keyPool?.markUsedByToken(session.token_hash, time);
      db.prepare("INSERT INTO usage_daily VALUES(?,?,?,?) ON CONFLICT(user_id,day) DO UPDATE SET connected_seconds=connected_seconds+excluded.connected_seconds, translating_seconds=translating_seconds+excluded.translating_seconds")
        .run(account.id, new Date(time + 8 * 3600_000).toISOString().slice(0, 10), seconds, session.translating ? seconds : 0);
      return enforceBillingCap(account.id, time, reply);
    }).immediate();
    if (capExceeded) return;
    const billingMeter = compareVersion(session.version, BILLING_VERSION) >= 0 ? (body.billingReport as { meterId: string }).meterId : "";
    let proxyNode;
    if (account.provider_route !== "google") {
      try { options.proxyPool?.releaseForSession(session.token_hash); } catch { /* Ignore cleanup failure. */ }
    } else if ("proxyVersion" in body || "proxySwitchRequested" in body || compareVersion(session.version, "1.3.3.1") >= 0) {
      try {
        const clientProxyVersion = typeof body.proxyVersion === "number" ? body.proxyVersion : undefined;
        const switchRequested = body.proxySwitchRequested === true;
        let forceSwitch = false;
        if (switchRequested) {
          const lastSwitch = proxySwitchAt.get(session.token_hash) ?? 0;
          if (time - lastSwitch >= 5_000) {
            proxySwitchAt.set(session.token_hash, time);
            forceSwitch = true;
          }
        }
        proxyNode = options.proxyPool?.heartbeatForSession(session.token_hash, clientProxyVersion, time, forceSwitch);
      } catch { /* Optional proxy issue failure must not disrupt heartbeat. */ }
    }
    return { ...sessionResponse(account, undefined, session.quota_meter_id, billingMeter), update, ...(proxyNode ? { proxyNode } : {}) };
  });
  app.post("/api/v1/logout", async (request, reply) => {
    const token = bearer(request);
    if (token) {
      const session = db.prepare("SELECT * FROM sessions WHERE token_hash=?").get(digest(token)) as LicenseSession | undefined;
      if (session) {
        const report = parseReport(bodyOf(request).quotaReport, now());
        db.transaction(() => {
          if (bodyOf(request).billingReport !== undefined) {
            const meter = receiveBilling(session.user_id, bodyOf(request), now(), session.version);
            if (meter !== session.billing_meter_id) throw new BillingError("invalid_billing_report");
          }
          if (report && report.meterId === session.quota_meter_id) recordQuota(db, session.user_id, report, now());
          db.prepare("DELETE FROM sessions WHERE token_hash=?").run(session.token_hash); audit(db, session.user_id, "logout", now(), ipOf(request));
        }).immediate();
      }
    }
    return reply.code(204).send();
  });
  app.post("/api/v1/password", async (request, reply) => {
    const found = clientSession(request, reply); if (!found) return;
    const body = bodyOf(request);
    if (!limited(request, reply, found.account.username)) return;
    if (!passwordValid(body.newPassword)) return problem(reply, "password_policy");
    if (!await verify(found.account, body.password)) return problem(reply, "invalid_credentials", 401);
    const hash = await hashPassword(body.newPassword);
    return db.transaction(() => {
      const current = accountById(found.account.id);
      const stillActive = db.prepare("SELECT token_hash FROM sessions WHERE token_hash=?").get(found.session.token_hash);
      if (!stillActive || current?.password_hash !== found.account.password_hash || accountProblem(current, now())) return problem(reply, "invalid_session", 401);
      db.prepare("UPDATE accounts SET password_hash=? WHERE id=?").run(hash, current.id);
      revoke(db, current.id, "password_changed", now()); audit(db, current.id, "password_changed", now(), ipOf(request));
      return { ok: true };
    }).immediate();
  });

  app.get("/api/v1/admin/proxy", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    if (!options.proxyPool) throw new PoolError("key_store_unavailable");
    return { proxy: options.proxyPool.status(now()), serverTime: now() };
  });
  app.post("/api/v1/admin/proxy", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    if (!options.proxyPool) throw new PoolError("key_store_unavailable");
    const body = bodyOf(request);
    const proxy = options.proxyPool.save({ subscriptionUrl: body.subscriptionUrl, enabled: body.enabled, regionFilter: body.regionFilter }, now());
    audit(db, admin.account.id, "admin_proxy_saved", now(), ipOf(request));
    return { proxy, serverTime: now() };
  });
  app.post("/api/v1/admin/proxy/refresh", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    if (!options.proxyPool) throw new PoolError("key_store_unavailable");
    const result = await options.proxyPool.refresh(now());
    audit(db, admin.account.id, "admin_proxy_refreshed", now(), ipOf(request));
    return { skipped: result.skipped, proxy: result.status, serverTime: now() };
  });

  app.get("/api/v1/admin/keys", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    if (!options.keyPool) throw new PoolError("key_store_unavailable");
    return { keys: options.keyPool.list(now()), serverTime: now() };
  });
  app.get<{ Params: { id: string } }>("/api/v1/admin/keys/:id/leases", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    if (!options.keyPool) throw new PoolError("key_store_unavailable");
    return { leases: options.keyPool.leases(request.params.id, now()), serverTime: now() };
  });
  app.post("/api/v1/admin/keys/check", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    if (!options.keyPool) throw new PoolError("key_store_unavailable");
    const summary = await runKeyHealthCheck(options.keyPool, {
      probe: options.keyHealthProbe,
      now,
      confirmDelayMs: options.keyHealthConfirmDelayMs,
    });
    audit(db, admin.account.id, "admin_key_check", now(), ipOf(request));
    return { summary, keys: options.keyPool.list(now()), serverTime: now() };
  });
  app.post("/api/v1/admin/keys", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    if (!options.keyPool) throw new PoolError("key_store_unavailable");
    const body = bodyOf(request);
    const id = options.keyPool.save({ name: body.name, provider: body.provider, apiKey: body.apiKey, workspaceId: body.workspaceId, capacity: body.capacity ?? 5, enabled: body.enabled, priority: body.priority }, now());
    audit(db, admin.account.id, "admin_key_added", now(), ipOf(request));
    return reply.code(201).send({ id });
  });
  app.post<{ Params: { id: string } }>("/api/v1/admin/keys/:id", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    if (!options.keyPool) throw new PoolError("key_store_unavailable");
    const body = bodyOf(request), id = request.params.id;
    if (body.action === "delete") options.keyPool.remove(id, now());
    else if (body.action === "release") {
      if (typeof body.accountId !== "string") return problem(reply, "invalid_account");
      db.transaction(() => {
        const lease = db.prepare("SELECT s.user_id FROM key_leases l JOIN sessions s ON s.token_hash=l.token_hash WHERE l.key_id=? AND s.user_id=?").get(id, body.accountId as string);
        if (!lease) throw new PoolError("key_lease_not_found");
        revoke(db, body.accountId as string, "invalid_session", now());
        audit(db, body.accountId as string, "admin_key_released", now(), ipOf(request));
      }).immediate();
    } else if (body.action === "save") options.keyPool.save({ id, name: body.name, provider: body.provider, apiKey: body.apiKey, workspaceId: body.workspaceId, capacity: body.capacity, enabled: body.enabled, priority: body.priority }, now());
    else return problem(reply, "invalid_key_configuration");
    audit(db, admin.account.id, "admin_key_updated", now(), ipOf(request));
    return { ok: true };
  });

  app.post("/api/v1/admin/setup", async (request, reply) => {
    const body = bodyOf(request);
    if (!limited(request, reply, "bootstrap")) return;
    if (!usernameValid(body.username) || !adminPasswordValid(body.password) || typeof body.code !== "string") return problem(reply, "invalid_setup");
    const setup = db.prepare("SELECT * FROM bootstrap WHERE id=1").get() as { code_hash: string; expires_at: number } | undefined;
    if (!setup || setup.expires_at <= now() || !sameHash(body.code, setup.code_hash)) return problem(reply, "invalid_setup", 403);
    const passwordHash = await hashPassword(body.password);
    return db.transaction(() => {
      if (db.prepare("SELECT 1 FROM accounts WHERE role='admin'").get()) return problem(reply, "setup_complete", 409);
      const check = db.prepare("SELECT code_hash,expires_at FROM bootstrap WHERE id=1").get() as { code_hash: string; expires_at: number } | undefined;
      if (!check || check.expires_at <= now() || !sameHash(body.code as string, check.code_hash)) return problem(reply, "invalid_setup", 403);
      const id = randomUUID();
      db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,disabled,created_at) VALUES(?,?,?,'admin',NULL,0,?)").run(id, body.username, passwordHash, now());
      db.prepare("DELETE FROM bootstrap").run(); audit(db, id, "admin_created", now(), ipOf(request));
      return { ok: true };
    }).immediate();
  });
  app.post("/api/v1/admin/login", async (request, reply) => {
    const body = bodyOf(request);
    if (!limited(request, reply, body.username)) return;
    const account = typeof body.username === "string" ? getAccount(db, body.username) : undefined;
    if (!await verify(account, body.password) || !account || account.role !== "admin" || account.disabled) return problem(reply, "invalid_credentials", 401);
    const token = secret(), csrf = secret(), time = now();
    db.transaction(() => {
      db.prepare("DELETE FROM admin_sessions WHERE user_id=?").run(account.id);
      db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), account.id, digest(csrf), time, time);
      audit(db, account.id, "admin_login", time, ipOf(request));
    }).immediate();
    reply.setCookie("tc_admin", token, { path: "/api/v1/admin", httpOnly: true, secure: origin.startsWith("https:"), sameSite: "strict", maxAge: 28800 });
    return { username: account.username, csrf };
  });
  app.get("/api/v1/admin/me", async (request, reply) => {
    const found = adminSession(request, reply); if (!found) return;
    const csrf = secret();
    db.prepare("UPDATE admin_sessions SET csrf_hash=? WHERE token_hash=?").run(digest(csrf), found.session.token_hash);
    return { username: found.account.username, csrf };
  });
  app.get("/api/v1/admin/authorization-messages", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    return { messages: authorizationMessages(db), codes: AUTHORIZATION_MESSAGE_CODES };
  });
  app.post("/api/v1/admin/authorization-messages", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    const body = bodyOf(request);
    if (!body.messages || typeof body.messages !== "object" || Array.isArray(body.messages)) return problem(reply, "invalid_authorization_message");
    try {
      const values = body.messages as Record<string, unknown>;
      for (const code of Object.keys(values)) if (!(AUTHORIZATION_MESSAGE_CODES as readonly string[]).includes(code) || !authorizationMessageValid(values[code])) return problem(reply, "invalid_authorization_message");
      const messages = updateAuthorizationMessages(db, values, now());
      audit(db, admin.account.id, "admin_authorization_messages", now(), ipOf(request));
      return { messages, codes: AUTHORIZATION_MESSAGE_CODES };
    } catch { return problem(reply, "invalid_authorization_message"); }
  });
  app.post("/api/v1/admin/logout", async (request, reply) => {
    const found = adminSession(request, reply, true); if (!found) return;
    db.prepare("DELETE FROM admin_sessions WHERE token_hash=?").run(found.session.token_hash);
    reply.clearCookie("tc_admin", { path: "/api/v1/admin", secure: origin.startsWith("https:"), httpOnly: true, sameSite: "strict" });
    return { ok: true };
  });
  app.get("/api/v1/admin/accounts", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    const query = request.query as { search?: string };
    const search = typeof query.search === "string" ? query.search.slice(0, 160) : "";
    const accounts = db.prepare(`SELECT a.id,a.username,a.owner_name AS ownerName,a.provider_route AS providerRoute,a.force_latest_version AS forceLatestVersion,a.expires_at AS expiresAt,a.disabled,a.created_at AS createdAt,
      s.last_seen AS lastSeen,s.ip,s.version,s.audio_sources AS audioSources,s.translating,
      pk.name AS keyName, pl.node_name AS proxyNodeName,
      (SELECT ip FROM audit WHERE user_id=a.id AND action IN ('login','takeover') ORDER BY at DESC LIMIT 1) AS lastLoginIp,
      (SELECT MAX(at) FROM audit WHERE user_id=a.id) AS lastActivity,
      COALESCE((SELECT SUM(translating_seconds) FROM usage_daily WHERE user_id=a.id),0) AS translatingSeconds,
      COALESCE((SELECT SUM(connected_seconds) FROM usage_daily WHERE user_id=a.id),0) AS connectedSeconds
      FROM accounts a
      LEFT JOIN sessions s ON s.user_id=a.id
      LEFT JOIN key_leases kl ON kl.token_hash=s.token_hash
      LEFT JOIN provider_keys pk ON pk.id=kl.key_id
      LEFT JOIN proxy_leases pl ON pl.token_hash=s.token_hash
      WHERE a.role='student' AND (instr(lower(a.username),lower(?))>0 OR instr(lower(a.owner_name),lower(?))>0) ORDER BY a.created_at DESC,a.id ASC LIMIT 500`).all(search, search);
    return { accounts: (accounts as { id: string }[]).map(account => {
      const bs = billingSettings(db, account.id);
      const cap = bs.mode === "billing" ? billingCapStatus(db, account.id) : null;
      return { ...account, billingMode: bs.mode, billingCap: cap ? { limitMinutes: cap.limitMinutes, usedMs: cap.usedMs, remainingMs: cap.remainingMs, capStopped: bs.cap_stopped === 1 } : null, quota: quotaSnapshot(db, account.id, now()) };
    }), serverTime: now() };
  });
  app.post("/api/v1/admin/accounts", async (request, reply) => {
    if (!adminSession(request, reply, true)) return;
    const body = bodyOf(request);
    const ownerName = body.ownerName === undefined ? "" : body.ownerName;
    const providerRoute: ProviderRoute = body.providerRoute === undefined ? "alibaba" : body.providerRoute as ProviderRoute;
    const expiresAt = body.expiresAt === undefined ? defaultAccountExpiry(now()) : body.expiresAt;
    const dailyLimitMinutes = body.dailyLimitMinutes ?? DEFAULT_DAILY_LIMIT_MINUTES, quotaNotice = body.quotaNotice ?? DEFAULT_QUOTA_NOTICE, accountNotice = body.accountNotice ?? "";
    if (!validLimit(dailyLimitMinutes) || !validNotice(quotaNotice) || !validNotice(accountNotice)) return problem(reply, "invalid_quota");
    if (!ownerNameValid(ownerName)) return problem(reply, "invalid_owner_name");
    if (!providerRouteValid(providerRoute)) return problem(reply, "invalid_account");
    if (body.generatePassword !== undefined && typeof body.generatePassword !== "boolean") return problem(reply, "invalid_account");
    if (body.generatePassword === true && body.password !== undefined) return problem(reply, "invalid_account");
    const password = body.generatePassword === true ? generateAccountPassword() : body.password;
    if (!usernameValid(body.username) || !passwordValid(password) || !Number.isSafeInteger(expiresAt) || Number(expiresAt) <= now()) return problem(reply, "invalid_account");
    if (getAccount(db, body.username)) return problem(reply, "username_exists", 409);
    const hash = await hashPassword(password), id = randomUUID();
    db.transaction(() => {
      db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,disabled,created_at,owner_name,daily_limit_minutes,quota_notice,account_notice,provider_route) VALUES(?,?,?,'student',?,0,?,?,?,?,?,?)").run(id, body.username, hash, expiresAt, now(), ownerName.trim(), dailyLimitMinutes, quotaNotice, accountNotice, providerRoute);
      audit(db, id, "created", now(), ipOf(request));
    }).immediate();
    // Generated plaintext is returned only by this authenticated mutation, never stored.
    return reply.code(201).send({ id, username: body.username, ...(body.generatePassword === true ? { password } : {}) });
  });
  app.get("/api/v1/admin/accounts/:id/events", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    const { id } = request.params as { id: string };
    return { events: db.prepare("SELECT id,action,at,ip FROM audit WHERE user_id=? ORDER BY at DESC,id ASC LIMIT 100").all(id) };
  });
  app.post("/api/v1/admin/accounts/:id", async (request, reply) => {
    if (!adminSession(request, reply, true)) return;
    const { id } = request.params as { id: string }, body = bodyOf(request);
    const account = accountById(id);
    if (!account || account.role !== "student") return problem(reply, "account_not_found", 404);
    const action = body.action;
    if (!["ownerName", "providerRoute", "forceUpdate", "expiry", "quota", "disable", "enable", "resetPassword", "revoke", "delete"].includes(String(action))) return problem(reply, "invalid_action");
    if (action === "quota" && (!validLimit(body.dailyLimitMinutes) || !validNotice(body.quotaNotice) || !validNotice(body.accountNotice))) return problem(reply, "invalid_quota");
    if (action === "ownerName" && !ownerNameValid(body.ownerName)) return problem(reply, "invalid_owner_name");
    if (action === "providerRoute" && !providerRouteValid(body.providerRoute)) return problem(reply, "invalid_account");
    if (action === "forceUpdate" && typeof body.forceLatestVersion !== "boolean") return problem(reply, "invalid_action");
    if (action === "expiry" && !Number.isSafeInteger(body.expiresAt)) return problem(reply, "invalid_expiry");
    // Reject stale admin forms rather than silently replace their chosen password.
    if (action === "resetPassword" && body.password !== undefined) return problem(reply, "reset_requires_generated_password");
    const password = action === "resetPassword" ? generateAccountPassword() : null;
    const newHash = password ? await hashPassword(password) : null;
    db.transaction(() => {
      if (action === "delete") {
        revoke(db, id, "account_disabled", now());
        db.prepare("DELETE FROM usage_daily WHERE user_id=?").run(id);
        db.prepare("DELETE FROM quota_meters WHERE user_id=?").run(id);
        db.prepare("DELETE FROM billing_slices WHERE user_id=?").run(id);
        db.prepare("DELETE FROM billing_acks WHERE user_id=?").run(id);
        db.prepare("DELETE FROM billing_operations WHERE user_id=?").run(id);
        db.prepare("DELETE FROM billing_changes WHERE user_id=?").run(id);
        db.prepare("DELETE FROM billing_cycles WHERE user_id=?").run(id);
        db.prepare("DELETE FROM billing_settings WHERE user_id=?").run(id);
        db.prepare("DELETE FROM audit WHERE user_id=?").run(id);
        db.prepare("DELETE FROM accounts WHERE id=? AND role='student'").run(id);
        return;
      }
      if (action === "quota") db.prepare("UPDATE accounts SET daily_limit_minutes=?,quota_notice=?,account_notice=? WHERE id=?").run(body.dailyLimitMinutes, body.quotaNotice, body.accountNotice, id);
      if (action === "ownerName") db.prepare("UPDATE accounts SET owner_name=? WHERE id=?").run((body.ownerName as string).trim(), id);
      if (action === "providerRoute") {
        if (account.provider_route !== body.providerRoute) revoke(db, id, "invalid_session", now());
        db.prepare("UPDATE accounts SET provider_route=? WHERE id=?").run(body.providerRoute, id);
      }
      if (action === "forceUpdate") {
        db.prepare("UPDATE accounts SET force_latest_version=? WHERE id=?").run(body.forceLatestVersion ? 1 : 0, id);
      }
      if (action === "expiry") {
        // Expired reservations may already have been assigned to another user.
        // Renewal must require a fresh allocation, not resurrect an old lease.
        if ((account.expires_at ?? 0) <= now() || Number(body.expiresAt) <= now()) revoke(db, id, "account_expired", now());
        db.prepare("UPDATE accounts SET expires_at=? WHERE id=?").run(body.expiresAt, id);
      }
      if (action === "disable" || action === "enable") db.prepare("UPDATE accounts SET disabled=? WHERE id=?").run(action === "disable" ? 1 : 0, id);
      if (newHash) db.prepare("UPDATE accounts SET password_hash=? WHERE id=?").run(newHash, id);
      if (action === "disable" || action === "resetPassword" || action === "revoke") revoke(db, id, action === "disable" ? "account_disabled" : action === "resetPassword" ? "password_changed" : "invalid_session", now());
      audit(db, id, action === "forceUpdate" ? `admin_forceUpdate_${body.forceLatestVersion ? "on" : "off"}` : `admin_${String(action)}`, now(), ipOf(request));
    }).immediate();
    return { ok: true, ...(password ? { username: account.username, password } : {}) };
  });
  app.get("/api/v1/admin/accounts/:id/billing", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    const { id } = request.params as { id: string };
    if (!accountById(id)) return problem(reply, "not_found", 404);
    return billingAdmin(db, id);
  });
  app.post("/api/v1/admin/accounts/:id/billing", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    const { id } = request.params as { id: string };
    if (accountById(id)?.role !== "student") return problem(reply, "not_found", 404);
    return changeBilling(db, id, bodyOf(request), now(), admin.account.id, ipOf(request));
  });
  app.get("/api/v1/admin/releases", async (request, reply) => {
    if (!adminSession(request, reply)) return;
    return { policy: db.prepare("SELECT latest,minimum FROM release_policy WHERE id=1").get() ?? null, releases: db.prepare("SELECT version,sha256,bytes,created_at AS createdAt FROM releases ORDER BY created_at DESC LIMIT 50").all() };
  });
  app.post("/api/v1/admin/releases/:version", { bodyLimit: 64 * 1024 * 1024 }, async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    const { version } = request.params as { version: string };
    if (!validVersion(version) || !Buffer.isBuffer(request.body) || !options.releaseRoot || request.body.length < 1024 || request.body[0] !== 0x4d || request.body[1] !== 0x5a) return problem(reply, "invalid_installer");
    const bytes = request.body, sha256 = digestBuffer(bytes);
    try {
      const published = publishRelease(db, options.releaseRoot, version, bytes, now(), sha256);
      audit(db, admin.account.id, `${published.replaced ? "release_replace" : "release_upload"}_${version}`, now(), ipOf(request));
      return { version, sha256, bytes: bytes.length, replaced: published.replaced };
    } catch { return problem(reply, "release_save_failed", 409); }
  });
  app.post("/api/v1/admin/release-policy", async (request, reply) => {
    const admin = adminSession(request, reply, true); if (!admin) return;
    const body = bodyOf(request);
    if (!validVersion(body.latest) || !validVersion(body.minimum) || compareVersion(body.minimum, body.latest) > 0 || !db.prepare("SELECT 1 FROM releases WHERE version=?").get(body.latest)) return problem(reply, "invalid_release_policy");
    db.prepare("INSERT INTO release_policy VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET latest=excluded.latest,minimum=excluded.minimum").run(body.latest, body.minimum);
    audit(db, admin.account.id, `release_policy_${body.latest}_${body.minimum}`, now(), ipOf(request));
    return { ok: true };
  });
  if (options.webRoot && existsSync(options.webRoot)) {
    await app.register(serveStatic, { root: options.webRoot, prefix: "/admin/", index: ["index.html"], dotfiles: "deny" });
    app.get("/admin", async (_request, reply) => reply.redirect("/admin/"));
  }
  app.setNotFoundHandler((_request, reply) => problem(reply, "not_found", 404));
  return app;
}
