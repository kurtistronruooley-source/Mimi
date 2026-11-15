// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AuthorizationBoundary } from "./AuthorizationBoundary";
import { signedOut, type AuthorizationState, type UpdateDownloadProgress } from "../../lib/authorization";
const native = vi.hoisted(() => ({ invoke: vi.fn(), listener: null as ((state: AuthorizationState) => void) | null }));
vi.mock("../../lib/ipc", () => ({ isTauri: true }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: native.invoke, Channel: class { onmessage = () => {}; } }));
vi.mock("@tauri-apps/api/event", () => ({ listen: (_event: string, callback: (event: { payload: AuthorizationState }) => void) => { native.listener = state => callback({ payload: state }); return Promise.resolve(vi.fn()); } }));
let root: Root, host: HTMLDivElement;
const authenticated: AuthorizationState = { ...signedOut, authenticated: true, username: "student01", expiresAt: 2000000000000 };
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); native.invoke.mockReset().mockImplementation(command => Promise.resolve(command === "authorization_saved_password_status" ? { supported: true, username: null } : signedOut)); native.listener = null; localStorage.clear(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(() => root.unmount()); host.remove(); vi.unstubAllGlobals(); });
async function render(settings = true) { await act(() => root.render(<AuthorizationBoundary settings={settings}><div data-testid="protected">原有功能</div></AuthorizationBoundary>)); }
async function type(name: string, value: string) { const element = host.querySelector<HTMLInputElement>(`input[name="${name}"]`)!; await act(() => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(element, value); element.dispatchEvent(new Event("input", { bubbles: true })); }); }
async function submit() { await act(async () => { host.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); }); }
it("requires login at startup and does not start capture", async () => {
  await render(); expect(host.textContent).toContain("登录 Teacher Cui"); expect(host.querySelector("[data-testid=protected]")).toBeNull();
  expect(host.querySelector<HTMLInputElement>("input[name=password]")!.type).toBe("password");
  expect(native.invoke.mock.calls.every(call => ["authorization_status", "authorization_saved_password_status"].includes(call[0]))).toBe(true);
});
it("accepts eight-character passwords and saving is explicit opt-in without browser persistence", async () => {
  await render();
  expect(host.querySelector<HTMLInputElement>("input[name=password]")!.minLength).toBe(8);
  const boxes = host.querySelectorAll<HTMLInputElement>("input[type=checkbox]");
  expect(boxes[1].checked).toBe(false);
  await type("username", "student01"); await type("password", "Test!123");
  await act(() => boxes[1].click());
  native.invoke.mockResolvedValueOnce(authenticated); await submit();
  expect(native.invoke).toHaveBeenCalledWith("authorization_login", { username: "student01", password: "Test!123", savePassword: true, useSavedPassword: false });
  expect(JSON.stringify(localStorage)).not.toContain("Test!123");
});
it("saved credentials expose only the username and still require a login click", async () => {
  native.invoke.mockImplementation(command => Promise.resolve(command === "authorization_saved_password_status" ? { supported: true, username: "student01" } : signedOut));
  await render();
  expect(native.invoke.mock.calls.some(call => call[0] === "authorization_login")).toBe(false);
  const field = host.querySelector<HTMLInputElement>("input[name=password]")!;
  expect(field.value).toBe(""); expect(field.required).toBe(false); expect(field.placeholder).toContain("已加密保存");
  native.invoke.mockResolvedValueOnce(authenticated); await submit();
  expect(native.invoke).toHaveBeenCalledWith("authorization_login", { username: "student01", password: "", savePassword: true, useSavedPassword: true });
});
it("unchecking saving deletes natively; a deletion failure keeps the option checked and actionable", async () => {
  native.invoke.mockImplementation(command => Promise.resolve(command === "authorization_saved_password_status" ? { supported: true, username: "student01" } : signedOut));
  await render();
  const box = host.querySelectorAll<HTMLInputElement>("input[type=checkbox]")[1];
  native.invoke.mockRejectedValueOnce("saved_password_unavailable"); await act(async () => box.click());
  expect(box.checked).toBe(true); expect(host.querySelector("[role=alert]")).not.toBeNull();
  native.invoke.mockResolvedValueOnce(undefined); await act(async () => box.click());
  expect(box.checked).toBe(false); expect(native.invoke).toHaveBeenCalledWith("authorization_forget_password");
  expect(host.querySelector<HTMLInputElement>("input[name=password]")!.required).toBe(true);
});
it("successful login exposes the original application and remembers only the username", async () => {
  await render(); await type("username", "student01"); await type("password", "Regression-password-123");
  await act(() => host.querySelector<HTMLInputElement>("input[type=checkbox]")!.click());
  native.invoke.mockResolvedValueOnce(authenticated); await submit();
  expect(host.textContent).toContain("原有功能"); expect(localStorage.getItem("teachercui.remembered-account")).toBe("student01");
  expect(JSON.stringify(localStorage)).not.toContain("Regression-password-123");
  expect(native.invoke).toHaveBeenCalledWith("authorization_login", { username: "student01", password: "Regression-password-123", savePassword: false, useSavedPassword: false });
});
it("minimizing, blurring and rerendering do not perform another login", async () => {
  native.invoke.mockResolvedValue(authenticated); await render(); const initialReads = native.invoke.mock.calls.length;
  await act(() => { window.dispatchEvent(new Event("blur")); document.dispatchEvent(new Event("visibilitychange")); }); await render();
  expect(host.textContent).toContain("原有功能"); expect(native.invoke).toHaveBeenCalledTimes(initialReads);
});
it("failed login clears the entered password and uses sanitized feedback", async () => {
  await render(); await type("username", "student01"); await type("password", "Regression-password-123");
  native.invoke.mockRejectedValueOnce("secret provider body"); await submit();
  expect(host.querySelector<HTMLInputElement>("input[name=password]")!.value).toBe(""); expect(host.textContent).toContain("操作未完成"); expect(host.textContent).not.toContain("secret provider body");
});
it("takeover requires a separate confirmation and cancelling never confirms it", async () => {
  await render(); await type("username", "student01"); await type("password", "Regression-password-123");
  native.invoke.mockResolvedValueOnce({ ...signedOut, takeoverRequired: true }); await submit();
  expect(host.textContent).toContain("账号已在另一台电脑登录"); expect(native.invoke.mock.calls.some(call => call[0] === "authorization_takeover")).toBe(false);
  native.invoke.mockResolvedValueOnce(signedOut); await act(async () => { Array.from(host.querySelectorAll("button")).find(b => b.textContent === "取消")!.click(); });
  expect(native.invoke).toHaveBeenCalledWith("authorization_takeover", { confirm: false });
});
it.each(["account_expired", "account_disabled", "session_taken_over", "invalid_session"])("%s removes protected content without automatically restarting", async reason => {
  native.invoke.mockResolvedValue(authenticated); await render(); await act(async () => { native.listener!({ ...signedOut, reason }); await Promise.resolve(); });
  expect(host.querySelector("[data-testid=protected]")).toBeNull(); expect(host.textContent).toContain("登录 Teacher Cui");
  expect(native.invoke.mock.calls.some(call => call[0] === "session_start")).toBe(false);
});
it("authority outage keeps the same application mounted without a five-minute cutoff and recovery clears notice", async () => {
  native.invoke.mockResolvedValue(authenticated); await render();
  const protectedNode = host.querySelector("[data-testid=protected]");
  await act(() => native.listener!({ ...authenticated, connection: "offline" }));
  expect(host.querySelector("[data-testid=protected]")).toBe(protectedNode);
  expect(host.textContent).toContain("不影响本次使用");
  expect(host.textContent).not.toContain("五分钟");
  await act(() => native.listener!(authenticated));
  expect(host.querySelector("[data-testid=protected]")).toBe(protectedNode);
  expect(host.querySelector(".account-connection")).toBeNull();
  expect(native.invoke.mock.calls.some(call => ["session_stop", "session_start", "authorization_login"].includes(call[0]))).toBe(false);
});
it("an authority outage does not cover captions with a connection banner", async () => {
  native.invoke.mockResolvedValue({ ...authenticated, connection: "offline" }); await render(false);
  expect(host.querySelector("[data-testid=protected]")).not.toBeNull();
  expect(host.querySelector(".account-connection")).toBeNull();
});
it("a late startup read cannot overwrite a newer authorization event", async () => {
  let resolve!: (value: AuthorizationState) => void; native.invoke.mockReturnValue(new Promise<AuthorizationState>(done => { resolve = done; }));
  await render(); await act(() => native.listener!(authenticated)); await act(() => resolve(signedOut));
  expect(host.textContent).toContain("原有功能");
});
it("mandatory updates replace login and do not invoke installation automatically", async () => {
  native.invoke.mockResolvedValue({ ...signedOut, update: { version: "1.2.0", sha256: "a".repeat(64), bytes: 4000000, required: true } }); await render();
  expect(host.textContent).toContain("必须更新客户端"); expect(host.querySelector("input[name=password]")).toBeNull();
  expect(native.invoke.mock.calls.some(call => call[0].includes("download") || call[0].includes("install"))).toBe(false);
});
it("a late login reply cannot undo a newer revocation event", async () => {
  await render(); await type("username", "student01"); await type("password", "Regression-password-123");
  let resolve!: (value: AuthorizationState) => void;
  native.invoke.mockReturnValueOnce(new Promise<AuthorizationState>(done => { resolve = done; }));
  await submit(); await act(() => native.listener!({ ...signedOut, reason: "session_taken_over" }));
  await act(async () => { resolve(authenticated); await Promise.resolve(); });
  expect(host.querySelector("[data-testid=protected]")).toBeNull();
});
it("update download and install require separate clicks and checksum errors remain retryable", async () => {
  native.invoke.mockResolvedValue({ ...signedOut, update: { version: "1.2.0", sha256: "a".repeat(64), bytes: 4000000, required: true } }); await render();
  const clickUpdate = async () => { await act(async () => host.querySelector<HTMLButtonElement>(".account-update button")!.click()); };
  native.invoke.mockRejectedValueOnce("update_checksum_failed"); await clickUpdate();
  expect(host.querySelector("[role=alert]")).not.toBeNull();
  expect(native.invoke.mock.calls.some(call => call[0] === "authorization_install_update")).toBe(false);
  native.invoke.mockResolvedValueOnce(undefined); await clickUpdate();
  expect(host.textContent).toContain("退出并安装更新");
  expect(native.invoke.mock.calls.some(call => call[0] === "authorization_install_update")).toBe(false);
  native.invoke.mockResolvedValueOnce(undefined); await clickUpdate();
  expect(native.invoke).toHaveBeenCalledWith("authorization_install_update");
});
it("a package modified after download offers a fresh download, not repeated installation", async () => {
  native.invoke.mockResolvedValue({ ...signedOut, update: { version: "1.2.0", sha256: "a".repeat(64), bytes: 4000000, required: true } }); await render();
  native.invoke.mockResolvedValueOnce(undefined);
  await act(async () => host.querySelector<HTMLButtonElement>(".account-update button")!.click());
  native.invoke.mockRejectedValueOnce("update_checksum_failed");
  await act(async () => host.querySelector<HTMLButtonElement>(".account-update button")!.click());
  expect(host.querySelector(".account-update button")!.textContent).toContain("下载更新");
});

