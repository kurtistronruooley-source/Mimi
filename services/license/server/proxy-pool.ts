import { createCipheriv, createDecipheriv, randomBytes, randomInt } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { PoolError } from "./key-pool.js";
import type { Store } from "./store.js";

export const GEMINI_LIVE_PROBE_URL = "https://generativelanguage.googleapis.com/";
export const DEFAULT_PROXY_REGION_FILTER = "美国|日本|US|JP|USA|United States|Japan|Tokyo|Osaka|Los Angeles|San Jose|Seattle|Silicon|Dallas|Chicago|New York";
/** Refresh proxy subscription & re-benchmark every 2 hours (never churn healthy nodes). */
export const PROXY_REFRESH_INTERVAL_MS = 2 * 60 * 60_000;
export const MAX_ACTIVE_PROXY_NODES = 20;
export const MAX_USERS_PER_PROXY_NODE = 8;
export const MAX_FALLBACK_PROXY_NODES = 4;
const SUPPORTED_TYPES = new Set(["ss", "ssr", "vmess", "vless", "trojan", "hysteria", "hysteria2", "tuic", "anytls", "socks5", "http"]);
const EXCLUDED_NAME_RE = /剩余|流量|到期|过期|官网|重置|公告|套餐|续费|网址|失联|客服|群|invite|expire|traffic/i;
const JP_REGION_RE = /日本|JP|Japan|Tokyo|Osaka/i;
const US_REGION_RE = /美国|US|USA|United States|Los Angeles|San Jose|Seattle|Silicon|Dallas|Chicago|New York/i;

export type ClashProxyNode = Record<string, unknown> & {
  name: string;
  type: string;
  server: string;
  port: number;
};

export type ActiveProxyEntry = {
  node: ClashProxyNode;
  delayMs: number;
  version: number;
};

export type IssuedProxyFallback = {
  name: string;
  delayMs: number;
  node: ClashProxyNode;
};

export type IssuedProxyNode = {
  version: number;
  name: string;
  delayMs: number;
  node: ClashProxyNode;
  fallbackNodes?: IssuedProxyFallback[];
};

export type ProxyProbeMode = "gemini_e2e" | "tcp_fallback" | "none";

export type ProxyBenchmarkResult = {
  ranked: { node: ClashProxyNode; delayMs: number }[];
  probeMode: ProxyProbeMode;
  tested: number;
};

export type ProxyBenchmarker = (nodes: ClashProxyNode[]) => Promise<ProxyBenchmarkResult>;
export type ProxySubscriptionFetcher = (url: string) => Promise<string>;

type StoredProxyState = {
  subscriptionUrl: string;
  activeNodes?: ActiveProxyEntry[];
  probeMode?: ProxyProbeMode;
  candidateCount?: number;
  testedAt?: number;
  lastError?: string;
};

function maskUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const tail = raw.length > 10 ? raw.slice(-4) : "";
    return `${u.protocol}//${u.host}/••••••••${tail}`;
  } catch {
    return raw ? "••••••••" : "";
  }
}

function unquote(value: string): string {
  const s = value.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/''/g, "'");
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "" || s === "null" || s === "~") return null;
  if (s === "true") return true;
  if (s === "false") return false;
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) return unquote(s);
  if (s.startsWith("[") && s.endsWith("]")) {
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    return splitTopLevel(inner, ",").map(parseScalar);
  }
  if (s.startsWith("{") && s.endsWith("}")) {
    return parseFlowObject(s);
  }
  return s;
}

function splitTopLevel(input: string, sep: string): string[] {
  const parts: string[] = [];
  let cur = "", depth = 0, quote: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote) {
      cur += ch;
      if (ch === quote && input[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch; cur += ch;
    } else if (ch === "{" || ch === "[") {
      depth++; cur += ch;
    } else if (ch === "}" || ch === "]") {
      depth = Math.max(0, depth - 1); cur += ch;
    } else if (ch === sep && depth === 0) {
      parts.push(cur); cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

function parseFlowObject(flow: string): Record<string, unknown> {
  const inner = flow.trim().replace(/^\{/, "").replace(/\}$/, "").trim();
  const obj: Record<string, unknown> = {};
  for (const part of splitTopLevel(inner, ",")) {
    const idx = findKeyColon(part);
    if (idx <= 0) continue;
    const key = unquote(part.slice(0, idx));
    const val = part.slice(idx + 1).trim();
    obj[key] = parseScalar(val);
  }
  return obj;
}

function findKeyColon(line: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote && line[i - 1] !== "\\") quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ":" && (i + 1 === line.length || /\s/.test(line[i + 1]))) {
      return i;
    }
  }
  return -1;
}

