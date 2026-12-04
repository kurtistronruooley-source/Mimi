import { useEffect, useState, type FormEvent } from "react";

type ProxyStatus = {
  configured: boolean;
  enabled: boolean;
  version: number;
  subscriptionMask: string;
  regionFilter: string;
  activeNodeCount: number;
  maxUsersPerNode: number;
  occupiedTotal: number;
  bestNodeName: string;
  bestDelayMs: number | null;
  probeMode: "gemini_e2e" | "tcp_fallback" | "none";
  candidateCount: number;
  testedAt: number | null;
  lastError: string;
};
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
const errorText = (error: unknown) => {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || /timeout|aborted/i.test(error.message)) {
      return "节点测速正在后台执行中，请稍候约10秒刷新查看结果。";
    }
    return error.message;
  }
  return "请求未完成，请重试。";
};

export function ProxyConfigurationPanel({ request, notify }: { request: Request; notify: (message: string, failure?: boolean) => void }) {
  const [status, setStatus] = useState<ProxyStatus | null>(null);
  const [url, setUrl] = useState("");
  const [regionFilter, setRegionFilter] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let active = true;
    void request<{ proxy: ProxyStatus }>("proxy")
      .then(result => {
        if (!active) return;
        setStatus(result.proxy);
        setRegionFilter(result.proxy.regionFilter);
        setEnabled(result.proxy.enabled);
      })
      .catch(err => { if (active) setError(errorText(err)); });
    return () => { active = false; };
  }, [request]);

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setError("");
    const nextUrl = url.trim();
    setUrl("");
    try {
      const result = await request<{ proxy: ProxyStatus }>("proxy", "POST", {
        ...(nextUrl ? { subscriptionUrl: nextUrl } : {}),
        enabled,
        regionFilter: regionFilter.trim(),
      });
      setStatus(result.proxy);
      notify("内置代理订阅配置已保存。");
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function refreshNow() {
    if (refreshing) return;
    setRefreshing(true); setError("");
    try {
      const result = await request<{ skipped: boolean; proxy: ProxyStatus }>("proxy/refresh", "POST", {});
      setStatus(result.proxy);
      if (result.skipped) notify("正在测速更新中，请稍候。");
      else if (result.proxy.lastError) notify(`测速失败：${result.proxy.lastError}`, true);
      else notify(`已选出 ${result.proxy.activeNodeCount} 个可用节点，最快：${result.proxy.bestNodeName}（${result.proxy.bestDelayMs ?? "-"}ms）`);
    } catch (err) {
      notify(errorText(err), true);
      setTimeout(() => {
        void request<{ proxy: ProxyStatus }>("proxy")
          .then(r => setStatus(r.proxy))
          .catch(() => {});
      }, 5000);
    } finally {
      setRefreshing(false);
    }
  }

  const probeLabel = status?.probeMode === "gemini_e2e"
    ? "Gemini 端到端实测"
    : status?.probeMode === "tcp_fallback" ? "TCP 延迟兜底" : "未测速";

  return <section className="config-card">
    <div className="config-card__header">
      <div>
        <h2>内置代理节点池（1.3.5+）</h2>
        <p>每 2 小时测速 generativelanguage.googleapis.com:443，保留最快前 20 个美/日节点，仅向 Google 线路账号下发（单节点最多 {status?.maxUsersPerNode ?? 8} 人，健康期间不切换）。</p>
      </div>
      <div className="actions">
        <button type="button" disabled={refreshing || !status?.configured} onClick={() => void refreshNow()}>
          {refreshing ? "测速中…" : "立即拉取并测速"}
        </button>
      </div>
    </div>
    {status && <div className="config-card__status">
      <span className={`status ${status.enabled ? "online" : ""}`}>{status.enabled ? "已启用下发" : "已停用下发"}</span>
      <span>{status.subscriptionMask ? `订阅 ${status.subscriptionMask}` : "尚未配置订阅"}</span>
      {status.activeNodeCount > 0 && <span>活跃池 <strong>{status.activeNodeCount}</strong> 个（已分配 {status.occupiedTotal} / {status.activeNodeCount * status.maxUsersPerNode}）</span>}
      {status.bestNodeName && <span>最快：{status.bestNodeName}（{status.bestDelayMs ?? "-"}ms · {probeLabel}）</span>}
      {status.lastError && <span className="error">最近错误：{status.lastError}</span>}
    </div>}
    {error && <p className="error" role="alert">{error}</p>}
    <form onSubmit={event => void save(event)}>
      <div className="config-card__grid">
        <label>
          Clash 订阅链接{status?.configured ? "（留空保留当前）" : ""}
          <input type="password" autoComplete="off" value={url} onChange={e => setUrl(e.target.value)} placeholder="https://..." disabled={busy} required={!status?.configured} />
        </label>
        <label>
          地区筛选正则（默认美/日）
          <input type="text" value={regionFilter} onChange={e => setRegionFilter(e.target.value)} disabled={busy} />
        </label>
      </div>
      <div className="config-card__footer">
        <label className="handoff-confirm">
          <input type="checkbox" checked={enabled} onChange={e => setEnabled(e.target.checked)} disabled={busy} />
          仅向 Google 线路的 1.3.5+ 客户端下发代理节点（阿里云账号直连，不占用节点名额）
        </label>
        <div className="actions">
          <button className="primary" disabled={busy}>{busy ? "保存中…" : "保存代理配置"}</button>
        </div>
      </div>
    </form>
  </section>;
}
