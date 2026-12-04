import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { createApp } from "../server/app.js";
import { KeyPool } from "../server/key-pool.js";
import { filterRegionNodes, parseClashProxies, ProxyPool } from "../server/proxy-pool.js";
import { digest, hashPassword, openStore, secret } from "../server/store.js";

const SAMPLE_CLASH_YAML = `
port: 7890
proxies:
  - {name: "剩余流量：100GB", type: ss, server: 1.1.1.1, port: 443, cipher: aes-128-gcm, password: "x"}
  - {name: "香港 01", type: trojan, server: hk.example.com, port: 443, password: "p1"}
  - {name: "日本 东京 01", type: trojan, server: jp1.example.com, port: 443, password: "p2", sni: jp1.example.com}
  - name: "美国 洛杉矶 01"
    type: vmess
    server: us1.example.com
    port: 8443
    uuid: 11111111-1111-1111-1111-111111111111
    alterId: 0
    cipher: auto
    tls: true
    network: ws
    ws-opts:
      path: /ws
      headers:
        Host: us1.example.com
proxy-groups:
  - name: Auto
    type: url-test
`;

test("parseClashProxies parses flow and block YAML and filters US/JP nodes cleanly", () => {
  const all = parseClashProxies(SAMPLE_CLASH_YAML);
  assert.equal(all.length, 4);
  const usNode = all.find(n => n.name === "美国 洛杉矶 01")!;
  assert.equal(usNode.type, "vmess");
  assert.equal(usNode.port, 8443);
  assert.equal((usNode["ws-opts"] as { path: string }).path, "/ws");

  const filtered = filterRegionNodes(all, "");
  assert.deepEqual(filtered.map(n => n.name), ["日本 东京 01", "美国 洛杉矶 01"]);
});

