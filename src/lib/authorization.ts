import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { createContext, useContext } from "react";
import { isTauri } from "./ipc";

export type AuthorizationState = {
  billing?: { mode: "daily" | "billing"; period: { id: string; name: string; startedAt: number; usedMs: number } | null; pending: boolean; storageError: boolean } | null;
  quota?: { day: number; limitMs: number; usedMs: number; remainingMs: number; notice: string; notification: string; storageError: boolean } | null;
  authenticated: boolean; username: string | null; expiresAt: number | null;
  connection: "online" | "offline"; reason: string | null; takeoverRequired: boolean;
  update?: { version: string; sha256: string; bytes: number; required: boolean } | null;
  passwordStorageError?: boolean;
  realDemo?: boolean;
  proxyStatus?: { state: "inactive" | "starting" | "connected" | "error"; delayMs: number | null; error: string | null } | null;
  messages: Record<string, string>;
  reasonMessage?: string | null;
};
export const signedOut: AuthorizationState = { authenticated: false, username: null, expiresAt: null, connection: "online", reason: null, reasonMessage: null, takeoverRequired: false, messages: {} };
export const AuthorizationContext = createContext<AuthorizationState | null>(null);
export const useAuthorization = () => useContext(AuthorizationContext);
export const authorizationStatus = () => isTauri
  ? invoke<AuthorizationState>("authorization_status")
  : Promise.resolve(new URLSearchParams(location.search).get("authPreview") === "login" ? signedOut : { ...signedOut, authenticated: true, username: "界面预览" });
export const authorizationLogin = (username: string, password: string, savePassword = false, useSavedPassword = false) => invoke<AuthorizationState>("authorization_login", { username, password, savePassword, useSavedPassword });
export type SavedPasswordStatus = { supported: boolean; username: string | null };
export const authorizationSavedPasswordStatus = () => isTauri ? invoke<SavedPasswordStatus>("authorization_saved_password_status") : Promise.resolve({ supported: true, username: null });
export const authorizationForgetPassword = () => invoke<void>("authorization_forget_password");
export const authorizationTakeover = (confirm: boolean) => invoke<AuthorizationState>("authorization_takeover", { confirm });
export const authorizationLogout = () => invoke<void>("authorization_logout");
export const authorizationSwitchProxyNode = () =>
  invoke<{ state: "inactive" | "starting" | "connected" | "error"; delayMs: number | null; error: string | null }>("authorization_switch_proxy_node");
export const authorizationChangePassword = (password: string, newPassword: string) => invoke<void>("authorization_change_password", { password, newPassword });
export type UpdateDownloadProgress = { downloaded: number; total: number; phase: "downloading" | "verifying" | "ready" };
export const authorizationDownloadUpdate = (onProgress: (progress: UpdateDownloadProgress) => void) => {
  const channel = new Channel<UpdateDownloadProgress>();
  channel.onmessage = onProgress;
  return invoke<void>("authorization_download_update", { onProgress: channel });
};
export const authorizationInstallUpdate = () => invoke<void>("authorization_install_update");
export const listenAuthorization = (handler: (state: AuthorizationState) => void) => listen<AuthorizationState>("authorization-state", event => handler(event.payload));
const authorizationCodes = new Set(["daily_quota_exhausted", "account_expired", "account_disabled", "session_taken_over", "invalid_session", "key_capacity_exhausted", "authorization_unavailable", "update_required"]);
const safeRemoteMessage = (value: unknown): value is string => typeof value === "string" && [...value].length > 0 && [...value].length <= 300 && ![...value].some(char => char < " " || char === "\u007f" || char === "<" || char === ">");
const localMessages: Record<string, string> = {
  daily_quota_exhausted: "今日翻译额度已用完。北京时间零点恢复使用；如需继续，请联系管理员调整额度。",
  account_expired: "账号已到期，请联系管理员续期。", account_disabled: "账号已停用，请联系管理员。",
  session_taken_over: "账号已在其他设备登录，本机已退出。", invalid_session: "登录已失效，请重新登录。",
  key_capacity_exhausted: "当前翻译服务名额已满，请稍后重试或联系管理员。",
  authorization_unavailable: "授权服务暂时无法连接，请检查网络后重试。", update_required: "当前版本已停止授权，请更新客户端后继续使用。",
};
export function authorizationErrorMessage(error: unknown, remote: Record<string, string> = {}): string | null {
  if (typeof error !== "string") return null;
  const encoded = /^authorization_message\|([a-z_]+)\|([\s\S]+)$/.exec(error);
  if (encoded && authorizationCodes.has(encoded[1]) && safeRemoteMessage(encoded[2])) return encoded[2];
  if (!authorizationCodes.has(error)) return null;
  return safeRemoteMessage(remote[error]) ? remote[error] : localMessages[error];
}
export function authorizationMessage(error: unknown, remote: Record<string, string> = {}): string {
  const mapped = authorizationErrorMessage(error, remote);
  if (mapped) return mapped;
  const messages: Record<string, string> = {
    account_expired: "账号已到期，请联系管理员续期。", account_disabled: "账号已停用，请联系管理员。",
    session_taken_over: "账号已在另一台电脑登录，本机已退出。", invalid_session: "登录已失效或被管理员结束，请重新登录。",
    password_changed: "密码已更新，请使用新密码登录。", invalid_credentials: "账号或密码不正确。",
    rate_limited: "尝试次数较多，请一分钟后重试。", takeover_expired: "接管确认已过期，请重新输入密码登录。",
    password_policy: "密码长度须为 8～128 个字符。", authorization_unavailable: "暂时无法连接授权服务器，请检查网络后重试。",
    saved_password_unavailable: "无法读取或保存密码，请重新输入；也可取消保存后重试。",
    authorization_required: "请先登录账号。",
    daily_quota_exhausted: localMessages.daily_quota_exhausted,
    quota_storage_unavailable: "本机用时记录无法保存，翻译已暂停；请检查磁盘权限和可用空间后重试。",
    billing_storage_unavailable: "计费用时记录无法保存或待同步记录已满，翻译已暂停；请检查磁盘并联网同步后重试。",
    key_capacity_exhausted: "当前服务名额已满，请稍后重试或联系管理员。",
    provider_credential_unavailable: "未能领取或加密保存翻译凭据，请重试或联系管理员。",
    already_logged_in: "本次程序已经登录。", logged_out: "",
    update_required: "当前版本已停止授权，请更新客户端后登录。", update_unavailable: "更新信息已变化，请稍后重试。",
    update_busy: "正在下载更新，请稍候。", update_download_failed: "更新下载失败，请检查网络后重试。",
    update_checksum_failed: "安装包校验失败，未启动安装，请重新下载。", update_write_failed: "无法保存更新，请检查磁盘和权限。",
    update_install_failed: "安装程序未启动，请重试或联系管理员。", update_not_downloaded: "请先下载更新。",
  };
  return typeof error === "string" && error in messages ? messages[error] : "操作未完成，请重试。";
}
