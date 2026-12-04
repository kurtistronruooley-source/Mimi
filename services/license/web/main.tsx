import { StrictMode, useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";
import { KeyPoolPanel } from "./KeyPool";
import { SpeechConfigurationPanel } from "./SpeechConfiguration";
import { ProxyConfigurationPanel } from "./ProxyConfiguration";
import { ActivityLogPanel } from "./ActivityLog";
import { CockpitPanel } from "./Cockpit";
import { BillingPanel } from "./BillingPanel";
import { AuthorizationMessagesPanel } from "./AuthorizationMessages";
import { accountPage, ACCOUNTS_PER_PAGE, pageItems } from "./accountPagination";
import { DEFAULT_ACCOUNT_DAILY_MINUTES, defaultAccountExpiry } from "../server/account-defaults";

type Account = { id: string; billingMode?: "daily" | "billing"; billingCap?: { limitMinutes: number; usedMs: number; remainingMs: number | null; capStopped: boolean } | null; providerRoute?: "alibaba" | "google"; forceLatestVersion?: number; keyName?: string | null; proxyNodeName?: string | null; username: string; ownerName: string; expiresAt: number; disabled: number; lastSeen: number | null; ip: string | null; lastLoginIp: string | null; lastActivity: number | null; version: string | null; audioSources: string | null; translating: number; translatingSeconds: number; connectedSeconds: number; quota?: { limitMs: number; usedMs: number; remainingMs: number; notice: string; notification: string } };
type AuditEvent = { id: string; action: string; at: number; ip: string };
type Release = { version: string; sha256: string; bytes: number; createdAt: number };
type Policy = { latest: string; minimum: string } | null;
type Mutation = { kind: "create" | "ownerName" | "providerRoute" | "forceUpdate" | "expiry" | "quota" | "resetPassword" | "disable" | "enable" | "revoke" | "delete"; account?: Account };
const date = (value: number | null | undefined) => value ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false }).format(value) : "—";
const inputDate = (value: number) => new Date(value + 8 * 3600_000).toISOString().slice(0, 16);
const online = (account: Account, time: number) => !account.disabled && account.expiresAt > time && !!account.lastSeen && time - account.lastSeen < 75_000;
const labels: Record<string, string> = { login: "登录", takeover: "新设备接管", logout: "退出登录", password_changed: "修改密码", created: "创建账号", admin_expiry: "修改到期时间", admin_disable: "停用", admin_enable: "启用", admin_resetPassword: "重置密码", admin_revoke: "强制下线", admin_authorization_messages: "修改授权提示", key_idle_released: "离线超过30分钟释放名额" };
const errors: Record<string, string> = { invalid_credentials: "账号或密码不正确。", invalid_account: "请检查账号、密码长度和到期时间。", invalid_expiry: "请输入有效的北京时间。", username_exists: "账号名称已存在。", password_policy: "密码长度须为8～128个字符。", admin_login_required: "管理员登录已过期，请重新登录。", invalid_setup: "初始化信息不正确或设置码已过期。", setup_complete: "管理员已经初始化。", rate_limited: "请求过于频繁，请一分钟后重试。", invalid_installer: "请上传64MB以内的Windows EXE安装包。", version_exists: "此版本已上传，请直接再次提交以覆盖。", invalid_release_policy: "请先上传最新版本，最低版本不能高于最新版本。", release_save_failed: "安装包未保存，请检查版本、磁盘权限或旧包备份状态。", csrf_failed: "页面凭据已更新，请刷新页面后重试。" };
errors.reset_requires_generated_password = "页面已更新，请刷新后再重置为随机密码。";
errors.invalid_owner_name = "所属姓名最多80个字符，不能包含换行或控制字符。";
errors.invalid_log_filter = "请检查日志筛选条件和时间范围。";
errors.account_not_found = "该账号已不存在，请刷新。";
errors.invalid_authorization_message = "授权提示不能为空且最多300个字符，不能包含HTML或控制字符。";
Object.assign(errors, { invalid_billing_configuration: "请检查模式、单价及周期名称，并再次确认。", billing_revision_conflict: "计费信息已变化，请取消后刷新，再重新确认。", billing_operation_conflict: "操作身份冲突，请取消后重试。", billing_legacy_session: "旧客户端仍有登录，请先停止、退出并升级新版后重新登录。", billing_release_required: "请先上传1.2.4安装包，验证后才能启用周期计费。" });
Object.assign(errors, { key_store_unavailable: "凭据库不可用，请检查加密主密钥和备份。", key_capacity_exhausted: "当前服务名额已满。", invalid_key_configuration: "请检查名称、Key、北京业务空间和名额上限（阿里云 1～5，Google 1～3）。", key_capacity_below_occupancy: "名额上限不能小于当前占用人数。", duplicate_key: "该Key已添加，请勿重复配置。", key_occupied: "此Key仍有占用，不能删除。", key_not_found: "Key配置已不存在，请刷新。", key_lease_not_found: "占用已释放，请刷新。" });
labels.admin_ownerName = "修改所属姓名";
labels.admin_providerRoute = "修改模型线路";
labels.admin_forceUpdate_on = "开启强制更新到最新版";
labels.admin_forceUpdate_off = "取消强制更新";
labels.billing_cap_reached = "总计费周期用满自动停用";
labels.admin_quota = "修改每日额度与通知";
errors.invalid_quota = "每日额度须为0～1440的整数分钟，说明和通知各不超过300字。";
const accountStatus = (account: Account, time: number) => account.disabled ? "已停用" : account.expiresAt <= time ? "已到期" : online(account, time) ? "在线" : "离线";
function captureAudioSource(account: Account, time: number): { label: string; active: boolean } {
  if (!online(account, time) || !account.translating) return { label: "未启用翻译", active: false };
  switch (account.audioSources) {
    case "system": return { label: "系统声音", active: true };
    case "microphone": return { label: "麦克风", active: true };
    case "both": return { label: "系统声音 + 麦克风", active: true };
    default: return { label: "未启用翻译", active: false };
  }
}
function dailyRemainingQuota(account: Account): { main: string; limit: string; tone: "normal" | "low" | "empty" | "billing"; title: string } {
  if (account.billingMode === "billing") {
    const cap = account.billingCap;
    if (cap && cap.limitMinutes > 0) {
      const limitHours = cap.limitMinutes / 60;
      const limitText = Number.isInteger(limitHours) ? `${limitHours}小时` : `${Number(limitHours.toFixed(2))}小时`;
      const remMin = Math.max(0, Math.ceil((cap.remainingMs ?? 0) / 60000));
      const remH = Math.floor(remMin / 60);
      const remM = remMin % 60;
      const usedMin = Math.floor(cap.usedMs / 60000);
      const main = remMin === 0 ? "周期已用完" : remH > 0 ? (remM > 0 ? `余 ${remH}时${remM}分` : `余 ${remH}小时`) : `余 ${remM}分`;
      const tone = remMin === 0 ? "empty" : remMin < Math.min(120, Math.ceil(cap.limitMinutes * 0.1)) ? "low" : "normal";
      return { main, limit: `/ ${limitText}`, tone, title: `总计费周期已用 ${Math.floor(usedMin / 60)}小时${usedMin % 60}分 / 上限 ${limitText}（到点自动停用）` };
    }
    return { main: "按周期计费", limit: "", tone: "billing", title: "当前账号采用不限时长周期计费模式，不走每日时长额度" };
  }
  const limitMs = account.quota?.limitMs ?? 3600000;
  const usedMs = account.quota?.usedMs ?? 0;
  const remainingMs = account.quota?.remainingMs ?? limitMs;
  const limitMin = Math.round(limitMs / 60000);
  const usedMin = Math.floor(usedMs / 60000);
  const remSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const remMin = Math.floor(remSec / 60);
  const sec = remSec % 60;
  const main = remSec === 0 ? "0 分钟" : sec > 0 ? `${remMin}分${sec}秒` : `${remMin} 分钟`;
  const tone = remSec === 0 ? "empty" : limitMin > 0 && remMin < 10 ? "low" : "normal";
  return { main, limit: `/ ${limitMin}分`, tone, title: `今日已用 ${usedMin} 分钟，每日总额度 ${limitMin} 分钟` };
}
class ApiError extends Error { constructor(public code: string) { super(errors[code] ?? "请求未完成，请检查网络后重试。"); } }
let csrf = ""; // Memory only. Session identifier is a Secure HttpOnly cookie.
async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const timeoutMs = path === "proxy/refresh" || path === "keys/check" ? 60_000 : 15_000;
  const response = await fetch(`/api/v1/admin/${path}`, { method, signal: AbortSignal.timeout(timeoutMs), credentials: "same-origin", cache: "no-store", headers: { "Content-Type": "application/json", "X-Teacher-Cui-Admin": "1", "X-CSRF-Token": csrf }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(typeof data.code === "string" ? data.code : "request_failed");
  return data as T;
}

export function Modal({ title, children, close, className, feedback }: { title: string; children: ReactNode; close: () => void; className?: string; feedback?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current!, previousFocus = document.activeElement;
    const previousOverflow = document.documentElement.style.overflow;
    document.documentElement.style.overflow = "hidden"; dialog.showModal();
    return () => { dialog.close(); document.documentElement.style.overflow = previousOverflow; if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus({ preventScroll: true }); };
  }, []);
  return <dialog ref={ref} className={className} aria-labelledby={titleId} onCancel={event => { event.preventDefault(); event.stopPropagation(); close(); }}><div className="dialog-heading"><h2 id={titleId}>{title}</h2><button type="button" onClick={close} aria-label="关闭">×</button></div>{children}{feedback}</dialog>;
}
export function AdminLogin({ done }: { done: (username: string) => void }) {
  const [setup, setSetup] = useState(location.hash === "#setup"), [username, setUsername] = useState("");
  const [password, setPassword] = useState(""), [code, setCode] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  useEffect(() => { const clear = () => { setPassword(""); setCode(""); }; window.addEventListener("blur", clear); return () => window.removeEventListener("blur", clear); }, []);
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setError(""); setNotice("");
    const value = password, setupCode = code; setPassword(""); setCode("");
    try {
      if (setup) { await api("setup", "POST", { username, password: value, code: setupCode }); setSetup(false); setNotice("管理员已创建，请登录。"); history.replaceState(null, "", "/admin/"); }
      else { const data = await api<{ username: string; csrf: string }>("login", "POST", { username, password: value }); csrf = data.csrf; done(data.username); }
    } catch (error) { setError(error instanceof Error ? error.message : "登录失败。"); } finally { setBusy(false); }
  }
  return <main className="login"><section><div className="mark">TC</div><h1>{setup ? "设置管理员" : "登录管理后台"}</h1><p className="muted">Teacher Cui · 学员账号授权</p><form onSubmit={event => void submit(event)}><label>管理员账号<input autoFocus required autoComplete="username" pattern="[a-zA-Z0-9][a-zA-Z0-9_.-]{2,47}" value={username} onChange={e => setUsername(e.target.value)} disabled={busy}/></label>{setup && <label>一次性设置码<input type="password" required autoComplete="off" value={code} onChange={e => setCode(e.target.value)} disabled={busy}/></label>}<label>{setup ? "密码（9～128个字符）" : "密码"}<input type="password" required autoComplete={setup ? "new-password" : "off"} minLength={9} maxLength={128} value={password} onChange={e => setPassword(e.target.value)} disabled={busy}/></label>{error && <p className="error" role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}<button className="primary full" disabled={busy}>{busy ? "处理中…" : setup ? "创建管理员" : "登录"}</button></form><button className="text-button" onClick={() => { setSetup(!setup); setError(""); setPassword(""); setCode(""); }}>{setup ? "返回登录" : "首次设置管理员"}</button></section></main>;
}

