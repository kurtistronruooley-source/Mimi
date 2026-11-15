import { useCallback, useEffect, useState } from "react";

type Requester = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Props = { request: Requester; notify: (message: string, failure?: boolean) => void };
const labels: Record<string, string> = {
  daily_quota_exhausted: "每日额度已用完",
  account_expired: "账号已到期",
  account_disabled: "账号已停用",
  session_taken_over: "账号被其他设备接管",
  invalid_session: "登录已失效",
  key_capacity_exhausted: "翻译 Key 名额已满",
  authorization_unavailable: "授权服务暂时不可用",
  update_required: "客户端版本过低",
};

export function AuthorizationMessagesPanel({ request, notify }: Props) {
  const [messages, setMessages] = useState<Record<string, string>>({});
  const [codes, setCodes] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const load = useCallback(async () => {
    try {
      const data = await request<{ messages: Record<string, string>; codes: string[] }>("authorization-messages");
      setMessages(data.messages); setCodes(data.codes); setError("");
    } catch (reason) { setError(reason instanceof Error ? reason.message : "加载授权提示失败。"); }
  }, [request]);
  useEffect(() => { void load(); }, [load]);
  async function save() {
    if (busy) return; setBusy(true); setError("");
    try { await request("authorization-messages", "POST", { messages }); notify("授权提示文案已保存，客户端下次授权同步时生效。"); }
    catch (reason) { setError(reason instanceof Error ? reason.message : "保存授权提示失败。"); }
    finally { setBusy(false); }
  }
  return <section className="auth-message-page">
    <div className="page-heading"><div><h1>授权提示文案</h1><p className="muted">修改后不需要重新打包客户端；已登录客户端约30秒内同步。</p></div><div className="actions"><button onClick={() => void load()} disabled={busy}>刷新</button><button className="primary" onClick={() => void save()} disabled={busy || codes.length === 0}>{busy ? "保存中…" : "保存文案"}</button></div></div>
    {error && <p className="error" role="alert">{error}</p>}
    <div className="auth-message-list">{codes.map(code => <label key={code}><span>{labels[code] ?? code}</span><textarea maxLength={300} rows={2} value={messages[code] ?? ""} onChange={event => setMessages(previous => ({ ...previous, [code]: event.target.value }))} disabled={busy}/></label>)}</div>
  </section>;
}