function normalizeNode(raw: Record<string, unknown>): ClashProxyNode | null {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const type = typeof raw.type === "string" ? raw.type.trim().toLowerCase() : "";
  const server = typeof raw.server === "string" ? raw.server.trim() : "";
  const port = typeof raw.port === "number" ? raw.port : Number(raw.port);
  if (!name || !SUPPORTED_TYPES.has(type) || !server || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { ...raw, name, type, server, port };
}

/** Parse the `proxies:` section from a Clash YAML subscription (supports both
 * flow-style `- {name: ...}` and multi-line block YAML with nested maps). */
export function parseClashProxies(yamlText: string): ClashProxyNode[] {
  const lines = yamlText.replace(/\r\n/g, "\n").split("\n");
  let inProxies = false;
  let proxiesIndent = 0;
  const rawNodes: Record<string, unknown>[] = [];
  let current: Record<string, unknown> | null = null;
  let currentIndent = 0;
  const nestedStack: { indent: number; target: Record<string, unknown> }[] = [];

  const flush = () => {
    if (current) rawNodes.push(current);
    current = null;
    nestedStack.length = 0;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;

    if (!inProxies) {
      if (/^proxies\s*:\s*$/.test(trimmed)) {
        inProxies = true;
        proxiesIndent = indent;
      }
      continue;
    }
    if (indent <= proxiesIndent && !trimmed.startsWith("-")) {
      flush();
      break;
    }
    if (trimmed.startsWith("- ") || trimmed === "-") {
      flush();
      const rest = trimmed.slice(1).trim();
      if (rest.startsWith("{") && rest.endsWith("}")) {
        rawNodes.push(parseFlowObject(rest));
      } else {
        current = {};
        currentIndent = indent;
        nestedStack.push({ indent, target: current });
        const idx = findKeyColon(rest);
        if (idx > 0) {
          const k = unquote(rest.slice(0, idx));
          const v = rest.slice(idx + 1).trim();
          current[k] = parseScalar(v);
        }
      }
      continue;
    }
    if (current && indent > currentIndent) {
      while (nestedStack.length > 1 && nestedStack[nestedStack.length - 1].indent >= indent) {
        nestedStack.pop();
      }
      const parent = nestedStack[nestedStack.length - 1].target;
      const idx = findKeyColon(trimmed);
      if (idx > 0) {
        const k = unquote(trimmed.slice(0, idx));
        const v = trimmed.slice(idx + 1).trim();
        if (v === "") {
          const child: Record<string, unknown> = {};
          parent[k] = child;
          nestedStack.push({ indent, target: child });
        } else {
          parent[k] = parseScalar(v);
        }
      }
    }
  }
  flush();

  const seen = new Set<string>();
  const result: ClashProxyNode[] = [];
  for (const item of rawNodes) {
    const node = normalizeNode(item);
    if (!node || seen.has(node.name)) continue;
    seen.add(node.name);
    result.push(node);
  }
  return result;
}

export function filterRegionNodes(nodes: ClashProxyNode[], regionFilter: string): ClashProxyNode[] {
  const pattern = (regionFilter.trim() || DEFAULT_PROXY_REGION_FILTER).trim();
  let regex: RegExp;
  try {
    regex = new RegExp(pattern, "i");
  } catch {
    regex = new RegExp(DEFAULT_PROXY_REGION_FILTER, "i");
  }
  return nodes.filter(node => !EXCLUDED_NAME_RE.test(node.name) && regex.test(node.name));
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function tcpRtt(host: string, port: number, timeoutMs = 4_000): Promise<number | null> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = netConnect({ host, port });
    const done = (delay: number | null) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(delay);
    };
    socket.setTimeout(timeoutMs, () => done(null));
    socket.once("connect", () => done(Math.max(1, Date.now() - started)));
    socket.once("error", () => done(null));
  });
}

