import { useAuthorization } from "../../lib/authorization";
import { formatBillingDuration, formatQuotaDuration } from "../../lib/quotaDuration";

export function QuotaStatus({ compact = false }: { compact?: boolean }) {
  const auth = useAuthorization(), quota = auth?.quota;
  const billing = auth?.billing;
  if (billing?.mode === "billing") {
    if (compact) return null;
    const period = billing.period;
    return <section className="account-quota" aria-label="周期使用时长">
      <div className="account-quota-heading"><h3>本期累计使用时长 <strong>{formatBillingDuration(period?.usedMs ?? 0)}</strong></h3></div>
      <p>{period?.name || "当前周期"} · 开始于 {period ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false }).format(period.startedAt) : "—"}</p>
      <span role="status">{auth?.connection === "offline" ? "离线计时中，联网后同步" : billing.pending ? "本机用时已累计，等待同步" : "已同步"}</span>
      <span className="account-quota-rule">静音计时，暂停或停止不计时 · 周期由管理员重置</span>
      {quota?.notification && <div className="account-notice" role="status"><strong>账号通知</strong><p>{quota.notification}</p></div>}
      {billing.storageError && <p className="account-error" role="alert">计时记录无法保存或待同步记录已满，已停止翻译。请检查磁盘并联网同步后重试。</p>}
    </section>;
  }
  if (!quota) return null;
  if (compact) return <span className="quota-compact" title={`每日额度 ${quota.limitMs / 60000} 分钟，北京时间零点重置`}>今日剩余 {formatQuotaDuration(quota.remainingMs)}</span>;
  return <section className="account-quota" aria-label="每日翻译额度">
    <div className="account-quota-heading"><h3>今日剩余 <strong>{formatQuotaDuration(quota.remainingMs)}</strong></h3><span>每日 {quota.limitMs / 60000} 分钟</span></div>
    {quota.notice && <p>{quota.notice}</p>}
    <span className="account-quota-rule">北京时间零点重置 · 静音计时，暂停或停止不计时</span>
    {quota.notification && <div className="account-notice" role="status"><strong>账号通知</strong><p>{quota.notification}</p></div>}
    {quota.remainingMs === 0 && <p className="account-error" role="status">今日时长已用完，请等待零点重置或联系管理员调整额度。</p>}
    {quota.storageError && <p className="account-error" role="alert">用时记录保存失败，已停止翻译。请检查磁盘权限和可用空间。</p>}
  </section>;
}
