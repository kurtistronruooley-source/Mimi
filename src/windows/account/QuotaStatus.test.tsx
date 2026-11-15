// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthorizationContext, signedOut } from "../../lib/authorization";
import { QuotaStatus } from "./QuotaStatus";
import { formatQuotaDuration } from "../../lib/quotaDuration";
it("billing shows current time and sync only, hides quota exhaustion and all prices, never adds overlay compact text", async () => {
  const state = { ...signedOut, authenticated: true, connection: "offline" as const, billing: { mode: "billing" as const, period: { id: "cycle", name: "十一月", startedAt: 1794000000000, usedMs: 4500_000 }, pending: true, storageError: false }, quota: { day: 20000, limitMs: 0, usedMs: 0, remainingMs: 0, notice: "daily only", notification: "账号通知", storageError: false } };
  await act(async () => root.render(<AuthorizationContext value={state}><QuotaStatus /></AuthorizationContext>));
  expect(host.textContent).toContain("本期累计使用时长"); expect(host.textContent).toContain("1小时15分00秒"); expect(host.textContent).toContain("离线计时中");
  expect(host.textContent).not.toMatch(/今日剩余|今日时长已用完|单价|费用|¥|daily only/);
  await act(async () => root.render(<AuthorizationContext value={state}><QuotaStatus compact /></AuthorizationContext>)); expect(host.textContent).toBe("");
  await act(async () => root.render(<AuthorizationContext value={{ ...state, billing: { ...state.billing, storageError: true } }}><QuotaStatus /></AuthorizationContext>));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("已停止翻译");
});
let host: HTMLDivElement, root: ReturnType<typeof createRoot>;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
it("shows native remaining quota, administrator copy, notification and exhaustion without hiding the account", async () => {
  const state = { ...signedOut, authenticated: true, quota: { day: 20000, limitMs: 3600000, usedMs: 900000, remainingMs: 2700000, notice: "由于模型费用昂贵，默认每日翻译时长为60分钟。", notification: "课程通知", storageError: false } };
  await act(async () => root.render(<AuthorizationContext value={state}><QuotaStatus /></AuthorizationContext>));
  expect(host.textContent).toContain("45分00秒"); expect(host.textContent).toContain(state.quota.notice); expect(host.textContent).toContain("课程通知");
  await act(async () => root.render(<AuthorizationContext value={{ ...state, quota: { ...state.quota, limitMs: 5400000, remainingMs: 0, notice: "管理员新说明" } }}><QuotaStatus /></AuthorizationContext>));
  expect(host.textContent).toContain("每日 90 分钟"); expect(host.textContent).toContain("管理员新说明"); expect(host.textContent).toContain("今日时长已用完");
});
it("does not invent a quota without native metadata and formats seconds conservatively", async () => {
  await act(async () => root.render(<QuotaStatus compact />)); expect(host.textContent).toBe("");
  expect(formatQuotaDuration(1)).toBe("0分01秒"); expect(formatQuotaDuration(3600000)).toBe("60分00秒");
});
