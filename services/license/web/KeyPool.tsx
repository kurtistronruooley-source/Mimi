import { useEffect, useRef, useState, type ComponentType, type ReactNode, type FormEvent } from "react";

type KeyHealthStatus = "unknown" | "healthy" | "warning" | "exhausted" | "invalid";
type ProviderRoute = "alibaba" | "google";
type Key = { id: string; name: string; provider?: ProviderRoute; version: number; capacity: number; enabled: boolean; priority?: number; healthStatus?: KeyHealthStatus; healthError?: string; lastCheckedAt?: number | null; occupied: number; online: number; keyMask: string; workspaceMask: string };
type HealthSummary = { checked: number; healthy: number; warnings: number; disabled: number; evicted: number; skipped: boolean };
function healthBadge(key: Key): { label: string; className: string; title: string } | null {
  if (key.provider === "google") return null;
  const checkedAt = key.lastCheckedAt ? `上次检测：${new Date(key.lastCheckedAt).toLocaleTimeString("zh-CN", { hour12: false })}` : "尚未检测";
  switch (key.healthStatus) {
    case "healthy": return { label: "额度正常", className: "status online", title: checkedAt };
    case "exhausted": return { label: key.healthError === "arrearage" ? "账号欠费" : "额度已用完", className: "status", title: `${checkedAt}（${key.healthError || "quota_exhausted"}）` };
    case "invalid": return { label: "凭据失效", className: "status", title: `${checkedAt}（${key.healthError || "invalid_api_key"}）` };
    case "warning": return { label: "检测波动", className: "status", title: `${checkedAt}（${key.healthError || "transient"}，未停用）` };
    default: return null;
  }
}
type Lease = { accountId: string; username: string; ownerName: string; version: number; lastSeen: number; expiresAt: number; online: number };
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Dialog = ComponentType<{ title: string; close: () => void; children: ReactNode }>;
const errorText = (error: unknown) => error instanceof Error ? error.message : "请求未完成，请重试。";
function CredentialHints({ value, showProvider = true }: { value: Key; showProvider?: boolean }) {
  return <dl className="key-credential-hints">{showProvider && <div><dt>模型线路</dt><dd>{value.provider === "google" ? "Google 同声传译" : "阿里云同声传译"}</dd></div>}<div><dt>Key</dt><dd><code>{value.keyMask}</code></dd></div>{value.provider !== "google" && <div><dt>空间</dt><dd><code>{value.workspaceMask}</code></dd></div>}</dl>;
}

const PROVIDER_GROUPS: { id: ProviderRoute; title: string; subtitle: string; addLabel: string }[] = [
  { id: "alibaba", title: "阿里云同声传译", subtitle: "活跃 Key 自动错峰自检，优先按优先级与名额分配", addLabel: "添加阿里云 Key" },
  { id: "google", title: "Google 同声传译", subtitle: "Gemini Live 线路，每组上限 3 名额，不自动检测", addLabel: "添加 Google Key" },
];

function sortKeys(items: Key[]): Key[] {
  return [...items].sort((a, b) => {
    if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
    if ((b.priority ?? 0) !== (a.priority ?? 0)) return (b.priority ?? 0) - (a.priority ?? 0);
    return b.occupied - a.occupied;
  });
}

