import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
type Cycle = { id: string; name: string; startedAt: number; endedAt: number | null; rateCents: number; limitMinutes?: number; usedMs: number; remainingMs?: number | null; amountCents: number };
type Billing = { mode: "daily" | "billing"; revision: number; nextRateCents: number; limitMinutes?: number; capStopped?: boolean; cycles: Cycle[]; changes: { at: number; action: string }[] };
type UiMode = "daily" | "billing" | "capped";
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Dialog = ComponentType<{ title: string; close: () => void; children: ReactNode }>;
const date = (v: number) => new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false }).format(v);
const duration = (v: number) => { const s = Math.floor(Math.max(0, v) / 1000); return `${Math.floor(s / 3600)}小时${Math.floor(s / 60) % 60}分${s % 60}秒`; };
const money = (v: number) => `¥${(v / 100).toFixed(2)}`;
const hoursLabel = (minutes: number) => { const h = minutes / 60; return Number.isInteger(h) ? `${h}小时` : `${Number(h.toFixed(2))}小时`; };
const parseRate = (raw: string): number | null => {
  if (!/^\d{1,7}(\.\d{1,2})?$/.test(raw.trim())) return null;
  const [whole, fraction = ""] = raw.trim().split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return cents <= 100_000_000 ? cents : null;
};
export function BillingPanel({ accountId, accountName, request, Dialog, notify, changed }: { accountId: string; accountName: string; request: Request; Dialog: Dialog; notify: (message: string, failure?: boolean) => void; changed: () => void }) {
  const [data, setData] = useState<Billing | null>(null), [error, setError] = useState("");
  const [editing, setEditing] = useState(false), [mode, setMode] = useState<UiMode>("daily"), [currentRate, setCurrentRate] = useState("2.00"), [rate, setRate] = useState("2.00"), [limitHours, setLimitHours] = useState("60"), [name, setName] = useState("");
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
  const activeLimitMinutes = current?.limitMinutes ?? data?.limitMinutes ?? 0;
  function openEditor() {
    if (!data) return;
    const initialMode: UiMode = data.mode === "daily" ? "daily" : (activeLimitMinutes > 0 ? "capped" : "billing");
    setMode(initialMode);
    setCurrentRate(((current?.rateCents ?? data.nextRateCents) / 100).toFixed(2));
    setRate((data.nextRateCents / 100).toFixed(2));
    setLimitHours(activeLimitMinutes > 0 ? String(Number((activeLimitMinutes / 60).toFixed(2))) : "60");
    setName("");
    setError("");
    setEditing(true);
  }
  function confirm(action: "configure" | "reset") {
    if (!data || busy) return;
    const nextRateCents = parseRate(rate);
    if (nextRateCents === null) { setError("请输入有效的人民币小时单价（0～100万元，最多两位小数）。"); return; }
    const serverMode: "daily" | "billing" = action === "reset" ? "billing" : (mode === "daily" ? "daily" : "billing");
    const editCurrent = action === "configure" && Boolean(current) && serverMode === "billing";
    const parsedCurrentRate = editCurrent ? parseRate(currentRate) : undefined;
    if (editCurrent && parsedCurrentRate === null) { setError("请输入有效的当前周期小时单价（0～100万元，最多两位小数）。"); return; }
    let limitMinutes = 0;
    if (serverMode === "billing" && mode === "capped") {
      if (!/^\d{1,5}(\.\d{1,2})?$/.test(limitHours.trim())) { setError("请输入有效的总时长上限（小时，如 60 或 12.5）。"); return; }
      limitMinutes = Math.round(Number(limitHours.trim()) * 60);
      if (limitMinutes < 1 || limitMinutes > 600_000) { setError("总时长上限须在 0.02～10000 小时之间。"); return; }
    }
    setError("");
    setConfirmation({
      action,
      mode: serverMode,
      rateCents: nextRateCents,
      ...(editCurrent ? { currentRateCents: parsedCurrentRate } : {}),
      limitMinutes,
      name,
      expectedRevision: data.revision,
      operationId: crypto.randomUUID(),
      confirm: true,
    });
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
  const modeDisplay = !data ? "" : data.mode === "daily" ? "每日额度" : activeLimitMinutes > 0 ? `总计费周期（上限 ${hoursLabel(activeLimitMinutes)}，到点自动停用）` : "周期计费（无每日上限）";
  return <section className="billing-panel" aria-label="周期计费">
    <div className="history-heading"><h3>计时与计费 <span className="help" tabIndex={0} title="静音计时，暂停或停止不计；双源只计一份。按实际时长折算，不是阿里云账单。总计费周期达到上限后会自动停用账号并下线。" aria-label="计费规则说明">ⓘ</span></h3><div className="actions"><button onClick={() => refresh.current()} disabled={busy}>刷新</button><button disabled={!data || busy} onClick={openEditor}>设置模式与单价</button></div></div>
    {error && !editing && <p className="error" role="alert">{error} <button onClick={() => refresh.current()}>重试读取</button></p>}
    {!data ? <p role="status">正在读取计费信息…</p> : <>
      <dl className="billing-summary"><div><dt>账号模式</dt><dd>{modeDisplay}</dd></div>
        {current && <>
          <div><dt>当前周期</dt><dd>{current.name || "未命名周期"} · {date(current.startedAt)} 起</dd></div>
          <div><dt>本期累计</dt><dd>{duration(current.usedMs)}{activeLimitMinutes > 0 ? ` · 剩余 ${duration(current.remainingMs ?? 0)} / ${hoursLabel(activeLimitMinutes)}` : ""}</dd></div>
          <div><dt>本期单价 / 预计费用</dt><dd>{money(current.rateCents)}/小时 · {money(current.amountCents)}</dd></div>
        </>}
        <div><dt>下期单价</dt><dd>{money(data.nextRateCents)}/小时</dd></div></dl>
      {data.capStopped && <p className="error" role="status">该账号因总计费周期时长已用完而自动停用；提高总时长上限、切换模式或归档新开一期后会自动恢复启用。</p>}
      <p role="status">待同步核对 · 离线补报可能修正当前及历史金额</p>
      <details><summary>历史周期（最近100期）</summary><div className="table-scroll"><table><thead><tr><th>周期</th><th>时间（北京）</th><th>累计用时</th><th>总时长上限</th><th>单价/小时</th><th>预计费用</th></tr></thead><tbody>{data.cycles.filter(c => c.endedAt !== null).map(c => <tr key={c.id}><td>{c.name || "未命名"}</td><td>{date(c.startedAt)} 至 {date(c.endedAt!)}</td><td>{duration(c.usedMs)}</td><td>{(c.limitMinutes ?? 0) > 0 ? hoursLabel(c.limitMinutes!) : "不限"}</td><td>{money(c.rateCents)}</td><td>{money(c.amountCents)}</td></tr>)}</tbody></table></div></details>
      <details><summary>计费操作与补报记录</summary><ol className="events">{data.changes.map((c,i) => <li key={`${c.at}-${i}`}><time>{date(c.at)}</time><span>{({ configure: "修改模式 / 单价 / 上限", reset: "归档并开启新周期", late_report: "离线补报修正历史周期", cap_reached: "达到总时长上限，已自动停用账号" } as Record<string,string>)[c.action] ?? c.action}</span></li>)}</ol></details>
    </>}
    {editing && !confirmation && <Dialog title="计费设置" close={() => setEditing(false)}><form onSubmit={e => { e.preventDefault(); confirm("configure"); }}>
      <label>账号模式<select value={mode} onChange={e => setMode(e.target.value as UiMode)}><option value="daily">每日额度</option><option value="billing">周期计费（不限总时长）</option><option value="capped">总计费周期（到点自动停用）</option></select></label>
      {mode === "capped" && <label>总时长上限（小时，如 60）<input inputMode="decimal" required value={limitHours} onChange={e => setLimitHours(e.target.value)} placeholder="例如：60"/></label>}
      {current && mode !== "daily" ? <>
        <label>当前周期单价（人民币/小时，立即生效）<input inputMode="decimal" required value={currentRate} onChange={e => setCurrentRate(e.target.value)}/></label>
        <label>下期单价（人民币/小时）<input inputMode="decimal" required value={rate} onChange={e => setRate(e.target.value)}/></label>
      </> : (
        <label>单价（人民币/小时）<input inputMode="decimal" required value={rate} onChange={e => setRate(e.target.value)}/></label>
      )}
      <label>新周期名称<input maxLength={80} value={name} onChange={e => setName(e.target.value)} placeholder="例如：11月第1期"/></label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button type="button" onClick={() => setEditing(false)}>取消</button>{current && mode !== "daily" && <button type="button" className="danger-text" onClick={() => confirm("reset")}>归档并新开一期…</button>}<button className="primary">确认设置…</button></div>
    </form></Dialog>}
    {confirmation && <Dialog title={confirmation.action === "reset" ? "再次确认重置计费" : "确认修改计费设置"} close={() => { if (!busy) setConfirmation(null); }}>
      <p>账号：{accountName}</p>
      <p>本期已用 {duration(current?.usedMs ?? 0)}，预计 {money(current?.amountCents ?? 0)}。</p>
      <p>{confirmation.action === "reset"
        ? `确认后归档旧期，并从服务器确认时刻开启新期（单价 ${money(Number(confirmation.rateCents))}/小时${Number(confirmation.limitMinutes) > 0 ? `，总时长上限 ${hoursLabel(Number(confirmation.limitMinutes))}` : "，不限总时长"}）；不删除历史、不标记付款。`
        : `模式：${confirmation.mode === "daily" ? "每日额度" : Number(confirmation.limitMinutes) > 0 ? `总计费周期（上限 ${hoursLabel(Number(confirmation.limitMinutes))}，用满自动停用）` : "周期计费（不限总时长）"}；${confirmation.currentRateCents !== undefined ? `本期单价：${money(Number(confirmation.currentRateCents))}/小时；下期单价：${money(Number(confirmation.rateCents))}/小时。` : `单价：${money(Number(confirmation.rateCents))}/小时。`}修改本期单价不会影响历史已归档周期。`}</p>
      <p>离线未报用时可能稍后补入旧期，金额仍可能变化。</p>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="actions"><button disabled={busy} onClick={() => setConfirmation(null)}>取消</button><button className="primary" disabled={busy} onClick={() => void save()}>{busy ? "处理中…" : "确认执行"}</button></div>
    </Dialog>}
  </section>;
}
