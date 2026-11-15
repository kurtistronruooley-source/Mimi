import { useEffect, useRef, useState, type ComponentType, type ReactNode, type FormEvent } from "react";

type Key = { id: string; name: string; version: number; capacity: number; enabled: boolean; occupied: number; online: number; keyMask: string; workspaceMask: string };
type Lease = { accountId: string; username: string; ownerName: string; version: number; lastSeen: number; expiresAt: number; online: number };
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Dialog = ComponentType<{ title: string; close: () => void; children: ReactNode }>;
const errorText = (error: unknown) => error instanceof Error ? error.message : "请求未完成，请重试。";
function CredentialHints({ value }: { value: Key }) {
  return <dl className="key-credential-hints"><div><dt>Key</dt><dd>{value.keyMask}</dd></div><div><dt>空间 ID</dt><dd>{value.workspaceMask}</dd></div></dl>;
}

export function KeyPoolPanel({ request, Dialog, notify }: { request: Request; Dialog: Dialog; notify: (message: string, failure?: boolean) => void }) {
  const [keys, setKeys] = useState<Key[]>([]), [error, setError] = useState("");
  const [editing, setEditing] = useState<Key | "new" | null>(null), [details, setDetails] = useState<Key | null>(null);
  const [confirmation, setConfirmation] = useState<{ title: string; text: string; path: string; body: unknown } | null>(null);
  const [busy, setBusy] = useState(false), [revision, setRevision] = useState(0);
  const refreshRef = useRef<() => void>(() => {});
  useEffect(() => {
    let active = true, pending = false;
    const load = async () => {
      if (pending) return; pending = true;
      try { const result = await request<{ keys: Key[] }>("keys"); if (active) { setKeys(result.keys); setError(""); } }
      catch (error) { if (active) setError(errorText(error)); }
      finally { pending = false; }
    };
    refreshRef.current = () => { void load(); }; void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); }, 30_000);
    return () => { active = false; refreshRef.current = () => {}; clearInterval(timer); };
  }, [request]);
  const changed = () => { refreshRef.current(); setRevision(value => value + 1); };
  async function confirm() {
    if (!confirmation || busy) return; setBusy(true);
    try { await request(confirmation.path, "POST", confirmation.body); setConfirmation(null); changed(); notify("Key配置已更新。"); }
    catch (error) { notify(errorText(error), true); } finally { setBusy(false); }
  }
  return <section className="key-pool-page">
    <div className="page-heading"><div><h1>翻译 Key 池</h1><span className="muted">{keys.length} 组配置 · 已占用 {keys.reduce((sum, key) => sum + key.occupied, 0)} 个名额</span></div><div className="actions"><button onClick={() => refreshRef.current()}>刷新</button><button className="primary" onClick={() => setEditing("new")}>添加 Key</button></div></div>
    {error && <p className="error" role="alert">{error}<button onClick={() => refreshRef.current()}>重试</button></p>}
    <div className="key-list">
      <div className="key-list-heading" aria-hidden="true"><span>名称与状态</span><span>名额使用</span><span>操作</span></div>
      {keys.map(key => <article className="key-row" key={key.id} aria-label={key.name}>
        <div className="key-identity"><div><button className="account-link" onClick={() => setDetails(key)}>{key.name}</button><span className={`status ${key.enabled ? "online" : ""}`}>{key.enabled ? "可分配" : "暂停分配"}</span><span className="muted">版本 {key.version}</span></div><CredentialHints value={key}/></div>
        <div className="key-usage"><span>占用 <strong>{key.occupied} / {key.capacity}</strong></span><span className="muted">当前在线 {key.online}</span></div>
        <div className="key-row-actions"><button onClick={() => setEditing(key)}>编辑</button><button onClick={() => setDetails(key)}>占用详情</button><button className="danger key-remove" disabled={key.occupied > 0} onClick={() => setConfirmation({ title: "删除 Key", text: "删除后不再提供此凭据。失联客户端此前领取的Key无法远程擦除。", path: `keys/${key.id}`, body: { action: "delete" } })}>删除</button></div>
      </article>)}
      {keys.length === 0 && !error && <div className="key-empty"><h2>添加第一组翻译凭据</h2><p>将对应的 API Key 和北京业务空间 ID 一起添加。</p><button onClick={() => setEditing("new")}>添加 Key</button></div>}
    </div>
    {editing && <KeyEditor key={editing === "new" ? "new" : editing.id} value={editing === "new" ? null : editing} request={request} Dialog={Dialog} close={() => setEditing(null)} saved={() => { setEditing(null); changed(); notify("Key配置已保存。"); }}/ >}
    {details && <LeaseDetails value={keys.find(key => key.id === details.id) ?? details} revision={revision} request={request} Dialog={Dialog} close={() => setDetails(null)} release={lease => setConfirmation({ title: "释放占用并强制下线", text: `确认释放账号 ${lease.username}？在线客户端下次校验会退出；失联客户端仍可能继续调用阿里云，不能据此保证实际使用人数。`, path: `keys/${details.id}`, body: { action: "release", accountId: lease.accountId } })}/>}
    {confirmation && <Dialog title={confirmation.title} close={() => { if (!busy) setConfirmation(null); }}><p>{confirmation.text}</p><div className="actions"><button disabled={busy} onClick={() => setConfirmation(null)}>取消</button><button className="danger" disabled={busy} onClick={() => void confirm()}>{busy ? "处理中…" : "确认"}</button></div></Dialog>}
  </section>;
}

