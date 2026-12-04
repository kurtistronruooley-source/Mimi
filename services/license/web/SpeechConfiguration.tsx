import { useEffect, useState } from "react";
type Status = { configured: boolean; region: string; version: number; keyMask: string };
export function SpeechConfigurationPanel({ request }: { request: <T>(path: string, method?: string, body?: unknown) => Promise<T> }) {
  const [status, setStatus] = useState<Status | null>(null), [key, setKey] = useState(""), [region, setRegion] = useState("eastus2");
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  useEffect(() => { let current = true; void request<Status>("speech").then(s => { if (current) { setStatus(s); setRegion(s.region || "eastus2"); } }).catch(() => { if (current) setMessage("朗读配置读取失败，请刷新页面重试。"); }); return () => { current = false; }; }, [request]);
  useEffect(() => { const clear = () => setKey(""); window.addEventListener("blur", clear); return () => { window.removeEventListener("blur", clear); }; }, []);
  async function save() {
    if (busy) return; setBusy(true); setMessage(""); const value = key; setKey("");
    try { setStatus(await request<Status>("speech", "POST", { key: value, region })); setMessage("已保存，新登录的1.2.6客户端会领取本版本配置。"); }
    catch { setMessage("保存失败，请检查32～128位微软 Speech Key、区域和网络后重试。"); } finally { setBusy(false); }
  }
  return <section className="config-card">
    <div className="config-card__header">
      <div>
        <h2>字幕朗读 · 微软官方语音</h2>
        <p>{status?.configured ? `${status.keyMask} · ${status.region} · 版本 ${status.version}` : "尚未配置"}</p>
      </div>
    </div>
    <form onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="config-card__grid">
        <label>Azure Speech 区域<input required pattern="[a-z0-9]{2,32}" value={region} onChange={e => setRegion(e.target.value)} disabled={busy}/></label>
        <label>替换 Key<input type="password" autoComplete="off" required pattern="[A-Za-z0-9]{32,128}" value={key} onChange={e => setKey(e.target.value.replace(/\s/g, ""))} disabled={busy}/></label>
      </div>
      <div className="config-card__footer">
        <span className="muted" role="status">{message}</span>
        <div className="actions"><button disabled={busy}>{busy ? "保存中…" : "保存朗读配置"}</button></div>
      </div>
    </form>
  </section>;
}