export function AccountEditor({ mutation, close, saved, feedback }: { mutation: Mutation; close: () => void; saved: (silent?: boolean, deleted?: boolean) => void; feedback?: ReactNode }) {
  const [username, setUsername] = useState(""), [password, setPassword] = useState("");
  const [ownerName, setOwnerName] = useState(mutation.account?.ownerName ?? "");
  const [providerRoute, setProviderRoute] = useState<"alibaba" | "google">(mutation.account?.providerRoute ?? "alibaba");
  const [dailyLimitMinutes, setDailyLimitMinutes] = useState(mutation.account?.quota ? mutation.account.quota.limitMs / 60000 : DEFAULT_ACCOUNT_DAILY_MINUTES);
  const [quotaNotice, setQuotaNotice] = useState(mutation.account?.quota?.notice ?? "由于模型费用昂贵，默认每日翻译时长为60分钟。");
  const [accountNotice, setAccountNotice] = useState(mutation.account?.quota?.notification ?? "");
  const [passwordMode, setPasswordMode] = useState("generated");
  const [handoff, setHandoff] = useState<{ username: string; password: string } | null>(null);
  const [visible, setVisible] = useState(true), [acknowledged, setAcknowledged] = useState(false), [copied, setCopied] = useState(false);
  const [deleteConfirmed, setDeleteConfirmed] = useState(false);
  const [expiry, setExpiry] = useState(() => inputDate(mutation.account?.expiresAt ?? defaultAccountExpiry(Date.now())));
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { const clear = () => { setPassword(""); setVisible(false); setCopied(false); }; window.addEventListener("blur", clear); return () => window.removeEventListener("blur", clear); }, []);
  const forceNext = !(mutation.account?.forceLatestVersion === 1);
  const title = mutation.kind === "create" ? "创建学员账号" : mutation.kind === "quota" ? "每日额度与通知" : mutation.kind === "ownerName" ? "修改所属姓名" : mutation.kind === "providerRoute" ? "修改模型线路" : mutation.kind === "forceUpdate" ? (forceNext ? "强制更新到最新版" : "取消强制更新") : mutation.kind === "expiry" ? "修改到期时间" : mutation.kind === "resetPassword" ? "重置密码" : mutation.kind === "disable" ? "停用账号" : mutation.kind === "enable" ? "启用账号" : mutation.kind === "delete" ? "删除学员账号" : "强制下线";
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (mutation.kind === "delete" && !deleteConfirmed) { setError("请先勾选确认删除后再提交。"); return; }
    setBusy(true); setError("");
    const value = password; setPassword("");
    try {
      const expiresAt = Date.parse(`${expiry}:00+08:00`);
      if (mutation.kind === "create" || mutation.kind === "resetPassword") {
        const result = mutation.kind === "create"
          ? await api<{ password?: string }>("accounts", "POST", { username, ownerName, providerRoute, expiresAt, dailyLimitMinutes, quotaNotice, accountNotice, ...(passwordMode === "generated" ? { generatePassword: true } : { password: value }) })
          : await api<{ password: string }>(`accounts/${mutation.account!.id}`, "POST", { action: "resetPassword" });
        setHandoff({ username: mutation.account?.username ?? username, password: result.password ?? value });
        setVisible(document.hasFocus()); saved(true);
      } else {
        await api(`accounts/${mutation.account!.id}`, "POST", { action: mutation.kind, ...(mutation.kind === "expiry" ? { expiresAt } : {}), ...(mutation.kind === "ownerName" ? { ownerName } : {}), ...(mutation.kind === "providerRoute" ? { providerRoute } : {}), ...(mutation.kind === "forceUpdate" ? { forceLatestVersion: forceNext } : {}), ...(mutation.kind === "quota" ? { dailyLimitMinutes, quotaNotice, accountNotice } : {}) });
        saved(false, mutation.kind === "delete"); close();
      }
    } catch (error) { setError(error instanceof Error ? error.message : "保存失败。"); } finally { setBusy(false); }
  }
  function dismiss() {
    if (busy) return;
    if (handoff && !acknowledged) { setError("请先复制或记录密码，并确认会发送给客户。"); return; }
    setHandoff(null); close();
  }
  async function copy() {
    if (!handoff) return;
    try { await navigator.clipboard.writeText(`账号：${handoff.username}\n密码：${handoff.password}`); setCopied(true); setError(""); }
    catch { setCopied(false); setError("复制失败，请显示密码后手动选择复制。"); }
  }
  if (handoff) return <Modal title={mutation.kind === "create" ? "账号已创建" : "密码已重置"} close={dismiss} feedback={feedback}>
    <p>请复制账号和密码并发送给客户。关闭后无法再次查看密码，只能重新重置。</p>
    <label>客户账号<input readOnly value={handoff.username}/></label>
    <label>密码<input aria-label="客户密码" type={visible ? "text" : "password"} readOnly autoComplete="off" value={visible ? handoff.password : "••••••••"}/></label>
    <div className="actions"><button onClick={() => setVisible(!visible)}>{visible ? "隐藏密码" : "显示密码"}</button><button onClick={() => void copy()}>{copied ? "已复制账号和密码" : "复制账号和密码"}</button></div>
    <label className="handoff-confirm"><input type="checkbox" checked={acknowledged} onChange={e => setAcknowledged(e.target.checked)}/>我已记录密码，会发送给客户</label>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="actions"><button className="primary" disabled={!acknowledged} onClick={dismiss}>完成</button></div>
  </Modal>;
  return <Modal title={title} close={dismiss} feedback={feedback}><form onSubmit={event => void submit(event)}>
    {mutation.account && <p>账号：{mutation.account.username}</p>}
    {(mutation.kind === "create" || mutation.kind === "ownerName") && <label>所属姓名<input autoFocus={mutation.kind === "ownerName"} value={ownerName} onChange={e => setOwnerName(e.target.value)} maxLength={80} placeholder="填写账号所属学员姓名" disabled={busy}/></label>}
    {(mutation.kind === "create" || mutation.kind === "providerRoute") && <label>分配模型线路<select value={providerRoute} onChange={e => setProviderRoute(e.target.value as "alibaba" | "google")} disabled={busy}><option value="alibaba">阿里云同声传译（默认）</option><option value="google">Google 同声传译（直连）</option></select></label>}
    {mutation.kind === "create" && <><label>账号（3～48位字母、数字或 _. -）<input autoFocus value={username} onChange={e => setUsername(e.target.value)} required pattern="[a-zA-Z0-9][a-zA-Z0-9_.-]{2,47}" maxLength={48} disabled={busy}/></label>
      <label>密码方式<select value={passwordMode} onChange={e => { setPasswordMode(e.target.value); setPassword(""); }} disabled={busy}><option value="generated">自动生成8位随机密码</option><option value="custom">自定义密码</option></select></label>
      {passwordMode === "custom" && <label>初始密码（7～128个字符）<input type="password" autoComplete="new-password" required minLength={7} maxLength={128} value={password} onChange={e => setPassword(e.target.value)} disabled={busy}/></label>}</>}
    {mutation.kind === "resetPassword" && <p>确认后生成新的8位随机密码，原密码立即失效。请将新密码发送给客户。</p>}
    {mutation.kind === "forceUpdate" && <p>{forceNext ? "开启后，该学员只要当前版本低于后台「最新版本」，会在下次心跳（约30秒内）或下次登录时收到强制更新提示并停止翻译，升级到最新版后自动恢复使用；不影响其他学员。" : "取消后，该学员将恢复跟随后台全局「最低可用版本」策略，不再单独要求必须使用最新版。"}</p>}
    {(mutation.kind === "create" || mutation.kind === "expiry") && <label>到期时间（北京时间）<input type="datetime-local" required value={expiry} onChange={e => setExpiry(e.target.value)} disabled={busy}/></label>}
    {(mutation.kind === "create" || mutation.kind === "quota") && <>
      <label>每日翻译额度（分钟）<input type="number" required min={0} max={1440} step={1} value={dailyLimitMinutes} onChange={e => setDailyLimitMinutes(Number(e.target.value))} disabled={busy}/></label>
      <label>客户端时长说明<textarea maxLength={300} rows={3} value={quotaNotice} onChange={e => setQuotaNotice(e.target.value)} disabled={busy}/></label>
      <label>账号通知<textarea maxLength={300} rows={3} value={accountNotice} onChange={e => setAccountNotice(e.target.value)} disabled={busy}/></label>
      <p>北京时间零点重置。0分钟表示当天不可翻译。额度和文字在新版客户端下次校验时同步，修改不会清空今日已用时长。</p>
    </>}
    {["disable", "revoke", "resetPassword"].includes(mutation.kind) && <p>在线客户端将在下次授权校验时停止翻译并退出登录。</p>}
    {mutation.kind === "delete" && <>
      <p className="error">删除后将永久移除该学员账号、登录会话、用量与计费记录，且无法恢复；若当前在线，客户端将在下次校验时退出并释放 Key 名额。</p>
      {mutation.account?.ownerName && <p>所属姓名：{mutation.account.ownerName}</p>}
      <label className="handoff-confirm"><input type="checkbox" checked={deleteConfirmed} onChange={e => setDeleteConfirmed(e.target.checked)} disabled={busy}/>我已确认永久删除账号 {mutation.account?.username}</label>
    </>}
    {error && <p className="error" role="alert">{error}</p>}<div className="actions"><button type="button" onClick={dismiss} disabled={busy}>取消</button><button className={mutation.kind === "disable" || mutation.kind === "revoke" || mutation.kind === "delete" ? "danger" : "primary"} disabled={busy || (mutation.kind === "delete" && !deleteConfirmed)}>{busy ? (mutation.kind === "delete" ? "删除中…" : "保存中…") : (mutation.kind === "delete" ? "确认删除" : "确认")}</button></div>
  </form></Modal>;
}

