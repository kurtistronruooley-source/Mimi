import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
type Cycle = { id: string; name: string; startedAt: number; endedAt: number | null; rateCents: number; usedMs: number; amountCents: number };
type Billing = { mode: "daily" | "billing"; revision: number; nextRateCents: number; cycles: Cycle[]; changes: { at: number; action: string }[] };
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Dialog = ComponentType<{ title: string; close: () => void; children: ReactNode }>;
const date = (v: number) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false }).format(v);
const duration = (v: number) => { const s = Math.floor(v / 1000); return `${Math.floor(s / 3600)}小时${Math.floor(s / 60) % 60}分${s % 60}秒`; };
const money = (v: number) => `¥${(v / 100).toFixed(2)}`;
export function BillingPanel({ accountId, accountName, request, Dialog, notify, changed }: { accountId: string; accountName: string; request: Request; Dialog: Dialog; notify: (message: string, failure?: boolean) => void; changed: () => void }) {
  const [data, setData] = useState<Billing | null>(null), [error, setError] = useState("");
  const [editing, setEditing] = useState(false), [mode, setMode] = useState("daily"), [rate, setRate] = useState("2.00"), [name, setName] = useState("");
  const [confirmation, setConfirmation] = useState<Record<string, unknown> | null>(null), [busy, setBusy] = useState(false);
  const alive = useRef(true), refresh = useRef<() => void>(() => {});
  useEffect(() => {
    alive.current = true; let active = true, pending = false;
    const load = async () => {
      if (pending) return; pending = true;
      try { const v = await request<Billing>(`accounts/${accountId}/billing`); if (active) { setData(v); setError(""); } }
      catch (e) { if (active) setError(e instanceof Error ? e.message : "计费信息读取失败，请重试。"); }
      finally { pending = false; }
    };
    refresh.current = () => { void load(); }; void load();
    const timer = setInterval(() => { if (!document.hidden) void load(); },30_000);
    return () => { active = false; alive.current = false; refresh.current = () => {}; clearInterval(timer); };
  },[accountId,request]);
  const current = data?.cycles.find(c => c.endedAt === null);
  function confirm(action: "configure" | "reset") {
    if (!data || busy) return;
    if (!/^\d{1,7}(\.\d{1,2})?$/.test(rate)) { setError("请输入有效的人民币小时单价，最多两位小数。"); return; }
    const [whole, fraction = ""] = rate.split("."); const rateCents = Number(whole) * 100 + Number(fraction.padEnd(2,"0"));
    if (rateCents > 100_000_000) { setError("单价不能超过每小时100万元。"); return; }
    setError(""); setConfirmation({ action, mode: action === "reset" ? "billing" : mode, rateCents, name, expectedRevision: data.revision, operationId: crypto.randomUUID(), confirm: true });
  }
  async function save() {
    if (!confirmation || busy) return; setBusy(true); setError("");
    try {
      const v = await request<Billing>(`accounts/${accountId}/billing`,"POST",confirmation);
      if (!alive.current) return;
      setData(v); setEditing(false); setConfirmation(null); changed(); notify("计费设置已更新，历史已保留。");
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : "保存失败，请重试。"); }
    finally { if (alive.current) setBusy(false); }
  }
  return <section className="billing-panel" aria-label="周期计费">
    <div className="history-heading"><h3>计时与计费 <span className="help" tabIndex={0} title="静音计时，暂停或停止不计；双源只计一份。按实际时长折算，不是阿里云账单。旧客户端需先停止并升级重新登录。" aria-label="计费规则说明">ⓘ</span></h3><div className="actions"><button onClick={() => refresh.current()} disabled={busy}>刷新</button><button disabled={!data || busy} onClick={() => { setMode(data!.mode); setRate((data!.nextRateCents / 100).toFixed(2)); setName(""); setEditing(true); }}>设置模式与单价</button></div></div>
    {error && !editing && <p className="error" role="alert">{error} <button onClick={() => refresh.current()}>重试读取</button></p>}
    {!data ? <p role="status">正在读取计费信息…</p> : <>
      <dl className="billing-summary"><div><dt>账号模式</dt><dd>{data.mode === "billing" ? "周期计费（无每日上限）" : "每日额度"}</dd></div>
        {current && <><div><dt>当前周期</dt><dd>{current.name || "未命名周期"} · {date(current.startedAt)} 起</dd></div><div><dt>本期累计</dt><dd>{duration(current.usedMs)}</dd></div><div><dt>本期单价 / 预计费用</dt><dd>{money(current.rateCents)}/小时 · {money(current.amountCents)}</dd></div></>}
        <div><dt>下期单价</dt><dd>{money(data.nextRateCents)}/小时</dd></div></dl>
      <p role="status">待同步核对 · 离线补报可能修正当前及历史金额</p>
      <details><summary>历史周期（最近100期）</summary><div className="table-scroll"><table><thead><tr><th>周期</th><th>时间（北京）</th><th>累计用时</th><th>单价/小时</th><th>预计费用</th></tr></thead><tbody>{data.cycles.filter(c => c.endedAt !== null).map(c => <tr key={c.id}><td>{c.name || "未命名"}</td><td>{date(c.startedAt)} 至 {date(c.endedAt!)}</td><td>{duration(c.usedMs)}</td><td>{money(c.rateCents)}</td><td>{money(c.amountCents)}</td></tr>)}</tbody></table></div></details>
      <details><summary>计费操作与补报记录</summary><ol className="events">{data.changes.map((c,i) => <li key={`${c.at}-${i}`}><time>{date(c.at)}</time><span>{({ configure: "修改模式 / 下期单价", reset: "归档并开启新周期", late_report: "离线补报修正历史周期" } as Record<string,string>)[c.action] ?? c.action}</span></li>)}</ol></details>
    </>}
    {editing && !confirmation && <Dialog title="计费设置" close={() => setEditing(false)}><form onSubmit={e => { e.preventDefault(); confirm("configure"); }}>
      <label>账号模式<select value={mode} onChange={e => setMode(e.target.value)}><option value="daily">每日额度</option><option value="billing">周期计费</option></select></label>
      <label>{current ? "下期单价（人民币/小时）" : "单价（人民币/小时）"}<input inputMode="decimal" required value={rate} onChange={e => setRate(e.target.value)}/></label>
      <label>新周期名称<input maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="例如：11月第1期"/></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button type="button" onClick={() => setEditing(false)}>取消</button>{current && mode === "billing" && <button type="button" className="danger-text" onClick={() => confirm("reset")}>归档并新开一期…</button>}<button className="primary">确认设置…</button></div>
    </form></Dialog>}
    {confirmation && <Dialog title={confirmation.action === "reset" ? "再次确认重置计费" : "确认修改计费设置"} close={() => { if (!busy) setConfirmation(null); }}>
      <p>账号：{accountName}</p>
      <p>本期已用 {duration(current?.usedMs ?? 0)}，预计 {money(current?.amountCents ?? 0)}。</p>
      <p>{confirmation.action === "reset" ? "确认后归档旧期，并从服务器确认时刻开启新期；不删除历史、不标记付款。" : `模式：${confirmation.mode === "billing" ? "周期计费" : "每日额度"}；${current ? "下期" : "本期"}单价：${money(Number(confirmation.rateCents))}/小时。切换模式会归档当前周期。`}</p>
      <p>离线未报用时可能稍后补入旧期，金额仍可能变化。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button disabled={busy} onClick={() => setConfirmation(null)}>取消</button><button className="primary" disabled={busy} onClick={() => void save()}>{busy ? "处理中…" : "确认执行"}</button></div>
    </Dialog>}
  </section>;
}