test("proxy pool serves Google accounts only, caps each node at 8 users, keeps sticky healthy nodes across refreshes, and switches only when a node dies", async () => {
  const db = openStore(":memory:"), master = randomBytes(32), keyPool = new KeyPool(db, master);
  let time = Date.now();
  const password = secret(), hash = await hashPassword(password), token = secret(), csrf = secret();
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('admin','administrator',?,'admin',NULL,?)").run(hash, time);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), "admin", digest(csrf), time, time);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at,provider_route) VALUES('ali0','alibaba0',?,'student',?,?,'alibaba')").run(hash, time + 86400_000, time);
  for (let i = 0; i < 17; i++) {
    db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at,provider_route) VALUES(?,?,?,'student',?,?,'google')").run(`u${i}`, `student${i}`, hash, time + 86400_000, time);
  }
  keyPool.save({ name: "AliKey1", provider: "alibaba", apiKey: "sk-" + secret(), workspaceId: "ws-unit", capacity: 5 }, time);
  for (let k = 0; k < 6; k++) {
    keyPool.save({ name: `GoogleKey${k}`, provider: "google", apiKey: "AIza" + "A".repeat(28) + String(k).padStart(2, "0"), capacity: 3 }, time);
  }

  let dropNodeName = "";
  const proxyPool = new ProxyPool(db, master, {
    fetcher: async () => SAMPLE_CLASH_YAML,
    benchmarker: async (nodes) => ({
      ranked: nodes
        .filter(n => n.name !== dropNodeName)
        .map((node, idx) => ({ node, delayMs: 90 + idx * 30 })),
      probeMode: "gemini_e2e",
      tested: nodes.length,
    }),
  });
  const app = await createApp({ db, keyPool, proxyPool, origin: "https://unit.invalid", now: () => time });
  const headers = { origin: "https://unit.invalid", "x-teacher-cui-admin": "1", cookie: `tc_admin=${token}`, "x-csrf-token": csrf };

  try {
    const subUrl = "https://sub.example.invalid/clash?token=super-secret-token-1234";
    assert.equal((await app.inject({ method: "POST", url: "/api/v1/admin/proxy", headers: { ...headers, "x-csrf-token": "bad" }, payload: { subscriptionUrl: subUrl } })).statusCode, 403);
    const saved = await app.inject({ method: "POST", url: "/api/v1/admin/proxy", headers, payload: { subscriptionUrl: subUrl, enabled: true } });
    assert.equal(saved.statusCode, 200);
    assert.ok(!saved.body.includes("super-secret-token"));
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM proxy_configuration").all()).includes("super-secret-token"));

    const refreshed = await app.inject({ method: "POST", url: "/api/v1/admin/proxy/refresh", headers, payload: {} });
    assert.equal(refreshed.statusCode, 200);
    assert.equal(refreshed.json().proxy.activeNodeCount, 2);
    assert.equal(refreshed.json().proxy.maxUsersPerNode, 8);
    assert.equal(refreshed.json().proxy.probeMode, "gemini_e2e");

    const meter = (i: number) => ({
      quotaReport: { meterId: `11111111-1111-4111-8111-${String(i).padStart(12, "0")}`, days: [] },
      billingReport: { protocol: 1, meterId: `22222222-2222-4222-8222-${String(i).padStart(12, "0")}`, slices: [] },
    });

    // Alibaba account NEVER receives a proxy node or occupies a proxy slot on login or heartbeat.
    const aliLogin = await app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "alibaba0", password, version: "1.3.8", ...meter(99) } });
    assert.equal(aliLogin.statusCode, 200);
    assert.equal(aliLogin.json().proxyNode, undefined);
    const aliHb = await app.inject({ method: "POST", url: "/api/v1/heartbeat", headers: { authorization: `Bearer ${aliLogin.json().token}` }, payload: { ...meter(99) } });
    assert.equal(aliHb.statusCode, 200);
    assert.equal(aliHb.json().proxyNode, undefined);
    assert.equal(proxyPool.status(time).occupiedTotal, 0);

    // Legacy 1.3.3 client does NOT receive proxyNode even on Google route.
    const oldLogin = await app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student0", password, version: "1.3.3", ...meter(0) } });
    assert.equal(oldLogin.statusCode, 200);
    assert.equal(oldLogin.json().proxyNode, undefined);
    await app.inject({ method: "POST", url: "/api/v1/logout", headers: { authorization: `Bearer ${oldLogin.json().token}` }, payload: meter(0) });

    // 2 active nodes x max 8 Google users/node = max 16 assigned sessions; 17th gets undefined (no overload).
    const assigned = new Map<string, number>();
    const sessions: { token: string; nodeName: string; version: number; i: number }[] = [];
    for (let i = 0; i < 16; i++) {
      const login = await app.inject({ method: "POST", url: "/api/v1/login", payload: { username: `student${i}`, password, version: "1.3.8", ...meter(i) } });
      assert.equal(login.statusCode, 200);
      const pn = login.json().proxyNode;
      assert.ok(pn, `student${i} should receive a proxy node`);
      assigned.set(pn.name, (assigned.get(pn.name) ?? 0) + 1);
      sessions.push({ token: login.json().token, nodeName: pn.name, version: pn.version, i });
    }
    assert.equal(assigned.get("日本 东京 01"), 8);
    assert.equal(assigned.get("美国 洛杉矶 01"), 8);

    const seventeenth = await app.inject({ method: "POST", url: "/api/v1/login", payload: { username: "student16", password, version: "1.3.8", ...meter(16) } });
    assert.equal(seventeenth.statusCode, 200);
    assert.equal(seventeenth.json().proxyNode, undefined);

    // Admin accounts list exposes leased keyName and proxyNodeName for Google accounts, and null proxyNodeName for Alibaba.
    const adminList = await app.inject({ url: "/api/v1/admin/accounts", headers });
    assert.equal(adminList.statusCode, 200);
    const accountsList = adminList.json().accounts as { username: string; keyName: string | null; proxyNodeName: string | null }[];
    const listed0 = accountsList.find(a => a.username === "student0")!;
    assert.ok(listed0.keyName?.startsWith("GoogleKey"));
    assert.equal(listed0.proxyNodeName, sessions[0].nodeName);
    const listedAli = accountsList.find(a => a.username === "alibaba0")!;
    assert.equal(listedAli.proxyNodeName, null);

    // Refresh while all nodes remain healthy -> sticky client does NOT switch nodes!
    await proxyPool.refresh(time + 1000);
    const s0 = sessions[0];
    const hbHealthy = await app.inject({ method: "POST", url: "/api/v1/heartbeat", headers: { authorization: `Bearer ${s0.token}` }, payload: { proxyVersion: s0.version, ...meter(s0.i) } });
    assert.equal(hbHealthy.statusCode, 200);
    assert.equal(hbHealthy.json().proxyNode, undefined);

    // Free 1 slot on the other node, then kill s0's node -> next heartbeat switches s0 to the healthy node!
    const otherSession = sessions.find(s => s.nodeName !== s0.nodeName)!;
    await app.inject({ method: "POST", url: "/api/v1/logout", headers: { authorization: `Bearer ${otherSession.token}` }, payload: meter(otherSession.i) });
    dropNodeName = s0.nodeName;
    await proxyPool.refresh(time + 2000);
    const hbFailover = await app.inject({ method: "POST", url: "/api/v1/heartbeat", headers: { authorization: `Bearer ${s0.token}` }, payload: { proxyVersion: s0.version, ...meter(s0.i) } });
    assert.equal(hbFailover.statusCode, 200);
    assert.ok(hbFailover.json().proxyNode);
    assert.notEqual(hbFailover.json().proxyNode.name, s0.nodeName);
  } finally {
    await app.close(); db.close(); master.fill(0);
  }
});

