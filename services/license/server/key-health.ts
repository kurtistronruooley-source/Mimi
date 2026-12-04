import { randomInt } from "node:crypto";
import WebSocket from "ws";
import type { KeyPool, ProviderCredential } from "./key-pool.js";

/** Per-key minimum interval between automatic checks (30 minutes). */
export const KEY_HEALTH_MIN_RECHECK_MS = 30 * 60_000;
/** Randomized stagger between single-key background checks (3–8 minutes). */
export const KEY_HEALTH_STAGGER_MIN_MS = 3 * 60_000;
export const KEY_HEALTH_STAGGER_MAX_MS = 8 * 60_000;
const PROBE_TIMEOUT_MS = 8_000;
const DEFAULT_CONFIRM_DELAY_MS = 3_000;
export const KEY_HEALTH_MODEL = "qwen3.8-livetranslate-flash-realtime";

export function nextKeyHealthDelayMs(): number {
  return randomInt(KEY_HEALTH_STAGGER_MIN_MS, KEY_HEALTH_STAGGER_MAX_MS + 1);
}

export type ProbeOutcome =
  | { status: "healthy" }
  | { status: "exhausted"; code: "quota_exhausted" | "arrearage" }
  | { status: "invalid"; code: "invalid_api_key" | "workspace_not_found" | "permission_denied" }
  | { status: "transient"; code: "rate_limited" | "timeout" | "unreachable" | "upstream_error" };

export type KeyHealthProbe = (credential: ProviderCredential) => Promise<ProbeOutcome>;

export type KeyHealthSummary = {
  checked: number;
  healthy: number;
  warnings: number;
  disabled: number;
  evicted: number;
  skipped: boolean;
};

/** Classify an Alibaba Model Studio HTTP failure into a sanitized code.
 * Ambiguous or transient failures always fall back to `transient` so online
 * users are never evicted because of a brief upstream glitch. */
export function classifyAlibabaError(status: number, errorCode = "", errorType = "", errorMessage = ""): ProbeOutcome {
  const signal = `${errorCode} ${errorType} ${errorMessage}`.toLowerCase();
  if (signal.includes("throttl") || signal.includes("rate_limit") || signal.includes("ratelimit")) {
    return { status: "transient", code: "rate_limited" };
  }
  if (
    status === 402
    || signal.includes("arrearage")
    || signal.includes("overdue")
    || signal.includes("insufficient_balance")
  ) {
    return { status: "exhausted", code: "arrearage" };
  }
  if (
    /(?:allocationquota[._](?:exhausted|freetieronly)|quota[._]exhausted|insufficient_quota|free[_ ]?tier[._ ]exhausted)/.test(signal)
  ) {
    return { status: "exhausted", code: "quota_exhausted" };
  }
  if (status === 429) return { status: "transient", code: "rate_limited" };
  if (
    status === 401
    || signal.includes("invalid_api_key")
    || signal.includes("invalidapikey")
    || signal.includes("authentication_error")
    || signal.includes("unauthorized")
  ) {
    return { status: "invalid", code: "invalid_api_key" };
  }
  if (signal.includes("workspace") && (signal.includes("not found") || signal.includes("not_found") || signal.includes("invalid"))) {
    return { status: "invalid", code: "workspace_not_found" };
  }
  if (status === 403 && (signal.includes("accessdenied") || signal.includes("access_denied") || signal.includes("forbidden") || signal.includes("permission"))) {
    return { status: "invalid", code: "permission_denied" };
  }
  return { status: "transient", code: "upstream_error" };
}

type SocketFactory = (url: string, options: WebSocket.ClientOptions) => WebSocket;

/** Check the same model/space/protocol as desktop, without uploading audio.
 * Session acceptance is not a remaining-token balance or an inference guarantee. */
export async function probeAlibabaKey(
  credential: ProviderCredential,
  timeoutMs = PROBE_TIMEOUT_MS,
  connect: SocketFactory = (url, options) => new WebSocket(url, options),
): Promise<ProbeOutcome> {
  if (credential.provider === "google") {
    return { status: "healthy" };
  }
  const workspace = credential.workspaceId.trim();
  if (!/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(workspace)) {
    return { status: "invalid", code: "workspace_not_found" };
  }
  const url = `wss://${workspace}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=${KEY_HEALTH_MODEL}`;
  return new Promise(resolve => {
    let socket: WebSocket | undefined;
    let settled = false;
    const finish = (outcome: ProbeOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.terminate();
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ status: "transient", code: "timeout" }), timeoutMs);
    try {
      socket = connect(url, {
        headers: { Authorization: `Bearer ${credential.apiKey}` },
        handshakeTimeout: timeoutMs,
        maxPayload: 64 * 1024,
        followRedirects: false,
      });
      let configured = false;
      socket.on("message", data => {
        if (settled) return;
        try {
          const event = JSON.parse(data.toString());
          // Regional endpoints also send bare {code,message,request_id}
          // failures without a realtime `type`, immediately before closing.
          if (event.type === "error" ||
            (typeof event.code === "string" && typeof event.message === "string")) {
            const error = event.error ?? event;
            finish(classifyAlibabaError(Number(error.status_code ?? event.status_code) || 0,
              String(error.code ?? ""), String(error.type ?? ""), String(error.message ?? "")));
          } else if (event.type === "session.created" && !configured) {
            configured = true;
            socket!.send(JSON.stringify({
              event_id: "key_health_check", type: "session.update",
              session: { output_modalities: ["text"], translation: { language: "zh" } },
            }));
          } else if (event.type === "session.updated" && configured) {
            finish({ status: "healthy" });
          }
        } catch { finish({ status: "transient", code: "upstream_error" }); }
      });
      socket.on("unexpected-response", (_request, response) => {
        // Never retain a raw response, or follow a redirect with credentials.
        let body = "", size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 16 * 1024) {
            finish({ status: "transient", code: "upstream_error" });
            response.destroy();
          } else body += chunk.toString("utf8");
        });
        response.on("end", () => {
          try {
            const payload = JSON.parse(body);
            const error = payload.error ?? payload;
            finish(classifyAlibabaError(response.statusCode ?? 0,
              String(error.code ?? ""), String(error.type ?? ""), String(error.message ?? "")));
          } catch { finish(classifyAlibabaError(response.statusCode ?? 0)); }
          body = "";
        });
        response.on("error", () => finish({ status: "transient", code: "unreachable" }));
      });
      socket.on("error", () => finish({ status: "transient", code: "unreachable" }));
      socket.on("close", () => finish({ status: "transient", code: "upstream_error" }));
    } catch { finish({ status: "transient", code: "unreachable" }); }
  });
}

