import { useCallback, useEffect, useState, type ComponentType, type ReactNode } from "react";

type Row = { id: string; username: string; ownerName: string; totalSeconds: number; todaySeconds: number; connectedSeconds: number; loginCount: number; todayLogins: number; distinctIps: number; takeoverCount: number; online: number };
type Snapshot = { accounts: Row[]; day: string; serverTime: number };
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Dialog = ComponentType<{ title: string; close: () => void; children: ReactNode }>;
const metrics = { totalSeconds: "累计翻译时长", todaySeconds: "当日翻译时长", connectedSeconds: "累计在线时长", loginCount: "登录次数", todayLogins: "当日登录次数", distinctIps: "不同登录 IP 数", takeoverCount: "接管次数" };
type Metric = keyof typeof metrics;
const duration = (seconds: number) => `${Math.floor(seconds / 3600)}小时${Math.floor(seconds % 3600 / 60)}分${seconds % 60}秒`;
const date = (at: number) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false }).format(at);

export function CockpitPanel({ request, Dialog }: { request: Request; Dialog: Dialog }) {
  const [data, setData] = useState<Snapshot | null>(null), [error, setError] = useState("");
  const [revision, setRevision] = useState(0), [busy, setBusy] = useState(false), [automatic, setAutomatic] = useState(true);
  const [search, setSearch] = useState(""), [metric, setMetric] = useState<Metric>("todaySeconds"), [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Row | null>(null);
  useEffect(() => {
    let active = true;
    setBusy(true);
    request<Snapshot>("cockpit").then(value => { if (active) { setData(value); setError(""); } }).catch(() => { if (active) setError("驾驶舱读取失败，请重试。"); }).finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [request, revision]);
  useEffect(() => {
    if (!automatic || selected) return;
    const timer = setInterval(() => { if (!document.hidden) setRevision(value => value + 1); }, 30_000);
    return () => clearInterval(timer);
  }, [automatic, selected]);
  const rows = (data?.accounts ?? []).filter(row => `${row.username} ${row.ownerName}`.toLowerCase().includes(search.trim().toLowerCase())).sort((a, b) => b[metric] - a[metric] || a.username.localeCompare(b.username, "en"));
  const pages = Math.max(1, Math.ceil(rows.length / 20)), current = Math.min(page, pages);
  const leader = (key: Metric) => [...(data?.accounts ?? [])].sort((a, b) => b[key] - a[key] || a.username.localeCompare(b.username, "en"))[0];
  return <section className="cockpit-page">
    <div className="page-heading"><div><h1>使用驾驶舱</h1><p className="muted">北京时间 {data?.day ?? "—"} · {data?.accounts.length ?? 0} 个账号 · {data?.accounts.filter(row => row.online).length ?? 0} 个在线</p></div><div className="actions"><label className="log-auto"><input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)}/>每30秒刷新</label><button disabled={busy} onClick={() => setRevision(value => value + 1)}>刷新统计</button></div></div>
    <div className="cockpit-leaders">{(["totalSeconds", "todaySeconds", "loginCount", "distinctIps"] as Metric[]).map(key => { const row = leader(key); return <div key={key}><span>{metrics[key]}最多</span><strong>{row && row[key] > 0 ? row.username : "暂无记录"}</strong><span>{row && row[key] > 0 ? key.endsWith("Seconds") ? duration(row[key]) : `${row[key]}${key === "distinctIps" ? " 个 IP" : " 次"}` : "—"}</span></div>; })}</div>
    <p>时长为保留记录累计（最长366天）；登录与 IP 统计最近90天。<span className="help" tabIndex={0} aria-label="统计口径" title="时长沿用服务器心跳观测，离线或未上报时长可能缺失，不是计费账本或云端账单。双音源只计一份时间。登录仅统计成功登录与接管，不含失败尝试；IP变化不代表多人共用。">ⓘ</span></p>
    <div className="toolbar"><label className="search">搜索账号或姓名<input type="search" value={search} onChange={e => { setSearch(e.target.value); setPage(1); }}/></label><label>排行依据<select value={metric} onChange={e => { setMetric(e.target.value as Metric); setPage(1); }}>{Object.entries(metrics).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label><span className="muted" role="status">{busy ? "正在同步…" : data ? `更新于 ${date(data.serverTime)}` : ""}</span></div>
    {error && <p className="error" role="alert">{error} <button disabled={busy} onClick={() => setRevision(value => value + 1)}>重试</button></p>}
    <div className="table-scroll cockpit-table"><table><thead><tr><th>排名／账号</th><th>所属姓名</th><th>当日翻译</th><th>累计翻译</th><th>累计在线</th><th>登录（当日／90天）</th><th>不同 IP／接管</th></tr></thead><tbody>{rows.slice((current - 1) * 20, current * 20).map((row, index) => <tr key={row.id}><td>{(current - 1) * 20 + index + 1}　<button className="account-link" onClick={() => setSelected(row)}>{row.username}</button>{row.online ? <span className="status online" aria-label="在线"/> : null}</td><td>{row.ownerName || "—"}</td><td>{duration(row.todaySeconds)}</td><td>{duration(row.totalSeconds)}</td><td>{duration(row.connectedSeconds)}</td><td>{row.todayLogins} / {row.loginCount}</td><td><button onClick={() => setSelected(row)}>{row.distinctIps} IP</button> / {row.takeoverCount} 次</td></tr>)}</tbody></table>{!rows.length && !busy && <p className="empty">没有符合条件的账号。</p>}</div>
    <nav className="account-pagination" aria-label="驾驶舱分页"><span>共 {rows.length} 个账号 · 每页20条</span><div className="actions"><button disabled={current === 1} onClick={() => setPage(current - 1)}>上一页</button><span>第 {current} / {pages} 页</span><button disabled={current === pages} onClick={() => setPage(current + 1)}>下一页</button></div></nav>
    {selected && <Dialog title={`${selected.username} · 登录 IP 统计`} close={() => setSelected(null)}><IpDetail key={selected.id} row={selected} request={request}/></Dialog>}
  </section>;
}

function IpDetail({ row, request }: { row: Row; request: Request }) {
  const [ips, setIps] = useState<{ ip: string; count: number; firstAt: number; lastAt: number }[] | null>(null), [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const load = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    let active = true;
    request<{ ips: NonNullable<typeof ips> }>(`cockpit/${encodeURIComponent(row.id)}/ips`).then(data => { if (active) { setIps(data.ips); setError(""); } }).catch(() => { if (active) setError("IP统计读取失败，请重试。"); });
    return () => { active = false; };
  }, [request, row.id, revision]);
  return <><p>{row.ownerName || row.username} · 最近90天成功登录 IP，按次数降序，最多显示20个。</p>{error ? <p role="alert" className="error">{error} <button onClick={load}>重试</button></p> : ips ? ips.length ? <ol className="cockpit-ips">{ips.map(ip => <li key={ip.ip}><strong>{ip.ip}　{ip.count} 次</strong><span>首次：{date(ip.firstAt)}</span><span>最近：{date(ip.lastAt)}</span></li>)}</ol> : <p>暂无登录 IP 记录。</p> : <p role="status">正在读取…</p>}</>;
}