function resolveMihomoBinary(explicitPath?: string): string | null {
  const candidates = [
    explicitPath,
    process.env.MIHOMO_PATH,
    process.platform === "win32" ? "E:/TeacherCuiAuth/bin/mihomo.exe" : "/usr/local/bin/mihomo",
    join(process.cwd(), "../../src-tauri/binaries/mihomo-x86_64-pc-windows-msvc.exe"),
  ].filter((v): v is string => !!v);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function benchmarkViaMihomo(mihomoPath: string, nodes: ClashProxyNode[]): Promise<ProxyBenchmarkResult> {
  const ctrlPort = await findFreePort();
  const dir = mkdtempSync(join(tmpdir(), "tc-proxy-bench-"));
  const cfgPath = join(dir, "config.yaml");
  const secret = randomBytes(16).toString("hex");
  // JSON is valid YAML 1.2 and prevents any escaping bugs in node fields.
  // Use IP-literal DoH resolvers so host Clash TUN Fake-IP (198.18.0.0/16)
  // hijacking on UDP/53 cannot poison proxy server hostname resolution.
  const dohResolvers = [
    "https://223.5.5.5/dns-query",
    "https://1.12.12.12/dns-query",
  ];
  const config = {
    "allow-lan": false,
    "bind-address": "127.0.0.1",
    mode: "rule",
    "log-level": "silent",
    ipv6: false,
    "tcp-concurrent": true,
    "unified-delay": true,
    dns: {
      enable: true,
      ipv6: false,
      "enhanced-mode": "redir-host",
      "default-nameserver": dohResolvers,
      "proxy-server-nameserver": dohResolvers,
      nameserver: dohResolvers,
    },
    "external-controller": `127.0.0.1:${ctrlPort}`,
    secret,
    proxies: nodes,
    rules: ["MATCH,DIRECT"],
  };
  writeFileSync(cfgPath, JSON.stringify(config), { mode: 0o600 });

  const child = spawn(mihomoPath, ["-d", dir, "-f", cfgPath], {
    stdio: "ignore",
    windowsHide: true,
  });

  try {
    // Wait up to 4s for external-controller to become ready.
    const base = `http://127.0.0.1:${ctrlPort}`;
    const headers = { Authorization: `Bearer ${secret}` };
    let ready = false;
    for (let i = 0; i < 20; i++) {
      try {
        const res = await fetch(`${base}/version`, { headers, signal: AbortSignal.timeout(400) });
        if (res.ok) { ready = true; break; }
      } catch { /* retry */ }
      await new Promise(r => setTimeout(r, 200));
    }
    if (!ready) return { ranked: [], probeMode: "gemini_e2e", tested: 0 };

    const results: { node: ClashProxyNode; delayMs: number; score: number }[] = [];
    const failed: ClashProxyNode[] = [];
    const concurrency = 12;
    const probeOnce = async (nodeName: string): Promise<number | null> => {
      try {
        const url = `${base}/proxies/${encodeURIComponent(nodeName)}/delay?url=${encodeURIComponent(GEMINI_LIVE_PROBE_URL)}&timeout=4000`;
        const res = await fetch(url, { headers, signal: AbortSignal.timeout(4500) });
        if (!res.ok) return null;
        const data = await res.json() as { delay?: number };
        return typeof data.delay === "number" && data.delay > 0 ? Math.round(data.delay) : null;
      } catch {
        return null;
      }
    };
    const scoreNode = (node: ClashProxyNode, delay: number) => {
      const basicPenalty = /\bbasic\b/i.test(node.name) ? 350 : 0;
      const protocolPenalty = node.type === "ssr" ? 300 : 0;
      const slowPenalty = delay > 2200 ? 300 : 0;
      return delay + basicPenalty + protocolPenalty + slowPenalty;
    };
    const probeBatch = async (batch: ClashProxyNode[], collectFailures: boolean) => {
      let cursor = 0;
      const worker = async () => {
        while (cursor < batch.length) {
          const node = batch[cursor++];
          const delay = await probeOnce(node.name);
          if (delay === null || delay > 4000) {
            if (collectFailures) failed.push(node);
            continue;
          }
          results.push({ node, delayMs: delay, score: scoreNode(node, delay) });
        }
      };
      await Promise.all(Array.from({ length: Math.min(concurrency, batch.length) }, worker));
    };
    await probeBatch(nodes, true);
    // If a transient network hiccup caused unusually few nodes to pass, retry failed candidates once.
    if (results.length < 6 && failed.length > 0 && nodes.length >= 10) {
      await probeBatch(failed, false);
    }
    results.sort((a, b) => a.score - b.score || a.delayMs - b.delayMs);
    return {
      ranked: results.map(({ node, delayMs }) => ({ node, delayMs })),
      probeMode: "gemini_e2e",
      tested: nodes.length,
    };
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    setTimeout(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }, 500);
  }
}

