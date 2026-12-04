import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { APP_NAME } from "../../lib/appBrand";
import { isTauri } from "../../lib/ipc";
import { AuthorizationContext, authorizationForgetPassword, authorizationLogin, authorizationMessage, authorizationSavedPasswordStatus, authorizationStatus, authorizationTakeover, listenAuthorization, signedOut, type AuthorizationState } from "../../lib/authorization";
import "./account.css";
import { ClientUpdate } from "./ClientUpdate";

export function AuthorizationBoundary({ children, settings }: { children: ReactNode; settings: boolean }) {
  const [state, setState] = useState<AuthorizationState | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const stateRevision = useRef(0);
  useEffect(() => {
    let active = true, revision = 0;
    const event = isTauri ? listenAuthorization(next => { if (active) { revision++; stateRevision.current++; setState(next); } }) : Promise.resolve(() => {});
    void event.then(() => {
      const started = revision;
      return authorizationStatus().then(next => { if (active && revision === started) { setState(next); setLoadFailed(false); } });
    }).catch(() => { if (active) setLoadFailed(true); });
    return () => { active = false; void event.then(unlisten => unlisten()).catch(() => {}); };
  }, [retry]);
  if (!state) return <main className="account-login"><div className="account-form"><h1>Teacher Cui</h1><p role="status">{loadFailed ? "无法读取登录状态。" : "正在读取登录状态…"}</p>{loadFailed && <button onClick={() => setRetry(value => value + 1)}>重试</button>}</div></main>;
  if (!state.authenticated) {
    if (!settings) return <div className="account-overlay-prompt"><span>请先登录 Teacher Cui</span><button onClick={() => { void invoke("app_show_settings"); }}>打开登录</button></div>;
    return <Login state={state} getRevision={() => stateRevision.current} onState={(next, started) => { if (stateRevision.current === started) setState(next); }} />;
  }
  return <AuthorizationContext value={state}>{children}{settings && state.connection === "offline" && <div className="account-connection" role="status">授权服务器暂时无法连接，不影响本次使用；账号仍按已知到期时间结束。</div>}</AuthorizationContext>;
}

function Login({ state, onState, getRevision }: { state: AuthorizationState; onState: (state: AuthorizationState, started: number) => void; getRevision: () => number }) {
  const [username, setUsername] = useState(() => { try { return localStorage.getItem("teachercui.remembered-account") ?? ""; } catch { return ""; } });
  const [remember, setRemember] = useState(Boolean(username));
  const [rememberPassword, setRememberPassword] = useState(false), [savedUsername, setSavedUsername] = useState<string | null>(null), [saveSupported, setSaveSupported] = useState(false);
  const edited = useRef(false);
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; const clear = () => setPassword(""); window.addEventListener("blur", clear); return () => { alive.current = false; window.removeEventListener("blur", clear); }; }, []);
  useEffect(() => {
    let active = true;
    void authorizationSavedPasswordStatus().then(result => {
      if (!active) return;
      setSaveSupported(result.supported); setSavedUsername(result.username);
      if (result.username && !edited.current) { setUsername(result.username); setRemember(true); setRememberPassword(true); }
    }).catch(() => { if (active) { setSaveSupported(true); setRememberPassword(true); setRemember(true); setError("已保存密码无法读取，请重新输入或取消保存。"); } });
    return () => { active = false; };
  }, []);
  const useSavedPassword = rememberPassword && savedUsername === username.trim() && password === "";
  async function changeRememberPassword(checked: boolean) {
    edited.current = true; setRememberPassword(checked);
    if (checked) { setRemember(true); return; }
    setBusy(true); setError("");
    try { await authorizationForgetPassword(); if (alive.current) setSavedUsername(null); }
    catch (error) { if (alive.current) { setRememberPassword(true); setError(authorizationMessage(error, state.messages)); } }
    finally { if (alive.current) setBusy(false); }
  }
  async function submit(event: FormEvent) {
    event.preventDefault(); if (busy) return;
    setBusy(true); setError("");
    const submitted = password; setPassword("");
    const started = getRevision();
    try {
      const result = await authorizationLogin(username.trim(), submitted, rememberPassword, useSavedPassword);
      try { if (remember) localStorage.setItem("teachercui.remembered-account", username.trim()); else localStorage.removeItem("teachercui.remembered-account"); } catch { /* Remembering a non-secret name is optional. */ }
      if (alive.current) onState(result, started);
    } catch (error) { if (alive.current) setError(authorizationMessage(error, state.messages)); }
    finally { if (alive.current) setBusy(false); }
  }
  async function takeover(confirm: boolean) {
    if (busy) return; setBusy(true); setError("");
    const started = getRevision();
    try { const result = await authorizationTakeover(confirm); if (alive.current) onState(result, started); }
    catch (error) { if (alive.current) { onState(signedOut, started); setError(authorizationMessage(error, state.messages)); } }
    finally { if (alive.current) setBusy(false); }
  }
  const reason = state.reason && state.reason !== "logged_out" ? (state.reasonMessage || authorizationMessage(state.reason, state.messages)) : "";
  return <main className="account-login"><section className="account-form" aria-label="账号登录">
    <div className="account-mark" aria-hidden="true">TC</div><h1>登录 Teacher Cui</h1><p className="account-product">{APP_NAME}</p>
    {(error || reason) && <p className="account-error" role="alert">{error || reason}</p>}
    {state.update?.required ? <ClientUpdate key={state.update.sha256} update={state.update}/> : state.takeoverRequired ? <div className="account-takeover"><h2>账号已在另一台电脑登录</h2><p>接管后，旧电脑将停止翻译并退出登录。</p><div className="account-actions"><button disabled={busy} onClick={() => void takeover(false)}>取消</button><button className="account-primary" disabled={busy} onClick={() => void takeover(true)}>确认接管</button></div></div> : <form onSubmit={event => void submit(event)}>
      <label>账号<input name="username" autoComplete="username" autoFocus maxLength={48} value={username} onChange={event => { edited.current = true; setUsername(event.target.value); setPassword(""); }} disabled={busy} required /></label>
      <label>密码<input name="password" type="password" autoComplete="off" minLength={7} maxLength={128} placeholder={useSavedPassword ? "已加密保存，点击登录使用" : "至少7位"} value={password} onChange={event => { edited.current = true; setPassword(event.target.value); }} disabled={busy} required={!useSavedPassword} /></label>
      <label className="account-remember"><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} disabled={busy || rememberPassword} />记住账号</label>
      {saveSupported && <label className="account-remember"><input type="checkbox" checked={rememberPassword} onChange={event => void changeRememberPassword(event.target.checked)} disabled={busy} />保存密码（仅限本机，取消即删除）</label>}
      <button className="account-primary account-submit" disabled={busy} type="submit">{busy ? "正在登录…" : "登录"}</button>
    </form>}
    <p className="account-support">账号、密码或有效期问题，请联系管理员。</p>
  </section></main>;
}
