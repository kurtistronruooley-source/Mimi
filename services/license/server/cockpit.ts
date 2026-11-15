import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Store } from "./store.js";

export function registerCockpit(app: FastifyInstance, db: Store, now: () => number, authorize: (request: FastifyRequest, reply: FastifyReply) => unknown) {
  app.get("/api/v1/admin/cockpit", async (request, reply) => {
    if (!authorize(request, reply)) return;
    const time = now(), day = new Date(time + 8 * 3600_000).toISOString().slice(0, 10);
    const midnight = Date.parse(`${day}T00:00:00+08:00`), loginFrom = time - 90 * 86400_000;
    return db.transaction(() => {
      const accounts = db.prepare(`WITH usage AS (
        SELECT user_id,SUM(translating_seconds) totalSeconds,SUM(connected_seconds) connectedSeconds,
        SUM(CASE WHEN day=? THEN translating_seconds ELSE 0 END) todaySeconds
        FROM usage_daily WHERE day>=? AND day<=? GROUP BY user_id
      ), logins AS (
        SELECT user_id,COUNT(*) loginCount,COUNT(DISTINCT CASE WHEN ip NOT IN ('','unknown') THEN ip END) distinctIps,
        SUM(CASE WHEN at>=? THEN 1 ELSE 0 END) todayLogins,
        SUM(CASE WHEN action='takeover' THEN 1 ELSE 0 END) takeoverCount
        FROM audit WHERE action IN ('login','takeover') AND at>=? AND at<=? GROUP BY user_id
      ) SELECT a.id,a.username,a.owner_name AS ownerName,
        COALESCE(u.totalSeconds,0) totalSeconds,COALESCE(u.connectedSeconds,0) connectedSeconds,
        COALESCE(u.todaySeconds,0) todaySeconds,COALESCE(l.loginCount,0) loginCount,
        COALESCE(l.distinctIps,0) distinctIps,COALESCE(l.todayLogins,0) todayLogins,
        COALESCE(l.takeoverCount,0) takeoverCount,
        CASE WHEN s.last_seen>? THEN 1 ELSE 0 END online
        FROM accounts a LEFT JOIN usage u ON u.user_id=a.id LEFT JOIN logins l ON l.user_id=a.id
        LEFT JOIN sessions s ON s.user_id=a.id WHERE a.role='student' ORDER BY a.username COLLATE NOCASE,a.id`)
        .all(day, new Date(time - 366 * 86400_000).toISOString().slice(0, 10), day, midnight, loginFrom, time, time - 75_000);
      return { accounts, serverTime: time, day, usageRetentionDays: 366, loginRetentionDays: 90 };
    }).deferred();
  });
  app.get("/api/v1/admin/cockpit/:id/ips", async (request, reply) => {
    if (!authorize(request, reply)) return;
    const { id } = request.params as { id: string };
    if (!db.prepare("SELECT 1 FROM accounts WHERE id=? AND role='student'").get(id)) return reply.code(404).send({ code: "account_not_found" });
    const time = now();
    const ips = db.prepare(`SELECT ip,COUNT(*) count,MIN(at) firstAt,MAX(at) lastAt FROM audit
      WHERE user_id=? AND action IN ('login','takeover') AND at>=? AND at<=? AND ip NOT IN ('','unknown')
      GROUP BY ip ORDER BY count DESC,lastAt DESC,ip LIMIT 20`).all(id, time - 90 * 86400_000, time);
    return { ips, limit: 20, retentionDays: 90 };
  });
}