const activeChecks = new WeakSet<KeyPool>();

async function checkOneKey(
  keyPool: KeyPool,
  item: { id: string; name: string; version: number; credential: ProviderCredential },
  probe: KeyHealthProbe,
  now: () => number,
  confirmDelayMs: number,
  summary: KeyHealthSummary,
) {
  summary.checked += 1;
  let outcome = await probe(item.credential);
  if (outcome.status === "healthy") {
    keyPool.recordHealth(item.id, item.version, "healthy", "", now());
    summary.healthy += 1;
    return;
  }
  if (outcome.status === "transient") {
    keyPool.recordHealth(item.id, item.version, "warning", outcome.code, now());
    summary.warnings += 1;
    return;
  }
  // Re-probe once before quarantining to guard against transient upstream errors.
  if (confirmDelayMs > 0) await new Promise(resolve => setTimeout(resolve, confirmDelayMs));
  const confirmed = await probe(item.credential);
  if (confirmed.status === "healthy") {
    keyPool.recordHealth(item.id, item.version, "healthy", "", now());
    summary.healthy += 1;
  } else if (confirmed.status === "transient") {
    keyPool.recordHealth(item.id, item.version, "warning", confirmed.code, now());
    summary.warnings += 1;
  } else {
    if (confirmed.status !== outcome.status || confirmed.code !== outcome.code) {
      keyPool.recordHealth(item.id, item.version, "warning", "upstream_error", now());
      summary.warnings += 1;
      return;
    }
    outcome = confirmed;
    const result = keyPool.quarantineKey(item.id, item.version, outcome.status, outcome.code, now());
    if (result.disabled) {
      summary.disabled += 1;
      summary.evicted += result.evicted;
    }
  }
}

/** Background staggered check: probes at most ONE actively-used key per tick,
 * skipping idle keys and never bursting all keys at once from the same IP. */
export async function runNextKeyHealthCheck(
  keyPool: KeyPool,
  options: {
    probe?: KeyHealthProbe;
    now?: () => number;
    confirmDelayMs?: number;
    minRecheckMs?: number;
  } = {},
): Promise<KeyHealthSummary> {
  if (activeChecks.has(keyPool)) {
    return { checked: 0, healthy: 0, warnings: 0, disabled: 0, evicted: 0, skipped: true };
  }
  activeChecks.add(keyPool);
  const probe = options.probe ?? probeAlibabaKey;
  const now = options.now ?? (() => Date.now());
  const confirmDelayMs = options.confirmDelayMs ?? DEFAULT_CONFIRM_DELAY_MS;
  const minRecheckMs = options.minRecheckMs ?? KEY_HEALTH_MIN_RECHECK_MS;
  const summary: KeyHealthSummary = { checked: 0, healthy: 0, warnings: 0, disabled: 0, evicted: 0, skipped: false };
  try {
    const due = keyPool.nextDueCredential(now(), minRecheckMs);
    if (!due || due.credential.provider === "google") return summary;
    await checkOneKey(keyPool, due, probe, now, confirmDelayMs, summary);
    return summary;
  } finally {
    activeChecks.delete(keyPool);
  }
}

export async function runKeyHealthCheck(
  keyPool: KeyPool,
  options: {
    probe?: KeyHealthProbe;
    now?: () => number;
    confirmDelayMs?: number;
  } = {},
): Promise<KeyHealthSummary> {
  if (activeChecks.has(keyPool)) {
    return { checked: 0, healthy: 0, warnings: 0, disabled: 0, evicted: 0, skipped: true };
  }
  activeChecks.add(keyPool);
  const probe = options.probe ?? probeAlibabaKey;
  const now = options.now ?? (() => Date.now());
  const confirmDelayMs = options.confirmDelayMs ?? DEFAULT_CONFIRM_DELAY_MS;
  const summary: KeyHealthSummary = { checked: 0, healthy: 0, warnings: 0, disabled: 0, evicted: 0, skipped: false };
  try {
    const keys = keyPool.enabledCredentials().filter(item => item.credential.provider !== "google");
    for (const item of keys) {
      await checkOneKey(keyPool, item, probe, now, confirmDelayMs, summary);
    }
    return summary;
  } finally {
    activeChecks.delete(keyPool);
  }
}