export function Releases({ notify }: { notify: (message: string, failure?: boolean) => void }) {
  const [releases, setReleases] = useState<Release[]>([]), [policy, setPolicy] = useState<Policy>(null);
  const [version, setVersion] = useState(""), [latest, setLatest] = useState(""), [minimum, setMinimum] = useState("1.1.0"), [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState(""), [confirm, setConfirm] = useState(false);
  const load = useCallback(async () => { try { const data = await api<{ releases: Release[]; policy: Policy }>("releases"); setReleases(data.releases); setPolicy(data.policy); setLatest(data.policy?.latest ?? data.releases[0]?.version ?? ""); setMinimum(data.policy?.minimum ?? "1.1.0"); } catch (error) { setError(error instanceof Error ? error.message : "加载失败。"); } }, []);
  useEffect(() => { const timer = setTimeout(() => { void load(); }, 0); return () => clearTimeout(timer); }, [load]);
  async function upload(event: FormEvent) {
    event.preventDefault(); if (!file || busy) return; setBusy(true); setError("");
    try {
      if (file.size > 64 * 1024 * 1024 || !file.name.toLowerCase().endsWith(".exe")) throw new Error("请选择64MB以内的EXE安装包。");
      const response = await fetch(`/api/v1/admin/releases/${encodeURIComponent(version)}`, { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/octet-stream", "X-Teacher-Cui-Admin": "1", "X-CSRF-Token": csrf }, body: file });
      const data = await response.json(); if (!response.ok) throw new ApiError(data.code);
      setFile(null); setVersion(""); await load(); notify("安装包已上传或覆盖，设置版本策略后生效。");
    } catch (error) { setError(error instanceof Error ? error.message : "上传失败。"); } finally { setBusy(false); }
  }
  async function publish() {
    if (busy) return; setBusy(true); setError("");
    try { await api("release-policy", "POST", { latest, minimum }); await load(); setConfirm(false); notify("更新策略已发布。"); }
    catch (error) { setError(error instanceof Error ? error.message : "发布失败。"); } finally { setBusy(false); }
  }
  return <section className="release-page"><h2>客户端更新</h2><p>低于最低可用版本的客户端必须更新，未更新不能翻译。仅对接入授权的新版客户端生效。</p><div className="release-grid"><form onSubmit={event => void upload(event)}><h3>上传安装包</h3><label>版本号<input required placeholder="例如 1.1.1" pattern="[0-9]+\.[0-9]+\.[0-9]+" value={version} onChange={e => setVersion(e.target.value)} disabled={busy}/></label><label>Windows x64 EXE<input type="file" accept=".exe" required onChange={e => setFile(e.target.files?.[0] ?? null)} disabled={busy}/></label><button disabled={busy}>上传</button></form><form onSubmit={event => { event.preventDefault(); setConfirm(true); }}><h3>更新策略</h3><label>推荐的最新版本<select required value={latest} onChange={e => setLatest(e.target.value)} disabled={busy}><option value="">选择已上传版本</option>{releases.map(r => <option key={r.version}>{r.version}</option>)}</select></label><label>最低可用版本<input required pattern="[0-9]+\.[0-9]+\.[0-9]+" value={minimum} onChange={e => setMinimum(e.target.value)} disabled={busy}/></label><button className="primary" disabled={busy || !latest}>发布策略</button><p className="muted">当前：最新 {policy?.latest ?? "未设置"} / 最低 {policy?.minimum ?? "未设置"}</p></form></div>{error && <p className="error" role="alert">{error}</p>}<div className="table-scroll"><table><thead><tr><th>版本</th><th>大小</th><th>上传时间</th><th>SHA-256</th></tr></thead><tbody>{releases.map(r => <tr key={r.version}><td>{r.version}</td><td>{(r.bytes / 1048576).toFixed(2)} MB</td><td>{date(r.createdAt)}</td><td className="hash">{r.sha256}</td></tr>)}</tbody></table></div>{confirm && <Modal title="确认发布更新策略" close={() => { if (!busy) setConfirm(false); }}><p>最新版本：{latest}；最低可用版本：{minimum}。</p><p>低于最低版本的在线客户端将在下次校验时停止翻译。请先验证安装包可用，并保留回退方案。</p><div className="actions"><button onClick={() => setConfirm(false)} disabled={busy}>取消</button><button className="primary" disabled={busy} onClick={() => void publish()}>确认发布</button></div></Modal>}</section>;
}

export function AccountDetails({ account, serverTime, revision, close, edit, signedOut, feedback, notify = () => {} }: { account: Account; serverTime: number; revision: number; close: () => void; edit: (mutation: Mutation) => void; signedOut: () => void; feedback?: ReactNode; notify?: (message: string, failure?: boolean) => void }) {
  const [events, setEvents] = useState<AuditEvent[]>([]), [allEvents, setAllEvents] = useState(false);
  const [error, setError] = useState(""), [loaded, setLoaded] = useState(false);
  const refreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    let active = true, pending = false;
    const load = async () => {
      if (pending) return; pending = true;
      try { const data = await api<{ events: AuditEvent[] }>(`accounts/${account.id}/events`); if (active) { setEvents(data.events); setError(""); setLoaded(true); } }
      catch (error) { if (active) { if (error instanceof ApiError && error.code === "admin_login_required") signedOut(); else setError(error instanceof Error ? error.message : "记录加载失败。"); } }
      finally { pending = false; }
    };
    refreshRef.current = () => { void load(); };
    void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 30_000);
    return () => { active = false; clearInterval(timer); refreshRef.current = () => {}; };
  }, [account.id, signedOut]);
  useEffect(() => { refreshRef.current(); }, [revision]);
  const shownEvents = events.filter(e => allEvents || e.action === "login" || e.action === "takeover");
  return <Modal title="账号信息控制面板" className="account-panel" close={close} feedback={feedback}>
    <div className="account-identity"><div><strong>{account.ownerName || "未填写姓名"}</strong><span>{account.username}</span></div><span className={`status ${online(account, serverTime) ? "online" : ""}`}>{accountStatus(account, serverTime)}</span></div>
    <div className="account-panel-grid"><section aria-label="账号信息"><dl>
      <div><dt>所属姓名</dt><dd>{account.ownerName || "—"}</dd></div>
      <div><dt>分配模型</dt><dd>{account.providerRoute === "google" ? "Google 同声传译" : "阿里云同声传译"}</dd></div>
      <div><dt>当前 Key</dt><dd>{account.keyName || "—"}</dd></div>
      <div><dt>代理节点</dt><dd>{account.proxyNodeName || "—"}</dd></div>
      <div><dt>到期时间</dt><dd>{date(account.expiresAt)}</dd></div>
      {account.billingMode !== "billing" && <><div><dt>每日翻译额度</dt><dd>{(account.quota?.limitMs ?? 3600000) / 60000} 分钟</dd></div>
      <div><dt>今日已用 / 剩余</dt><dd>{Math.floor((account.quota?.usedMs ?? 0) / 60000)} / {Math.ceil((account.quota?.remainingMs ?? 3600000) / 60000)} 分钟</dd></div></>}
      <div><dt>最近活动</dt><dd>{date(account.lastSeen ?? account.lastActivity)}</dd></div>
      <div><dt>当前连接 IP</dt><dd>{account.ip ?? "—"}</dd></div>
      <div><dt>最近登录 IP</dt><dd>{account.lastLoginIp ?? "—"}</dd></div>
      <div><dt>客户端</dt><dd>{account.version ?? "—"}</dd></div>
      <div><dt>版本要求</dt><dd>{account.forceLatestVersion ? <span className="force-update-chip">强制更新到最新版</span> : "跟随全局最低版本"}</dd></div>
      <div><dt>音源</dt><dd>{{ system: "系统声音", microphone: "麦克风", both: "系统声音与麦克风", none: "未翻译" }[account.audioSources ?? "none"] ?? "—"}</dd></div>
      <div><dt>上报翻译时长</dt><dd>{Math.floor(account.translatingSeconds / 60)} 分钟 <span className="help" tabIndex={0} title="时长由客户端上报，不是阿里云账单。" aria-label="时长由客户端上报，不是阿里云账单。">ⓘ</span></dd></div>
    </dl></section><section className="account-controls" aria-label="账号操作"><h3>账号操作</h3><div className="detail-actions">
      <button onClick={() => edit({ kind: "ownerName", account })}>修改所属姓名</button><button onClick={() => edit({ kind: "providerRoute", account })}>修改模型线路</button><button onClick={() => edit({ kind: "forceUpdate", account })}>{account.forceLatestVersion ? "取消强制更新" : "强制更新到最新版"}</button><button onClick={() => edit({ kind: "expiry", account })}>修改到期时间</button><button onClick={() => edit({ kind: "quota", account })}>每日额度与通知</button><button onClick={() => edit({ kind: "resetPassword", account })}>重置密码</button><button onClick={() => edit({ kind: "revoke", account })}>强制下线</button><button className={account.disabled ? "" : "danger-text"} onClick={() => edit({ kind: account.disabled ? "enable" : "disable", account })}>{account.disabled ? "启用账号" : "停用账号"}</button><button className="danger-text" onClick={() => edit({ kind: "delete", account })}>删除账号</button>
    </div></section></div>
    <div className="history-heading"><h3>历史登录 IP <span className="help" tabIndex={0} title="保留90天，显示最近100条记录。" aria-label="保留90天，显示最近100条记录。">ⓘ</span></h3><div className="actions"><label><input type="checkbox" checked={allEvents} onChange={e => setAllEvents(e.target.checked)}/>全部操作</label><button onClick={() => refreshRef.current()}>刷新记录</button></div></div>
    <div className="history-feedback" role="status">{error && <><span className="error">{error}</span> <button onClick={() => refreshRef.current()}>重试</button></>}{!loaded && !error && "正在读取记录…"}</div>
    <ol className="events">{shownEvents.map(e => <li key={e.id}><strong>{labels[e.action] ?? e.action}</strong><time>{date(e.at)}</time><span>{e.ip || "—"}</span></li>)}{loaded && shownEvents.length === 0 && <li className="empty">暂无记录。</li>}</ol>
    <BillingPanel accountId={account.id} accountName={account.username} request={api} Dialog={Modal} notify={notify} changed={() => refreshRef.current()}/>
  </Modal>;
}