test("assignForSession attaches up to 4 region-diverse fallback nodes without duplicating primary", async () => {
  const db = openStore(":memory:"), master = randomBytes(32);
  const now = Date.now();
  const multiYaml = `
proxies:
  - {name: "Pro-日本-01", type: vmess, server: jp1.invalid, port: 443, uuid: "11111111-1111-1111-1111-111111111111", alterId: 0, cipher: auto}
  - {name: "Pro-日本-02", type: vmess, server: jp2.invalid, port: 443, uuid: "11111111-1111-1111-1111-111111111111", alterId: 0, cipher: auto}
  - {name: "Pro-日本-03", type: vmess, server: jp3.invalid, port: 443, uuid: "11111111-1111-1111-1111-111111111111", alterId: 0, cipher: auto}
  - {name: "Pro-美国-01", type: vless, server: us1.invalid, port: 443, uuid: "11111111-1111-1111-1111-111111111111"}
  - {name: "Pro-美国-02", type: vless, server: us2.invalid, port: 443, uuid: "11111111-1111-1111-1111-111111111111"}
  - {name: "Pro-美国-03", type: vless, server: us3.invalid, port: 443, uuid: "11111111-1111-1111-1111-111111111111"}
`;
  const pool = new ProxyPool(db, master, {
    fetcher: async () => multiYaml,
    benchmarker: async (nodes) => ({
      ranked: nodes.map((node, i) => ({ node, delayMs: 200 + i * 20 })),
      probeMode: "gemini_e2e",
      tested: nodes.length,
    }),
  });
  try {
    pool.save({ subscriptionUrl: "https://sub.invalid/clash", enabled: true }, now);
    await pool.refresh(now);
    const passwordHash = await hashPassword(secret());
    db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at,provider_route) VALUES('u0','user0',?,'student',?,?,'google')").run(passwordHash, now + 86400_000, now);
    const tokenHash = digest(secret());
    db.prepare("INSERT INTO sessions(token_hash,user_id,last_seen,created_at,ip,version) VALUES(?,'u0',?,?,'127.0.0.1','1.3.8')").run(tokenHash, now, now);
    const issued = pool.assignForSession(tokenHash, now)!;
    assert.ok(issued);
    assert.ok(Array.isArray(issued.fallbackNodes));
    assert.equal(issued.fallbackNodes!.length, 4);
    const names = [issued.name, ...issued.fallbackNodes!.map(n => n.name)];
    assert.equal(new Set(names).size, 5, "primary and fallbacks must be distinct");
    assert.ok(names.some(n => n.includes("日本")), "bundle should include Japan nodes");
    assert.ok(names.some(n => n.includes("美国")), "bundle should include US nodes");
  } finally {
    db.close(); master.fill(0);
  }
});
