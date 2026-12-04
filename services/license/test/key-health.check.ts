import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import WebSocket, { WebSocketServer } from "ws";
import { classifyAlibabaError, KEY_HEALTH_MODEL, probeAlibabaKey } from "../server/key-health.js";

const credential = { apiKey: "synthetic-test-only", workspaceId: "ws-unit", keyId: "unit", version: 1 };

test("only explicit quota exhaustion is fatal; concurrency and ambiguous quota failures warn", () => {
  assert.deepEqual(classifyAlibabaError(429, "AllocationQuota.Exhausted"), { status: "exhausted", code: "quota_exhausted" });
  assert.deepEqual(classifyAlibabaError(0, "AllocationQuota.FreeTierOnly"), { status: "exhausted", code: "quota_exhausted" });
  assert.deepEqual(classifyAlibabaError(429, "ConcurrentLimitExceeded"), { status: "transient", code: "rate_limited" });
  assert.deepEqual(classifyAlibabaError(400, "quota_configuration_error"), { status: "transient", code: "upstream_error" });
});

async function probeLocal(onConnection: (socket: WebSocket) => void, timeout = 500) {
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  server.on("connection", onConnection);
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  try {
    return await probeAlibabaKey(credential, timeout, (url, options) => {
      assert.equal(url, `wss://ws-unit.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=${KEY_HEALTH_MODEL}`);
      assert.equal(options.headers?.Authorization, `Bearer ${credential.apiKey}`);
      assert.equal(options.followRedirects, false);
      assert.equal(options.maxPayload, 64 * 1024);
      return new WebSocket(`ws://127.0.0.1:${address.port}`, options);
    });
  } finally {
    for (const socket of server.clients) socket.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test("health probe matches desktop model, configures text output, uploads no audio", async () => {
  const messages: unknown[] = [];
  const outcome = await probeLocal(socket => {
    socket.send(JSON.stringify({ type: "session.created" }));
    socket.on("message", data => {
      const event = JSON.parse(data.toString());
      messages.push(event);
      assert.deepEqual(event, {
        event_id: "key_health_check", type: "session.update",
        session: { output_modalities: ["text"], translation: { language: "zh" } },
      });
      socket.send(JSON.stringify({ type: "session.updated" }));
    });
  });
  assert.deepEqual(outcome, { status: "healthy" });
  assert.equal(messages.length, 1);
});

test("WebSocket realtime quota/auth errors are classified without returning raw content", async () => {
  for (const [code, expected] of [
    ["AllocationQuota.Exhausted", { status: "exhausted", code: "quota_exhausted" }],
    ["InvalidApiKey", { status: "invalid", code: "invalid_api_key" }],
    ["Throttling", { status: "transient", code: "rate_limited" }],
  ] as const) {
    const result = await probeLocal(socket => socket.send(JSON.stringify({
      type: "error", error: { code, message: "synthetic private provider detail" },
    })));
    assert.deepEqual(result, expected);
    assert.ok(!JSON.stringify(result).includes("private"));
  }
});

test("handshake alone, malformed data and early close cannot report healthy", async () => {
  assert.deepEqual(await probeLocal(socket => socket.send('{broken')), { status: "transient", code: "upstream_error" });
  assert.deepEqual(await probeLocal(socket => socket.close()), { status: "transient", code: "upstream_error" });
  assert.deepEqual(await probeLocal(socket => socket.send('{"type":"session.created"}'), 80), { status: "transient", code: "timeout" });
});

test("bare FreeTierOnly rejection after session creation is preserved before abnormal close", async () => {
  const result = await probeLocal(socket => {
    socket.send(JSON.stringify({ type: "session.created" }));
    socket.on("message", () => {
      socket.send(JSON.stringify({
        code: "AllocationQuota.FreeTierOnly",
        message: "The free quota has been exhausted.", request_id: "synthetic-only",
      }), () => socket.terminate());
    });
  });
  assert.deepEqual(result, { status: "exhausted", code: "quota_exhausted" });
});

test("invalid workspace cannot redirect credentials to an arbitrary host", async () => {
  let connected = false;
  const result = await probeAlibabaKey({ ...credential, workspaceId: "evil.invalid/path" }, 100, () => {
    connected = true;
    throw new Error("must not connect");
  });
  assert.equal(connected, false);
  assert.deepEqual(result, { status: "invalid", code: "workspace_not_found" });
});