export function Dashboard({ username, signedOut }: { username: string; signedOut: () => void }) {
  const [accounts, setAccounts] = useState<Account[]>([]), [serverTime, setServerTime] = useState(() => Date.now());
  const [search, setSearch] = useState(""), [filter, setFilter] = useState("all"), [tab, setTab] = useState("accounts");
  const [page, setPage] = useState(1), [jumpInput, setJumpInput] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null), [detailRevision, setDetailRevision] = useState(0);
  const [mutation, setMutation] = useState<Mutation | null>(null), [error, setError] = useState("");
  const [notice, setNotice] = useState<{ message: string; failure: boolean } | null>(null);
  const refreshRevision = useRef(0);
  const refreshPending = useRef(false);
  const refreshQueued = useRef(false);
  const refreshLatest = useRef<() => Promise<void>>(async () => {});
  const invalidateRefresh = useCallback(() => { refreshRevision.current++; }, []);
  const selected = accounts.find(a => a.id === selectedId);
  const refresh = useCallback(async (): Promise<void> => {
    if (refreshPending.current) { refreshQueued.current = true; return; }
    refreshPending.current = true;
    const started = ++refreshRevision.current;
    try { const data = await api<{ accounts: Account[]; serverTime: number }>("accounts"); if (refreshRevision.current !== started) return; setAccounts(data.accounts); setServerTime(data.serverTime); setError(""); }
    catch (error) { if (refreshRevision.current !== started) return; if (error instanceof ApiError && error.code === "admin_login_required") signedOut(); else setError(error instanceof Error ? error.message : "加载失败。"); }
    finally { refreshPending.current = false; if (refreshQueued.current && refreshRevision.current === started) { refreshQueued.current = false; void refreshLatest.current(); } }
  }, [signedOut]);
  useEffect(() => { let active = true; refreshLatest.current = refresh; const id = setTimeout(() => { if (active) void refresh(); }, 250); const timer = setInterval(() => { if (!document.hidden) void refresh(); }, 30_000); return () => { active = false; refreshLatest.current = async () => {}; invalidateRefresh(); clearTimeout(id); clearInterval(timer); }; }, [refresh, invalidateRefresh]);
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(null), notice.failure ? 8000 : 3000); const clear = () => setNotice(null); window.addEventListener("blur", clear); return () => { clearTimeout(timer); window.removeEventListener("blur", clear); }; }, [notice]);
  const notify = (message: string, failure = false) => setNotice({ message, failure });
  const visible = accounts.filter(a => (a.username.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()) || a.ownerName.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())) && (filter === "all" || (filter === "online" ? online(a, serverTime) : !online(a, serverTime))));
  const pagination = accountPage(visible, page);
  // Polling preserves the page; clamp only if the filtered last page disappears.
  if (page !== pagination.page) setPage(pagination.page);
  const feedback = notice && <div className={`toast ${notice.failure ? "error" : ""}`} role={notice.failure ? "alert" : "status"}>{notice.message}<button aria-label="关闭通知" onClick={() => setNotice(null)}>×</button></div>;
  async function logout() { try { await api("logout", "POST", {}); csrf = ""; signedOut(); } catch (error) { notify(error instanceof Error ? error.message : "退出失败。", true); } }
  return <div className="workspace">
    <header className="topbar"><div className="brand"><span className="mark small">TC</span><div><strong>Teacher Cui</strong><span>学员账号授权管理</span></div></div><div className="actions"><span className="muted">{username}</span><button onClick={() => void logout()}>退出后台</button></div></header>
    <nav className="tabs"><button className={tab === "cockpit" ? "active" : ""} onClick={() => { setTab("cockpit"); setNotice(null); }}>使用驾驶舱</button><button className={tab === "accounts" ? "active" : ""} onClick={() => { setTab("accounts"); setNotice(null); }}>学员账号</button><button className={tab === "keys" ? "active" : ""} onClick={() => { setTab("keys"); setNotice(null); }}>翻译 Key 池</button><button className={tab === "messages" ? "active" : ""} onClick={() => { setTab("messages"); setNotice(null); }}>授权提示</button><button className={tab === "releases" ? "active" : ""} onClick={() => { setTab("releases"); setNotice(null); }}>客户端更新</button><button className={tab === "logs" ? "active" : ""} onClick={() => { setTab("logs"); setNotice(null); }}>操作日志</button></nav>
    <main className="content">{tab === "cockpit" ? <CockpitPanel request={api} Dialog={Modal}/> : tab === "logs" ? <ActivityLogPanel request={api} Dialog={Modal} notify={notify}/> : tab === "keys" ? <div className="key-pool-page"><KeyPoolPanel request={api} Dialog={Modal} notify={notify}/><ProxyConfigurationPanel request={api} notify={notify}/><SpeechConfigurationPanel request={api}/></div> : tab === "messages" ? <AuthorizationMessagesPanel request={api} notify={notify}/> : tab === "releases" ? <Releases notify={notify}/> : <>
      <div className="page-heading"><div><h1>学员账号</h1><p className="muted">当前列表 {accounts.length} 个账号 · {accounts.filter(a => online(a, serverTime)).length} 个在线</p></div><button className="primary" onClick={() => setMutation({ kind: "create" })}>创建账号</button></div>
      <div className="toolbar"><label className="search">搜索账号或姓名<input type="search" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }} placeholder="账号 / 所属姓名"/></label><label>在线状态<select value={filter} onChange={e => { setFilter(e.target.value); setPage(1); }}><option value="all">全部</option><option value="online">在线</option><option value="offline">离线</option></select></label><button onClick={() => void refresh()}>刷新</button><span className="refresh-state" role="status">{error ? <span className="error">{error}</span> : "每30秒同步状态"}</span></div>
      <div className="table-scroll accounts-table"><table><thead><tr><th>账号</th><th>所属姓名</th><th>状态</th><th>当前采集音源</th><th>当日剩余额度</th><th>当前 Key</th><th>代理节点</th><th>到期时间（北京）</th><th>最近活动</th><th>最近登录 IP</th></tr></thead><tbody>{pagination.accounts.map(a => { const source = captureAudioSource(a, serverTime); const quota = dailyRemainingQuota(a); return <tr key={a.id} className={a.id === selectedId ? "selected" : ""}><td><div className="account-cell"><button className="account-link" onClick={() => setSelectedId(a.id)}>{a.username}</button>{a.forceLatestVersion ? <span className="force-update-chip" title="已单独开启强制更新到最新版">强更</span> : null}</div></td><td className="owner-name">{a.ownerName || "—"}</td><td><span className={`status ${online(a, serverTime) ? "online" : ""}`}>{accountStatus(a, serverTime)}</span></td><td><span className={`audio-source-chip ${source.active ? "is-active" : "is-idle"}`}>{source.label}</span></td><td title={quota.title}><span className={`quota-remaining is-${quota.tone}`}><strong>{quota.main}</strong>{quota.limit && <span className="muted"> {quota.limit}</span>}</span></td><td>{a.keyName || "—"}</td><td>{a.proxyNodeName || "—"}</td><td>{date(a.expiresAt)}</td><td>{date(a.lastSeen ?? a.lastActivity)}</td><td>{a.ip ?? a.lastLoginIp ?? "—"}</td></tr>; })}</tbody></table>{visible.length === 0 && <p className="empty">没有符合条件的账号。</p>}</div>
      <nav className="account-pagination" aria-label="账号分页">
        <span className="muted">第 {pagination.first}–{pagination.last} 条，共 {pagination.total} 条 · 每页 {ACCOUNTS_PER_PAGE} 条</span>
        <div className="actions log-page-buttons">
          <button type="button" disabled={pagination.page === 1} onClick={() => { setPage(pagination.page - 1); setJumpInput(""); }}>上一页</button>
          {pageItems(pagination.page, pagination.pages).map((item, idx) => item === "ellipsis"
            ? <span key={`ae-${idx}`} className="log-page-ellipsis" aria-hidden="true">…</span>
            : <button key={item} type="button" className={item === pagination.page ? "primary" : ""} aria-current={item === pagination.page ? "page" : undefined} onClick={() => { setPage(item); setJumpInput(""); }}>{item}</button>)}
          <button type="button" disabled={pagination.page === pagination.pages} onClick={() => { setPage(pagination.page + 1); setJumpInput(""); }}>下一页</button>
          <span aria-live="polite" className="muted">第 {pagination.page} / {pagination.pages} 页</span>
          {pagination.pages > 1 && <form className="log-page-jump" onSubmit={event => { event.preventDefault(); const target = Number(jumpInput.trim()); if (Number.isInteger(target) && target >= 1) { setPage(Math.min(pagination.pages, target)); setJumpInput(""); } }}>
            <label><span>跳至</span><input type="number" min={1} max={pagination.pages} step={1} inputMode="numeric" aria-label="跳转页码" placeholder={String(pagination.page)} value={jumpInput} onChange={e => setJumpInput(e.target.value)}/><span>页</span></label>
            <button type="submit" disabled={!jumpInput.trim()}>跳转</button>
          </form>}
        </div>
      </nav>
      <p className="footnote">75秒内有效心跳记为在线。授权服务中断时，已登录客户端仍按已知到期时间使用；Key池账号失联超过30分钟释放名额，恢复连接后需重新登录。</p>
    </>}</main>
    {selected && <AccountDetails key={selected.id} account={selected} serverTime={serverTime} revision={detailRevision} close={() => { setSelectedId(null); setNotice(null); }} edit={value => { setNotice(null); setMutation(value); }} signedOut={signedOut} feedback={!mutation ? feedback : null} notify={notify}/>}
    {mutation && <AccountEditor mutation={mutation} feedback={feedback} close={() => setMutation(null)} saved={(silent, deleted) => { if (deleted) setSelectedId(null); void refresh(); setDetailRevision(value => value + 1); if (!silent) notify(deleted ? "账号已删除。" : "账号已更新。"); }}/ >}
    {!selected && !mutation && feedback}
  </div>;
}
export function App() {
  const [username, setUsername] = useState<string | null>(null), [loading, setLoading] = useState(true);
  const signedOut = useCallback(() => { csrf = ""; setUsername(null); }, []);
  useEffect(() => { let active = true; void api<{ username: string; csrf: string }>("me").then(data => { if (active) { csrf = data.csrf; setUsername(data.username); } }).catch(() => {}).finally(() => { if (active) setLoading(false); }); return () => { active = false; }; }, []);
  if (loading) return <main className="login"><p role="status">正在读取登录状态…</p></main>;
  return username ? <Dashboard username={username} signedOut={signedOut}/> : <AdminLogin done={setUsername}/>;
}
createRoot(document.getElementById("root")!).render(<StrictMode><App/></StrictMode>);