function KeyEditor({ value, request, Dialog, close, saved }: { value: Key | null; request: Request; Dialog: Dialog; close: () => void; saved: () => void }) {
  const [name, setName] = useState(value?.name ?? ""), [apiKey, setApiKey] = useState(""), [workspaceId, setWorkspaceId] = useState("");
  const [capacity, setCapacity] = useState(value?.capacity ?? 5), [enabled, setEnabled] = useState(value?.enabled ?? true);
  const [replace, setReplace] = useState(!value), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { const clear = () => { setApiKey(""); setWorkspaceId(""); }; window.addEventListener("blur", clear); return () => { window.removeEventListener("blur", clear); }; }, []);
  async function save(event: FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setError("");
    const secret = apiKey, space = workspaceId; setApiKey(""); setWorkspaceId("");
    try { await request(value ? `keys/${value.id}` : "keys", "POST", { ...(value ? { action: "save" } : {}), name, capacity, enabled, ...(replace ? { apiKey: secret.trim(), workspaceId: space.trim() } : {}) }); saved(); }
    catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }
  return <Dialog title={value ? "编辑 Key 配置" : "添加 Key"} close={() => { if (!busy) close(); }}><form onSubmit={event => void save(event)}>
    {value && <CredentialHints value={value}/>}
    <label>名称<input autoFocus required maxLength={80} value={name} onChange={event => setName(event.target.value)} disabled={busy}/></label>
    <label>占用名额上限（1～5）<input type="number" required min={1} max={5} value={capacity} onChange={event => setCapacity(Number(event.target.value))} disabled={busy}/></label>
    <label>分配状态<select value={enabled ? "on" : "off"} onChange={event => setEnabled(event.target.value === "on")} disabled={busy}><option value="on">接收新分配</option><option value="off">暂停新分配，保留当前使用</option></select></label>
    {value && <label className="handoff-confirm"><input type="checkbox" checked={replace} onChange={event => { setReplace(event.target.checked); setApiKey(""); setWorkspaceId(""); }} disabled={busy}/>替换凭据，下次登录生效</label>}
    {replace && <><label>API Key<input type="password" autoComplete="off" required maxLength={503} value={apiKey} onChange={event => setApiKey(event.target.value)} disabled={busy}/></label><label>北京业务空间 ID<input type="password" autoComplete="off" required maxLength={63} value={workspaceId} onChange={event => setWorkspaceId(event.target.value)} disabled={busy}/></label></>}
    {error && <p className="error" role="alert">{error}</p>}<div className="actions"><button type="button" disabled={busy} onClick={close}>取消</button><button className="primary" disabled={busy}>{busy ? "保存中…" : "保存"}</button></div>
  </form></Dialog>;
}
function LeaseDetails({ value, revision, request, Dialog, close, release }: { value: Key; revision: number; request: Request; Dialog: Dialog; close: () => void; release: (lease: Lease) => void }) {
  const [leases, setLeases] = useState<Lease[]>([]), [error, setError] = useState("");
  useEffect(() => { let active = true; const load = async () => { try { const result = await request<{ leases: Lease[] }>(`keys/${value.id}/leases`); if (active) { setLeases(result.leases); setError(""); } } catch (error) { if (active) setError(errorText(error)); } }; void load(); const timer = setInterval(() => { if (!document.hidden) void load(); }, 30_000); return () => { active = false; clearInterval(timer); }; }, [value.id, request, revision]);
  return <Dialog title={`${value.name} · 占用详情`} close={close}><CredentialHints value={value}/><p>在线 {value.online}，占用 {value.occupied} / {value.capacity}。<span className="help" title="75秒内心跳记为在线。超过30分钟无有效心跳释放名额，恢复后需重新登录；无法擦除离线客户端已领取的Key。" aria-label="在线与占用说明" tabIndex={0}>ⓘ</span></p>{error && <p className="error" role="alert">{error}</p>}<ul className="key-leases">{leases.map(lease => <li key={lease.accountId}><div><strong>{lease.username}{lease.ownerName ? `（${lease.ownerName}）` : ""}</strong><span className="muted">{lease.online ? "在线" : "离线占用"} / 领取版本 {lease.version}</span></div><button className="danger key-remove" onClick={() => release(lease)}>释放并下线</button></li>)}</ul>{leases.length === 0 && !error && <p className="empty">暂无占用账号。</p>}</Dialog>;
}