async function benchmarkViaTcpFallback(nodes: ClashProxyNode[]): Promise<ProxyBenchmarkResult> {
  const results: { node: ClashProxyNode; delayMs: number }[] = [];
  const concurrency = 12;
  let cursor = 0;
  const worker = async () => {
    while (cursor < nodes.length) {
      const node = nodes[cursor++];
      const delay = await tcpRtt(node.server, node.port, 3000);
      if (delay !== null) results.push({ node, delayMs: delay });
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, nodes.length) }, worker));
  results.sort((a, b) => a.delayMs - b.delayMs);
  return { ranked: results, probeMode: "tcp_fallback", tested: nodes.length };
}

export async function defaultFetchSubscription(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { "User-Agent": "clash-verge/v1.7.7" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`subscription_http_${response.status}`);
  return response.text();
}

export class ProxyPool {
  private readonly master: Buffer;
  private refreshing = false;
  constructor(
    private db: Store,
    master: Buffer,
    private options: {
      fetcher?: ProxySubscriptionFetcher;
      benchmarker?: ProxyBenchmarker;
      mihomoPath?: string;
    } = {},
  ) {
    if (master.length !== 32) throw new PoolError("key_store_unavailable");
    this.master = Buffer.from(master);
  }

  private readRow(): { state: StoredProxyState; version: number; enabled: boolean; regionFilter: string; updatedAt: number } | undefined {
    const row = this.db.prepare("SELECT encrypted,version,enabled,region_filter,updated_at FROM proxy_configuration WHERE id=1")
      .get() as { encrypted: string; version: number; enabled: number; region_filter: string; updated_at: number } | undefined;
    if (!row) return undefined;
    let plain: Buffer | undefined;
    try {
      const bytes = Buffer.from(row.encrypted, "base64");
      const decipher = createDecipheriv("aes-256-gcm", this.master, bytes.subarray(0, 12));
      decipher.setAAD(Buffer.from(`proxy:${row.version}`));
      decipher.setAuthTag(bytes.subarray(-16));
      plain = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
      const state = JSON.parse(plain.toString()) as StoredProxyState;
      return {
        state,
        version: row.version,
        enabled: !!row.enabled,
        regionFilter: row.region_filter || DEFAULT_PROXY_REGION_FILTER,
        updatedAt: row.updated_at,
      };
    } catch {
      throw new PoolError("key_store_unavailable");
    } finally {
      plain?.fill(0);
    }
  }

