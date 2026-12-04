import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, openSync, readFileSync, writeFileSync, lstatSync } from "node:fs";
import { audit, providerRouteValid, revoke, type ProviderRoute, type Store } from "./store.js";

export type ProviderCredential = { provider: ProviderRoute; apiKey: string; workspaceId: string; keyId: string; version: number };
export type KeyHealthStatus = "unknown" | "healthy" | "warning" | "exhausted" | "invalid";
export const KEY_IDLE_TIMEOUT_MS = 30 * 60_000;
type KeyRow = { id: string; name: string; provider: ProviderRoute; encrypted: string; fingerprint: string; version: number; capacity: number; enabled: number; priority: number; health_status: string; health_error: string; last_checked_at: number | null; last_used_at: number | null };
// Always conceal at least four characters, including unusually short valid IDs.
function credentialHint(value: string, prefix: number) {
  const visible = Math.max(0, value.length - 4);
  const head = Math.min(prefix, Math.floor(visible / 2)), tail = Math.min(4, visible - head);
  return `${value.slice(0, head)}••••••••${tail ? value.slice(-tail) : ""}`;
}
export const MAX_CAPACITY_BY_PROVIDER: Record<ProviderRoute, number> = {
  alibaba: 5,
  google: 3,
};

export function maxCapacityForProvider(provider: ProviderRoute): number {
  return MAX_CAPACITY_BY_PROVIDER[provider];
}