it("shows byte progress and verification, then requires an explicit installation click", async () => {
  native.invoke.mockResolvedValue({ ...signedOut, update: { version: "1.2.4", sha256: "a".repeat(64), bytes: 4194304, required: true } }); await render();
  let channel!: { onmessage: (p: UpdateDownloadProgress) => void }, done!: () => void;
  native.invoke.mockImplementationOnce((_command, args) => { channel = args.onProgress; return new Promise<void>(resolve => { done = resolve; }); });
  await act(async () => host.querySelector<HTMLButtonElement>(".account-update button")!.click());
  await act(async () => channel.onmessage({ downloaded: 2097152, total: 4194304, phase: "downloading" }));
  expect(host.textContent).toContain("50%"); expect(host.textContent).toContain("2.00 MB / 4.00 MB");
  expect(host.querySelector("progress")?.value).toBe(2097152);
  await act(async () => channel.onmessage({ downloaded: 4194304, total: 4194304, phase: "verifying" }));
  expect(host.textContent).toContain("正在校验安装包"); expect(host.textContent).not.toContain("退出并安装更新");
  await act(async () => done());
  expect(host.textContent).toContain("下载完成，校验通过"); expect(host.textContent).toContain("退出并安装更新");
  expect(native.invoke.mock.calls.some(call => call[0] === "authorization_install_update")).toBe(false);
});

it("retries from zero after a failed download and ignores the previous channel", async () => {
  native.invoke.mockResolvedValue({ ...signedOut, update: { version: "1.2.4", sha256: "a".repeat(64), bytes: 4194304, required: true } }); await render();
  let old!: { onmessage: (p: UpdateDownloadProgress) => void }, fail!: (e: string) => void, done!: () => void;
  native.invoke.mockImplementationOnce((_command, args) => { old = args.onProgress; return new Promise<void>((_resolve, reject) => { fail = reject; }); });
  await act(async () => host.querySelector<HTMLButtonElement>(".account-update button")!.click());
  await act(async () => { old.onmessage({ downloaded: 2097152, total: 4194304, phase: "downloading" }); fail("update_download_failed"); });
  expect(host.querySelector("[role=alert]")?.textContent).toContain("更新下载失败");
  native.invoke.mockImplementationOnce(() => new Promise<void>(resolve => { done = resolve; }));
  await act(async () => host.querySelector<HTMLButtonElement>(".account-update button")!.click());
  await act(async () => old.onmessage({ downloaded: 4194304, total: 4194304, phase: "ready" }));
  expect(host.querySelector("progress")?.value).toBe(0);
  await act(async () => done());
});