export function KeyPoolPanel({ request, Dialog, notify }: { request: Request; Dialog: Dialog; notify: (message: string, failure?: boolean) => void }) {
  const [keys, setKeys] = useState<Key[]>([]), [error, setError] = useState("");
  const [editing, setEditing] = useState<Key | { mode: "new"; provider: ProviderRoute } | null>(null), [details, setDetails] = useState<Key | null>(null);
  const [confirmation, setConfirmation] = useState<{ title: string; text: string; path: string; body: unknown } | null>(null);
  const [expandedPaused, setExpandedPaused] = useState<Record<ProviderRoute, boolean>>({ alibaba: false, google: false });
  const [busy, setBusy] = useState(false), [checking, setChecking] = useState(false), [revision, setRevision] = useState(0);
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
  async function checkNow() {
    if (checking) return; setChecking(true);
    try {
      const result = await request<{ summary: HealthSummary; keys: Key[] }>("keys/check", "POST", {});
      setKeys(result.keys); setRevision(value => value + 1);
      const s = result.summary;
      notify(s.skipped ? "正在检测中，请稍候。" : s.disabled > 0 ? `检测完成：已自动停用 ${s.disabled} 组异常 Key，下线 ${s.evicted} 个占用。` : `检测完成：${s.healthy}/${s.checked} 组正常。`, s.disabled > 0);
    } catch (error) { notify(errorText(error), true); } finally { setChecking(false); }
  }
  const renderRow = (key: Key) => {
    const health = healthBadge(key);
    const full = key.occupied >= key.capacity;
    return <article className={`key-row key-tag${key.enabled ? "" : " is-paused"}${full && key.enabled ? " is-full" : ""}`} key={key.id} aria-label={key.name}>
      <div className="key-tag__head">
        <button className="account-link key-tag__name" title={key.name} onClick={() => setDetails(key)}>{key.name}</button>
        <div className={`key-usage key-tag__quota${full ? " is-full" : ""}`} title={`当前在线 ${key.online}`}>
          <span>占用 <strong>{key.occupied}/{key.capacity}</strong></span>
          <span className="muted">在线 {key.online}</span>
        </div>
      </div>
      <div className="key-tag__pills">
        <span className={`key-chip ${key.enabled ? "is-ok" : "is-off"}`}><span className={`status ${key.enabled ? "online" : ""}`}>{key.enabled ? "可分配" : "暂停分配"}</span></span>
        {(key.priority ?? 0) > 0 && <span className="key-chip is-priority" title="优先分配：名额未满时优先下发此 Key">优先 {key.priority}</span>}
        {health && <span className={`key-chip ${key.healthStatus === "healthy" ? "is-ok" : "is-warn"}`} title={health.title}>{health.label}</span>}
        <span className="key-chip is-meta">v{key.version}</span>
      </div>
      <div className="key-tag__creds"><CredentialHints value={key} showProvider={false}/></div>
      <div className="key-row-actions key-tag__actions"><button onClick={() => setEditing(key)}>编辑</button><button onClick={() => setDetails(key)}>占用详情</button><button className="danger key-remove" disabled={key.occupied > 0} onClick={() => setConfirmation({ title: "删除 Key", text: "删除后不再提供此凭据。失联客户端此前领取的Key无法远程擦除。", path: `keys/${key.id}`, body: { action: "delete" } })}>删除</button></div>
    </article>;
  };
  const activeCount = keys.filter(key => key.enabled).length;
  const totalOccupied = keys.reduce((sum, key) => sum + key.occupied, 0);
  const totalOnline = keys.reduce((sum, key) => sum + key.online, 0);
  return <section className="key-pool-page">
    <div className="page-heading"><div><h1>翻译 Key 池</h1><span className="muted">共 {keys.length} 组配置（可分配 {activeCount} 组）· 已占用 {totalOccupied} 个名额 · 当前在线 {totalOnline}</span></div><div className="actions"><button disabled={checking} onClick={() => void checkNow()}>{checking ? "检测中…" : "立即检测"}</button><button onClick={() => refreshRef.current()}>刷新</button><button className="primary" onClick={() => setEditing({ mode: "new", provider: "alibaba" })}>添加 Key</button></div></div>
    {error && <p className="error" role="alert">{error}<button onClick={() => refreshRef.current()}>重试</button></p>}
    {keys.length === 0 && !error ? (
      <div className="key-list"><div className="key-empty"><h2>添加第一组翻译凭据</h2><p>将对应的 API Key 和北京业务空间 ID 一起添加。</p><button onClick={() => setEditing({ mode: "new", provider: "alibaba" })}>添加 Key</button></div></div>
    ) : (
      <div className="key-group-grid">
        {PROVIDER_GROUPS.map(group => {
          const groupKeys = sortKeys(keys.filter(key => (key.provider ?? "alibaba") === group.id));
          const activeOrOccupied = groupKeys.filter(key => key.enabled || key.occupied > 0);
          const pausedIdle = groupKeys.filter(key => !key.enabled && key.occupied === 0);
          const enabledKeys = groupKeys.filter(key => key.enabled);
          const groupOccupied = groupKeys.reduce((sum, key) => sum + key.occupied, 0);
          const groupCapacity = enabledKeys.reduce((sum, key) => sum + key.capacity, 0);
          const groupOnline = groupKeys.reduce((sum, key) => sum + key.online, 0);
          const showPausedInline = activeOrOccupied.length === 0 || expandedPaused[group.id];
          return <section className={`key-group-card key-group-card--${group.id}`} key={group.id} aria-label={group.title}>
            <header className="key-group-header">
              <div className="key-group-header__title">
                <div className="key-group-header__row">
                  <span className={`key-group-badge key-group-badge--${group.id}`}>{group.id === "google" ? "Google" : "阿里云"}</span>
                  <h2>{group.title}</h2>
                </div>
                <span className="muted">可分配 {enabledKeys.length} / {groupKeys.length} 组 · 占用 {groupOccupied} / {groupCapacity} 名额 · 当前在线 {groupOnline} · {group.subtitle}</span>
              </div>
              <div className="key-group-header__actions">
                <button onClick={() => setEditing({ mode: "new", provider: group.id })}>{group.addLabel}</button>
              </div>
            </header>
            <div className="key-list">
              {groupKeys.length === 0 ? (
                <div className="key-group-empty">暂无 {group.title} Key 配置。</div>
              ) : <>
                {activeOrOccupied.length > 0 && <div className="key-tag-grid">{activeOrOccupied.map(renderRow)}</div>}
                {pausedIdle.length > 0 && activeOrOccupied.length > 0 && (
                  <div className="key-paused-toggle">
                    <button
                      type="button"
                      className="key-paused-toggle__btn"
                      aria-expanded={expandedPaused[group.id]}
                      onClick={() => setExpandedPaused(prev => ({ ...prev, [group.id]: !prev[group.id] }))}
                    >
                      <span>{expandedPaused[group.id] ? "收起" : "展开"}已暂停 / 异常配置（{pausedIdle.length} 组）</span>
                      <span aria-hidden="true">{expandedPaused[group.id] ? "▴" : "▾"}</span>
                    </button>
                  </div>
                )}
                {showPausedInline && pausedIdle.length > 0 && <div className="key-tag-grid key-tag-grid--paused">{pausedIdle.map(renderRow)}</div>}
              </>}
            </div>
          </section>;
        })}
      </div>
    )}
    {editing && <KeyEditor key={"mode" in editing ? `new-${editing.provider}` : editing.id} value={"mode" in editing ? null : editing} defaultProvider={"mode" in editing ? editing.provider : undefined} request={request} Dialog={Dialog} close={() => setEditing(null)} saved={() => { setEditing(null); changed(); notify("Key配置已保存。"); }}/ >}
    {details && <LeaseDetails value={keys.find(key => key.id === details.id) ?? details} revision={revision} request={request} Dialog={Dialog} close={() => setDetails(null)} release={lease => setConfirmation({ title: "释放占用并强制下线", text: `确认释放账号 ${lease.username}？在线客户端下次校验会退出；失联客户端仍可能继续调用上游服务，不能据此保证实际使用人数。`, path: `keys/${details.id}`, body: { action: "release", accountId: lease.accountId } })}/>}
    {confirmation && <Dialog title={confirmation.title} close={() => { if (!busy) setConfirmation(null); }}><p>{confirmation.text}</p><div className="actions"><button disabled={busy} onClick={() => setConfirmation(null)}>取消</button><button className="danger" disabled={busy} onClick={() => void confirm()}>{busy ? "处理中…" : "确认"}</button></div></Dialog>}
  </section>;
}