export class PoolError extends Error { constructor(public code: string) { super(code); } }
export function loadPoolMaster(path: string, db: Store): Buffer {
  // Never regenerate a missing master over an existing encrypted pool.
  if (!existsSync(path)) {
    if (db.prepare("SELECT 1 FROM provider_keys LIMIT 1").get() || db.prepare("SELECT 1 FROM speech_configuration LIMIT 1").get() || db.prepare("SELECT 1 FROM proxy_configuration LIMIT 1").get()) throw new PoolError("key_store_unavailable");
    const value = randomBytes(32), fd = openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
    try { writeFileSync(fd, value); fsyncSync(fd); } finally { closeSync(fd); value.fill(0); }
  }
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size !== 32 || (process.platform !== "win32" && (info.mode & 0o077))) throw new PoolError("key_store_unavailable");
  return readFileSync(path);
}
export class KeyPool {
  private readonly master: Buffer;
  constructor(private db: Store, master: Buffer) {
    if (master.length !== 32) throw new PoolError("key_store_unavailable");
    this.master = Buffer.from(master);
  }
  private fingerprint(apiKey: string) { return createHmac("sha256", this.master).update(apiKey).digest("hex"); }
  releaseIdle(now: number) {
    return this.db.transaction(() => {
      const stale = this.db.prepare(`SELECT s.token_hash,s.user_id,s.ip,s.version,a.username FROM sessions s
        JOIN key_leases l ON l.token_hash=s.token_hash JOIN accounts a ON a.id=s.user_id
        WHERE s.last_seen<?`).all(now - KEY_IDLE_TIMEOUT_MS) as { token_hash: string; user_id: string; ip: string; version: string; username: string }[];
      for (const session of stale) {
        // Delete the session as well as its cascading lease: late heartbeats must
        // never revive a reservation that has already been handed to someone else.
        this.db.prepare("DELETE FROM sessions WHERE token_hash=?").run(session.token_hash);
        this.db.prepare("DELETE FROM takeovers WHERE user_id=?").run(session.user_id);
        audit(this.db, session.user_id, "key_idle_released", now, session.ip);
        try {
          this.db.prepare(`INSERT INTO activity_log(at,actor_name,actor_role,target_id,target_name,action,category,status,ip,version)
            VALUES(?,'授权服务','service',?,?,'key_idle_released','system',200,?,?)`).run(now, session.user_id, session.username, session.ip, session.version);
        } catch { /* Optional audit failure must not prevent lease recovery. */ }
      }
      return stale.length;
    }).immediate();
  }
  private encrypt(id: string, version: number, apiKey: string, workspaceId: string) {
    const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.master, iv);
    cipher.setAAD(Buffer.from(`${id}:${version}`));
    const plain = Buffer.from(JSON.stringify({ apiKey, workspaceId }));
    try { return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64"); }
    finally { plain.fill(0); }
  }
  private decrypt(row: KeyRow): ProviderCredential {
    let plain: Buffer | undefined;
    try {
      const provider: ProviderRoute = row.provider === "google" ? "google" : "alibaba";
      const bytes = Buffer.from(row.encrypted, "base64"), decipher = createDecipheriv("aes-256-gcm", this.master, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(`${row.id}:${row.version}`)); decipher.setAuthTag(bytes.subarray(-16));
      plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
      const data = JSON.parse(plain.toString());
      if (!this.validSecret(provider, data.apiKey, data.workspaceId)) throw new Error();
      return { provider, apiKey: data.apiKey, workspaceId: provider === "google" ? "" : data.workspaceId, keyId: row.id, version: row.version };
    } catch { throw new PoolError("key_store_unavailable"); }
    finally { plain?.fill(0); }
  }
  private validSecret(provider: ProviderRoute, apiKey: unknown, workspaceId: unknown): apiKey is string {
    if (provider === "google") {
      return typeof apiKey === "string" && /^(AIza[A-Za-z0-9_-]{20,200}|AQ\.[A-Za-z0-9._-]{16,500})$/.test(apiKey) && (workspaceId === undefined || workspaceId === "");
    }
    return typeof apiKey === "string" && /^sk-[A-Za-z0-9._-]{8,500}$/.test(apiKey) && typeof workspaceId === "string" && /^ws-[A-Za-z0-9-]{1,60}$/.test(workspaceId);
  }
  private count(id: string, now: number, excludeUser = "") {
    return (this.db.prepare(`SELECT count(*) n FROM key_leases l JOIN sessions s ON s.token_hash=l.token_hash
      JOIN accounts a ON a.id=s.user_id WHERE l.key_id=? AND a.disabled=0 AND a.expires_at>? AND a.id<>?`).get(id, now, excludeUser) as { n: number }).n;
  }
  list(now: number) {
    return (this.db.prepare("SELECT * FROM provider_keys ORDER BY priority DESC, created_at ASC, id ASC").all() as KeyRow[]).map(row => {
      const provider: ProviderRoute = row.provider === "google" ? "google" : "alibaba";
      let keyMask = "不可读取", workspaceMask = provider === "google" ? "Google 直连" : "不可读取";
      try {
        const credential = this.decrypt(row);
        keyMask = credentialHint(credential.apiKey, 10);
        workspaceMask = provider === "google" ? "Google 直连" : credentialHint(credential.workspaceId, 6);
      } catch { /* Keep damaged configurations manageable without leaking decrypt errors. */ }
      return {
        id: row.id, name: row.name, provider, version: row.version, capacity: row.capacity, enabled: !!row.enabled,
        priority: row.priority ?? 0,
        healthStatus: (row.health_status || "unknown") as KeyHealthStatus,
        healthError: row.health_error || "",
        lastCheckedAt: row.last_checked_at ?? null,
        mask: "••••••••", keyMask, workspaceMask, occupied: this.count(row.id, now),
        online: (this.db.prepare(`SELECT count(*) n FROM key_leases l JOIN sessions s ON s.token_hash=l.token_hash
          JOIN accounts a ON a.id=s.user_id WHERE l.key_id=? AND a.disabled=0 AND a.expires_at>? AND s.last_seen>?`).get(row.id, now, now - 75_000) as { n: number }).n,
      };
    });
  }
  save(input: { id?: string; name: unknown; provider?: unknown; apiKey?: unknown; workspaceId?: unknown; capacity: unknown; enabled?: unknown; priority?: unknown }, now: number) {
    if (typeof input.name !== "string" || !input.name.trim() || [...input.name].length > 80 || [...input.name].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) || !Number.isInteger(input.capacity) || Number(input.capacity) < 1 || Number(input.capacity) > 5 || (input.enabled !== undefined && typeof input.enabled !== "boolean") || (input.provider !== undefined && !providerRouteValid(input.provider)) || (input.priority !== undefined && (!Number.isInteger(input.priority) || Number(input.priority) < 0 || Number(input.priority) > 999))) throw new PoolError("invalid_key_configuration");
    const name = input.name.trim();
    return this.db.transaction(() => {
      const old = input.id ? this.db.prepare("SELECT * FROM provider_keys WHERE id=?").get(input.id) as KeyRow | undefined : undefined;
      if (input.id && !old) throw new PoolError("key_not_found");
      if (old && this.count(old.id, now) > Number(input.capacity)) throw new PoolError("key_capacity_below_occupancy");
      const provider: ProviderRoute = input.provider !== undefined ? (input.provider as ProviderRoute) : (old?.provider === "google" ? "google" : "alibaba");
      if (Number(input.capacity) > maxCapacityForProvider(provider)) throw new PoolError("invalid_key_configuration");
      if (old && (old.provider === "google" ? "google" : "alibaba") !== provider && (input.apiKey === undefined || this.count(old.id, now) > 0)) throw new PoolError("invalid_key_configuration");
      const replacing = !old || input.apiKey !== undefined || (provider === "alibaba" && input.workspaceId !== undefined);
      const id = old?.id ?? randomUUID(), version = (old?.version ?? 0) + (replacing ? 1 : 0);
      let encrypted = old?.encrypted ?? "", fingerprint = old?.fingerprint ?? "";
      if (replacing) {
        const workspaceValue = provider === "google" ? "" : input.workspaceId;
        if (!this.validSecret(provider, input.apiKey, workspaceValue)) throw new PoolError("invalid_key_configuration");
        fingerprint = this.fingerprint(input.apiKey);
        if (this.db.prepare("SELECT 1 FROM provider_keys WHERE fingerprint=? AND id<>?").get(fingerprint, id)) throw new PoolError("duplicate_key");
        encrypted = this.encrypt(id, version, input.apiKey, workspaceValue as string);
      }
      const nextEnabled = input.enabled === undefined ? (old?.enabled ?? 1) : input.enabled ? 1 : 0;
      const nextPriority = input.priority === undefined ? (old?.priority ?? 0) : Number(input.priority);
      const resetHealth = replacing || (old !== undefined && !old.enabled && nextEnabled === 1);
      this.db.prepare(`INSERT INTO provider_keys(id,name,provider,encrypted,fingerprint,version,capacity,enabled,priority,created_at,health_status,health_error,last_checked_at) VALUES(?,?,?,?,?,?,?,?,?,?,'unknown','',NULL)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,provider=excluded.provider,encrypted=excluded.encrypted,fingerprint=excluded.fingerprint,version=excluded.version,capacity=excluded.capacity,enabled=excluded.enabled,priority=excluded.priority${resetHealth ? ",health_status='unknown',health_error=''" : ""}`)
        .run(id, name, provider, encrypted, fingerprint, version, input.capacity, nextEnabled, nextPriority, now);
      return id;
    }).immediate();
  }
  // Caller must own the same immediate transaction as session issuance. Exclude
  // the old account reservation so takeover can atomically replace a full slot.
  select(userId: string, now: number, provider: ProviderRoute = "alibaba"): ProviderCredential {
    const rows = this.db.prepare("SELECT * FROM provider_keys WHERE enabled=1 AND provider=? ORDER BY priority DESC, created_at ASC, id ASC").all(provider) as KeyRow[];
    const candidates = rows
      .map(row => ({ row, free: row.capacity - this.count(row.id, now, userId) }))
      .filter(value => value.free > 0)
      .sort((a, b) => (b.row.priority ?? 0) - (a.row.priority ?? 0) || b.free - a.free);
    if (!candidates.length) throw new PoolError("key_capacity_exhausted");
    return this.decrypt(candidates[0].row);
  }
  reserve(tokenHash: string, credential: ProviderCredential, now: number) {
    this.db.prepare("INSERT INTO key_leases(token_hash,key_id,version,created_at) VALUES(?,?,?,?)").run(tokenHash, credential.keyId, credential.version, now);
  }
  leases(id: string, now: number) {
    return this.db.prepare(`SELECT s.user_id AS accountId,a.username,a.owner_name AS ownerName,l.version,s.last_seen AS lastSeen,a.expires_at AS expiresAt,
      CASE WHEN s.last_seen>? THEN 1 ELSE 0 END AS online FROM key_leases l JOIN sessions s ON l.token_hash=s.token_hash
      JOIN accounts a ON a.id=s.user_id WHERE l.key_id=? AND a.disabled=0 AND a.expires_at>? ORDER BY l.created_at`).all(now - 75_000, id, now);
  }
  markUsedByToken(tokenHash: string, now: number) {
    this.db.prepare("UPDATE provider_keys SET last_used_at=? WHERE id=(SELECT key_id FROM key_leases WHERE token_hash=?)").run(now, tokenHash);
  }
  /** Pick at most one enabled key that actually had translation usage since its
   * last check and has exceeded the per-key minimum recheck interval. */
  nextDueCredential(now: number, minRecheckMs: number): { id: string; name: string; version: number; credential: ProviderCredential } | null {
    const rows = this.db.prepare(`SELECT * FROM provider_keys
      WHERE enabled=1
        AND provider='alibaba'
        AND last_used_at IS NOT NULL
        AND last_used_at > COALESCE(last_checked_at, 0)
        AND (last_checked_at IS NULL OR last_checked_at <= ?)
      ORDER BY COALESCE(last_checked_at, 0) ASC, created_at ASC, id ASC`).all(now - minRecheckMs) as KeyRow[];
    for (const row of rows) {
      try { return { id: row.id, name: row.name, version: row.version, credential: this.decrypt(row) }; }
      catch { /* Skip unreadable rows. */ }
    }
    return null;
  }
  enabledCredentials(): { id: string; name: string; version: number; credential: ProviderCredential }[] {
    const rows = this.db.prepare("SELECT * FROM provider_keys WHERE enabled=1 ORDER BY created_at,id").all() as KeyRow[];
    const result: { id: string; name: string; version: number; credential: ProviderCredential }[] = [];
    for (const row of rows) {
      try { result.push({ id: row.id, name: row.name, version: row.version, credential: this.decrypt(row) }); }
      catch { /* Skip unreadable rows; admin list already flags them. */ }
    }
    return result;
  }
  recordHealth(id: string, expectedVersion: number, status: KeyHealthStatus, error: string, now: number) {
    this.db.prepare("UPDATE provider_keys SET health_status=?,health_error=?,last_checked_at=? WHERE id=? AND version=?")
      .run(status, error, now, id, expectedVersion);
  }
  /** Disable a verified exhausted/invalid key and evict its active leases so
   * online clients sign out on their next heartbeat and re-login onto a healthy key. */
  quarantineKey(id: string, expectedVersion: number, status: "exhausted" | "invalid", error: string, now: number): { disabled: boolean; evicted: number } {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT id,name,version,enabled FROM provider_keys WHERE id=?").get(id) as { id: string; name: string; version: number; enabled: number } | undefined;
      if (!row || row.version !== expectedVersion || !row.enabled) return { disabled: false, evicted: 0 };
      this.db.prepare("UPDATE provider_keys SET enabled=0,health_status=?,health_error=?,last_checked_at=? WHERE id=? AND version=?")
        .run(status, error, now, id, expectedVersion);
      const leased = this.db.prepare(`SELECT s.user_id,s.ip,s.version,a.username FROM key_leases l
        JOIN sessions s ON s.token_hash=l.token_hash JOIN accounts a ON a.id=s.user_id
        WHERE l.key_id=?`).all(id) as { user_id: string; ip: string; version: string; username: string }[];
      for (const session of leased) {
        revoke(this.db, session.user_id, "invalid_session", now);
        audit(this.db, session.user_id, "key_quota_evicted", now, session.ip);
        try {
          this.db.prepare(`INSERT INTO activity_log(at,actor_name,actor_role,target_id,target_name,action,category,status,reason,ip,version,detail)
            VALUES(?,'授权服务','service',?,?,'key_quota_evicted','system',401,?,?,?,?)`)
            .run(now, session.user_id, session.username, error, session.ip, session.version, row.name);
        } catch { /* Optional audit failure must not block lease eviction. */ }
      }
      audit(this.db, null, "key_auto_disabled", now, "");
      try {
        this.db.prepare(`INSERT INTO activity_log(at,actor_name,actor_role,target_id,target_name,action,category,status,reason,ip,detail)
          VALUES(?,'授权服务','service',?,?,'key_auto_disabled','system',200,?,'',?)`)
          .run(now, row.id, row.name, error, `evicted=${leased.length}`);
      } catch { /* Optional audit failure must not block quarantine. */ }
      return { disabled: true, evicted: leased.length };
    }).immediate();
  }
  remove(id: string, now: number) {
    this.db.transaction(() => {
      if (this.count(id, now)) throw new PoolError("key_occupied");
      this.db.prepare("DELETE FROM key_leases WHERE key_id=?").run(id);
      if (!this.db.prepare("DELETE FROM provider_keys WHERE id=?").run(id).changes) throw new PoolError("key_not_found");
    }).immediate();
  }
}