  private writeRow(state: StoredProxyState, version: number, enabled: boolean, regionFilter: string, now: number) {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.master, iv);
    cipher.setAAD(Buffer.from(`proxy:${version}`));
    const plain = Buffer.from(JSON.stringify(state));
    try {
      const encrypted = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64");
      this.db.prepare(`INSERT INTO proxy_configuration(id,encrypted,version,enabled,region_filter,updated_at)
        VALUES(1,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
        encrypted=excluded.encrypted,version=excluded.version,enabled=excluded.enabled,region_filter=excluded.region_filter,updated_at=excluded.updated_at`)
        .run(encrypted, version, enabled ? 1 : 0, regionFilter, now);
    } finally {
      plain.fill(0);
    }
  }

  private leaseCounts(now: number): Map<string, number> {
    const rows = this.db.prepare(`SELECT l.node_name, count(*) AS n FROM proxy_leases l
      JOIN sessions s ON s.token_hash=l.token_hash JOIN accounts a ON a.id=s.user_id
      WHERE a.disabled=0 AND a.expires_at>? AND a.provider_route='google' GROUP BY l.node_name`).all(now) as { node_name: string; n: number }[];
    return new Map(rows.map(r => [r.node_name, r.n]));
  }

  /** Remove any proxy lease held by a session (e.g. non-Google accounts). */
  releaseForSession(tokenHash: string) {
    this.db.prepare("DELETE FROM proxy_leases WHERE token_hash=?").run(tokenHash);
  }

  status(now = Date.now()) {
    const current = this.readRow();
    if (!current) {
      return {
        configured: false, enabled: false, version: 0, subscriptionMask: "",
        regionFilter: DEFAULT_PROXY_REGION_FILTER,
        activeNodeCount: 0, maxUsersPerNode: MAX_USERS_PER_PROXY_NODE,
        occupiedTotal: 0,
        bestNodeName: "", bestDelayMs: null as number | null, probeMode: "none" as ProxyProbeMode,
        candidateCount: 0, testedAt: null as number | null, lastError: "",
      };
    }
    const active = current.state.activeNodes ?? [];
    const counts = this.leaseCounts(now);
    const occupiedTotal = [...counts.values()].reduce((sum, n) => sum + n, 0);
    return {
      configured: !!current.state.subscriptionUrl,
      enabled: current.enabled,
      version: current.version,
      subscriptionMask: maskUrl(current.state.subscriptionUrl),
      regionFilter: current.regionFilter,
      activeNodeCount: active.length,
      maxUsersPerNode: MAX_USERS_PER_PROXY_NODE,
      occupiedTotal,
      bestNodeName: active[0]?.node.name ?? "",
      bestDelayMs: active[0]?.delayMs ?? null,
      probeMode: current.state.probeMode ?? "none",
      candidateCount: current.state.candidateCount ?? 0,
      testedAt: current.state.testedAt ?? null,
      lastError: current.state.lastError ?? "",
    };
  }

  save(input: { subscriptionUrl?: unknown; enabled?: unknown; regionFilter?: unknown }, now: number) {
    const existing = this.readRow();
    let subscriptionUrl = existing?.state.subscriptionUrl ?? "";
    if (input.subscriptionUrl !== undefined) {
      if (typeof input.subscriptionUrl !== "string") throw new PoolError("invalid_proxy_configuration");
      const trimmed = input.subscriptionUrl.trim();
      try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error();
      } catch {
        throw new PoolError("invalid_proxy_configuration");
      }
      subscriptionUrl = trimmed;
    }
    if (!subscriptionUrl) throw new PoolError("invalid_proxy_configuration");
    const enabled = input.enabled === undefined ? (existing?.enabled ?? true) : Boolean(input.enabled);
    const regionFilter = typeof input.regionFilter === "string" && input.regionFilter.trim()
      ? input.regionFilter.trim().slice(0, 300)
      : (existing?.regionFilter ?? DEFAULT_PROXY_REGION_FILTER);
    const nextVersion = (existing?.version ?? 0) + 1;
    const nextState: StoredProxyState = {
      ...(existing?.state ?? { subscriptionUrl }),
      subscriptionUrl,
      lastError: "",
    };
    this.db.transaction(() => {
      this.writeRow(nextState, nextVersion, enabled, regionFilter, now);
    }).immediate();
    return this.status(now);
  }

  /** Pull subscription, filter US/JP nodes, benchmark against
   * `generativelanguage.googleapis.com:443`, and retain up to 20 fastest
   * reachable nodes (preserving each unchanged node's version so sticky
   * clients are never churned while their node stays healthy). */
  async refresh(now = Date.now()) {
    if (this.refreshing) return { skipped: true, status: this.status(now) };
    const current = this.readRow();
    if (!current || !current.state.subscriptionUrl) return { skipped: false, status: this.status(now) };
    this.refreshing = true;
    const fetcher = this.options.fetcher ?? defaultFetchSubscription;
    try {
      const yaml = await fetcher(current.state.subscriptionUrl);
      const parsed = parseClashProxies(yaml);
      const candidates = filterRegionNodes(parsed, current.regionFilter);
      if (candidates.length === 0) {
        this.writeRow(
          { ...current.state, candidateCount: 0, testedAt: now, lastError: "no_matching_region_nodes" },
          current.version, current.enabled, current.regionFilter, now,
        );
        return { skipped: false, status: this.status(now) };
      }
      const benchmarker = this.options.benchmarker ?? (async (nodes: ClashProxyNode[]) => {
        const mihomo = resolveMihomoBinary(this.options.mihomoPath);
        return mihomo ? benchmarkViaMihomo(mihomo, nodes) : benchmarkViaTcpFallback(nodes);
      });
      const result = await benchmarker(candidates);
      const reachable = result.ranked.slice(0, MAX_ACTIVE_PROXY_NODES);
      if (reachable.length === 0) {
        this.writeRow(
          { ...current.state, activeNodes: [], candidateCount: candidates.length, probeMode: result.probeMode, testedAt: now, lastError: "all_nodes_unreachable" },
          current.version + 1, current.enabled, current.regionFilter, now,
        );
        return { skipped: false, status: this.status(now) };
      }

      const prevByName = new Map((current.state.activeNodes ?? []).map(entry => [entry.node.name, entry]));
      let maxNodeVersion = Math.max(current.version, ...(current.state.activeNodes ?? []).map(e => e.version));
      const activeNodes: ActiveProxyEntry[] = reachable.map(({ node, delayMs }) => {
        const prev = prevByName.get(node.name);
        if (prev && JSON.stringify(prev.node) === JSON.stringify(node)) {
          return { node, delayMs, version: prev.version };
        }
        maxNodeVersion += 1;
        return { node, delayMs, version: maxNodeVersion };
      });
      this.writeRow(
        {
          subscriptionUrl: current.state.subscriptionUrl,
          activeNodes,
          probeMode: result.probeMode,
          candidateCount: candidates.length,
          testedAt: now,
          lastError: "",
        },
        maxNodeVersion,
        current.enabled,
        current.regionFilter,
        now,
      );
      return { skipped: false, status: this.status(now) };
    } catch {
      this.writeRow(
        { ...current.state, testedAt: now, lastError: "subscription_fetch_failed" },
        current.version, current.enabled, current.regionFilter, now,
      );
      return { skipped: false, status: this.status(now) };
    } finally {
      this.refreshing = false;
    }
  }

  private buildFallbackNodes(active: ActiveProxyEntry[], primary: ActiveProxyEntry): IssuedProxyFallback[] {
    const others = active.filter(entry => entry.node.name !== primary.node.name);
    if (others.length === 0) return [];
    const primaryIsJp = JP_REGION_RE.test(primary.node.name);
    const primaryIsUs = US_REGION_RE.test(primary.node.name);
    const oppositeRegion = others.filter(entry =>
      primaryIsJp ? US_REGION_RE.test(entry.node.name) : primaryIsUs ? JP_REGION_RE.test(entry.node.name) : false,
    );
    const chosen: ActiveProxyEntry[] = [];
    const seen = new Set<string>([primary.node.name]);
    const take = (list: ActiveProxyEntry[], limit: number) => {
      for (const entry of list) {
        if (chosen.length >= MAX_FALLBACK_PROXY_NODES || chosen.length >= limit) break;
        if (seen.has(entry.node.name)) continue;
        seen.add(entry.node.name);
        chosen.push(entry);
      }
    };
    // Ensure region diversity (mix JP + US) so local mihomo url-test/fallback can route around single-region ISP congestion.
    take(oppositeRegion, 2);
    take(others, MAX_FALLBACK_PROXY_NODES);
    return chosen.map(entry => ({ name: entry.node.name, delayMs: entry.delayMs, node: entry.node }));
  }

  private formatIssued(active: ActiveProxyEntry[], primary: ActiveProxyEntry): IssuedProxyNode {
    const fallbackNodes = this.buildFallbackNodes(active, primary);
    return {
      version: primary.version,
      name: primary.node.name,
      delayMs: primary.delayMs,
      node: primary.node,
      ...(fallbackNodes.length > 0 ? { fallbackNodes } : {}),
    };
  }

  private pickRandomAvailable(active: ActiveProxyEntry[], now: number, excludeNodeName?: string): ActiveProxyEntry | undefined {
    if (active.length === 0) return undefined;
    const counts = this.leaseCounts(now);
    const pool = excludeNodeName && active.length > 1
      ? active.filter(entry => entry.node.name !== excludeNodeName)
      : active;
    const available = pool.filter(entry => (counts.get(entry.node.name) ?? 0) < MAX_USERS_PER_PROXY_NODE);
    if (available.length > 0) {
      // Favor the fastest top slice while still spreading load across multiple healthy nodes.
      const topSlice = available.slice(0, Math.min(available.length, 8));
      return topSlice[randomInt(0, topSlice.length)];
    }
    if (excludeNodeName && pool.length > 0) {
      // Fallback to least-loaded alternative node when explicitly switching away from a failed node.
      const sorted = [...pool].sort((a, b) => (counts.get(a.node.name) ?? 0) - (counts.get(b.node.name) ?? 0));
      return sorted[0];
    }
    return undefined;
  }

  /** Assign 1 primary healthy node (max 3 users per node) plus up to 4 diverse
   * fallback nodes so desktop built-in mihomo can run local url-test/fallback. */
  assignForSession(tokenHash: string, now: number): IssuedProxyNode | undefined {
    const current = this.readRow();
    if (!current || !current.enabled) return undefined;
    const active = current.state.activeNodes ?? [];
    const chosen = this.pickRandomAvailable(active, now);
    if (!chosen) return undefined;
    this.db.prepare("INSERT OR REPLACE INTO proxy_leases(token_hash,node_name,node_version,created_at) VALUES(?,?,?,?)")
      .run(tokenHash, chosen.node.name, chosen.version, now);
    return this.formatIssued(active, chosen);
  }

  /** Force-rotate a session to a different healthy node (e.g. local ISP cannot reach current node or user clicked Switch). */
  rotateForSession(tokenHash: string, now: number): IssuedProxyNode | undefined {
    const current = this.readRow();
    if (!current || !current.enabled) return undefined;
    const active = current.state.activeNodes ?? [];
    if (active.length === 0) return undefined;
    const lease = this.db.prepare("SELECT node_name FROM proxy_leases WHERE token_hash=?")
      .get(tokenHash) as { node_name: string } | undefined;
    const chosen = this.pickRandomAvailable(active, now, lease?.node_name);
    if (!chosen) return undefined;
    this.db.prepare("INSERT OR REPLACE INTO proxy_leases(token_hash,node_name,node_version,created_at) VALUES(?,?,?,?)")
      .run(tokenHash, chosen.node.name, chosen.version, now);
    return this.formatIssued(active, chosen);
  }

  /** Sticky heartbeat check: keep the session's current node unchanged as long as
   * it remains healthy in the active pool. Only push a new node if the current
   * node became unavailable, its underlying config changed, or the client
   * explicitly requested a switch (`forceSwitch`). */
  heartbeatForSession(tokenHash: string, clientProxyVersion: number | undefined, now: number, forceSwitch = false): IssuedProxyNode | undefined {
    if (forceSwitch) return this.rotateForSession(tokenHash, now);
    const current = this.readRow();
    if (!current || !current.enabled) return undefined;
    const active = current.state.activeNodes ?? [];
    if (active.length === 0) return undefined;

    const lease = this.db.prepare("SELECT node_name,node_version FROM proxy_leases WHERE token_hash=?")
      .get(tokenHash) as { node_name: string; node_version: number } | undefined;
    if (lease) {
      const stillHealthy = active.find(entry => entry.node.name === lease.node_name);
      if (stillHealthy) {
        if (stillHealthy.version !== lease.node_version) {
          this.db.prepare("UPDATE proxy_leases SET node_version=? WHERE token_hash=?").run(stillHealthy.version, tokenHash);
        }
        // Only push if the client does not yet hold this node's current version.
        if (clientProxyVersion === stillHealthy.version) return undefined;
        return this.formatIssued(active, stillHealthy);
      }
      // Current node is no longer healthy -> release stale lease and reassign to a healthy node (< 3 users).
      this.db.prepare("DELETE FROM proxy_leases WHERE token_hash=?").run(tokenHash);
    }
    return this.assignForSession(tokenHash, now);
  }
}