function KeyEditor({ value, defaultProvider, request, Dialog, close, saved }: { value: Key | null; defaultProvider?: ProviderRoute; request: Request; Dialog: Dialog; close: () => void; saved: () => void }) {
  const [name, setName] = useState(value?.name ?? ""), [provider, setProvider] = useState<ProviderRoute>(value?.provider ?? defaultProvider ?? "alibaba"), [apiKey, setApiKey] = useState(""), [workspaceId, setWorkspaceId] = useState("");
  const maxCapacity = provider === "google" ? 3 : 5;
  const [capacity, setCapacity] = useState(value?.capacity ?? maxCapacity), [enabled, setEnabled] = useState(value?.enabled ?? true), [priority, setPriority] = useState(value?.priority ?? 0);
  const [replace, setReplace] = useState(!value), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { const clear = () => { setApiKey(""); setWorkspaceId(""); }; window.addEventListener("blur", clear); return () => { window.removeEventListener("blur", clear); }; }, []);
  async function save(event: FormEvent) {
    event.preventDefault(); if (busy) return; setBusy(true); setError("");
    const secret = apiKey, space = workspaceId; setApiKey(""); setWorkspaceId("");
    try { await request(value ? `keys/${value.id}` : "keys", "POST", { ...(value ? { action: "save" } : {}), name, provider, capacity, enabled, priority, ...(replace ? { apiKey: secret.trim(), ...(provider === "alibaba" ? { workspaceId: space.trim() } : {}) } : {}) }); saved(); }
    catch (error) { setError(errorText(error)); } finally { setBusy(false); }
  }
  return <Dialog title={value ? "编辑 Key 配置" : "添加 Key"} close={() => { if (!busy) close(); }}><form onSubmit={event => void save(event)}>
    {value && <CredentialHints value={value}/>}
    <label>名称<input autoFocus required maxLength={80} value={name} onChange={event => setName(event.target.value)} disabled={busy}/></label>
    {!value && <label>模型线路<select value={provider} onChange={event => { const next = event.target.value as ProviderRoute; setProvider(next); setCapacity(next === "google" ? 3 : 5); setApiKey(""); setWorkspaceId(""); }} disabled={busy}><option value="alibaba">阿里云同声传译</option><option value="google">Google 同声传译</option></select></label>}
    <label>占用名额上限（1～{maxCapacity}）<input type="number" required min={1} max={maxCapacity} value={capacity} onChange={event => setCapacity(Number(event.target.value))} disabled={busy}/></label>
    <label>分配优先级（0～999，越大越优先）<input type="number" required min={0} max={999} value={priority} onChange={event => setPriority(Number(event.target.value))} disabled={busy}/></label>
    <label>分配状态<select value={enabled ? "on" : "off"} onChange={event => setEnabled(event.target.value === "on")} disabled={busy}><option value="on">接收新分配</option><option value="off">暂停新分配，保留当前使用</option></select></label>
    {value && <label className="handoff-confirm"><input type="checkbox" checked={replace} onChange={event => { setReplace(event.target.checked); setApiKey(""); setWorkspaceId(""); }} disabled={busy}/>替换凭据，下次登录生效</label>}
    {replace && <><label>API Key<input type="password" autoComplete="off" required maxLength={503} value={apiKey} onChange={event => setApiKey(event.target.value)} disabled={busy}/></label>{provider === "alibaba" && <label>北京业务空间 ID<input type="password" autoComplete="off" required maxLength={63} value={workspaceId} onChange={event => setWorkspaceId(event.target.value)} disabled={busy}/></label>}</>}
    {error && <p className="error" role="alert">{error}</p>}<div className="actions"><button type="button" disabled={busy} onClick={close}>取消</button><button className="primary" disabled={busy}>{busy ? "保存中…" : "保存"}</button></div>
  </form></Dialog>;
}
function LeaseDetails({ value, revision, request, Dialog, close, release }: { value: Key; revision: number; request: Request; Dialog: Dialog; close: () => void; release: (lease: Lease) => void }) {
  const [leases, setLeases] = useState<Lease[]>([]), [error, setError] = useState("");
  useEffect(() => { let active = true; const load = async () => { try { const result = await request<{ leases: Lease[] }>(`keys/${value.id}/leases`); if (active) { setLeases(result.leases); setError(""); } } catch (error) { if (active) setError(errorText(error)); } }; void load(); const timer = setInterval(() => { if (!document.hidden) void load(); }, 30_000); return () => { active = false; clearInterval(timer); }; }, [value.id, request, revision]);
  return <Dialog title={`${value.name} · 占用详情`} close={close}><CredentialHints value={value}/><p>在线 {value.online}，占用 {value.occupied} / {value.capacity}。<span className="help" title="75秒内心跳记为在线。超过30分钟无有效心跳释放名额，恢复后需重新登录；无法擦除离线客户端已领取的Key。" aria-label="在线与占用说明" tabIndex={0}>ⓘ</span></p>{error && <p className="error" role="alert">{error}</p>}<ul className="key-leases">{leases.map(lease => <li key={lease.accountId}><div><strong>{lease.username}{lease.ownerName ? `（${lease.ownerName}）` : ""}</strong><span className="muted">{lease.online ? "在线" : "离线占用"} / 领取版本 {lease.version}</span></div><button className="danger key-remove" onClick={() => release(lease)}>释放并下线</button></li>)}</ul>{leases.length === 0 && !error && <p className="empty">暂无占用账号。</p>}</Dialog>;
}
