import { useEffect, useState, type FormEvent } from "react";
import { authorizationChangePassword, authorizationLogout, authorizationMessage, useAuthorization } from "../../lib/authorization";
import { isTauri } from "../../lib/ipc";
import { ClientUpdate } from "./ClientUpdate";
import { QuotaStatus } from "./QuotaStatus";

export function AccountPanel({ showQuota = true }: { showQuota?: boolean }) {
  const auth = useAuthorization();
  const [editing, setEditing] = useState(false), [password, setPassword] = useState(""), [next, setNext] = useState(""), [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const [appVersion, setAppVersion] = useState<string | null>(null);
  useEffect(() => { const clear = () => { setPassword(""); setNext(""); setConfirm(""); }; window.addEventListener("blur", clear); return () => window.removeEventListener("blur", clear); }, []);
  useEffect(() => {
    if (!isTauri) return;
    let active = true;
    void import("@tauri-apps/api/app")
      .then(({ getVersion }) => getVersion())
      .then((version) => { if (active && version) setAppVersion(version); })
      .catch(() => {});
    return () => { active = false; };
  }, []);
  if (!auth) return null;
  async function change(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    if (next !== confirm) { setError("两次新密码不一致。"); return; }
    setBusy(true); setError("");
    const oldValue = password, newValue = next; setPassword(""); setNext(""); setConfirm("");
    try { await authorizationChangePassword(oldValue, newValue); } catch (error) { setError(authorizationMessage(error)); } finally { setBusy(false); }
  }
  async function logout() { if (busy) return; setBusy(true); setError(""); try { await authorizationLogout(); } catch (error) { setError(authorizationMessage(error)); } finally { setBusy(false); } }
  return <section className="account-panel" aria-label="账号授权"><h2>账号授权</h2><dl><div><dt>账号</dt><dd>{auth.username}</dd></div><div><dt>到期时间（北京时间）</dt><dd>{auth.expiresAt ? new Date(auth.expiresAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false }) : "界面预览"}</dd></div><div><dt>授权连接</dt><dd>{auth.connection === "online" ? "正常" : "暂时断开，本次登录继续有效"}</dd></div>{appVersion && <div><dt>当前版本</dt><dd>v{appVersion}</dd></div>}</dl>
    {showQuota && <QuotaStatus />}
    {error && <p role="alert" className="account-error">{error}</p>}
    {auth.passwordStorageError && <p role="alert" className="account-error">登录有效，但本机密码保存或删除失败；请重新登录并检查“保存密码”选项。</p>}
    {auth.update && <ClientUpdate key={auth.update.sha256} update={auth.update}/>}
    <div className="account-actions"><button disabled={busy} onClick={() => { setEditing(!editing); setError(""); setPassword(""); setNext(""); setConfirm(""); }}>修改密码</button><button disabled={busy} onClick={() => void logout()}>退出登录</button></div>
    {editing && <form className="account-password-form" onSubmit={event => void change(event)}><label>当前密码<input type="password" autoComplete="off" value={password} onChange={event => setPassword(event.target.value)} required disabled={busy} /></label><label>新密码<input type="password" autoComplete="new-password" minLength={7} maxLength={128} value={next} onChange={event => setNext(event.target.value)} required disabled={busy} /></label><label>确认新密码<input type="password" autoComplete="new-password" minLength={7} maxLength={128} value={confirm} onChange={event => setConfirm(event.target.value)} required disabled={busy} /></label><button className="account-primary" disabled={busy}>保存并重新登录</button></form>}
  </section>;
}
