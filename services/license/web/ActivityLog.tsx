import { useEffect, useMemo, useState, type ComponentType, type FormEvent, type ReactNode } from "react";
import { pageItems } from "./accountPagination";

type Event = { seq: number; at: number; actorName: string; actorRole: string; attemptedName: string; targetName: string; action: string; category: string; status: number; reason: string; ip: string; durationMs: number; version: string; detail: string; method: string; route: string };
type Page = {
  events: Event[];
  nextBefore: number | null;
  page: number;
  totalPages: number;
  total: number;
  overallTotal: number;
  redundantCount: number;
  availableActions: string[];
  pageSize: number;
  writable: boolean;
  retentionDays: number;
  maxRows: number;
};
type Request = <T>(path: string, method?: string, body?: unknown) => Promise<T>;
type Dialog = ComponentType<{ title: string; close: () => void; children: ReactNode }>;
const labels: Record<string, string> = {
  admin_cockpit: "查看使用驾驶舱", admin_cockpit_ips: "查看账号 IP 统计",
  client_login: "客户端登录", client_takeover: "登录接管", client_logout: "客户端退出登录", client_password: "客户端修改密码",
  client_heartbeat: "授权心跳（历史／异常）", client_state_changed: "状态变化", client_translation_started: "开始翻译", client_translation_stopped: "结束翻译",
  key_idle_released: "离线超时释放名额", key_auto_disabled: "Key 额度异常自动停用", key_quota_evicted: "Key 异常强制下线重登",
  client_update_check: "检查客户端更新", client_download: "下载安装包",
  admin_setup: "初始化管理员", admin_login: "管理员登录", admin_logout: "管理员退出", admin_session: "读取管理员状态",
  admin_accounts: "查看账号列表", admin_account_create: "创建账号", admin_account_delete: "删除学员账号", admin_account_history: "查看账号历史",
  admin_account_ownerName: "修改所属姓名", admin_account_providerRoute: "修改模型线路", admin_account_forceUpdate: "修改强制更新状态",
  admin_account_expiry: "修改到期时间", admin_account_disable: "停用账号", admin_account_quota: "修改每日额度与通知",
  admin_account_enable: "启用账号", admin_account_resetPassword: "重置账号密码", admin_account_revoke: "强制账号下线",
  admin_billing: "账单与计费管理", admin_speech_configuration: "语音朗读配置", admin_authorization_messages: "授权提示配置",
  admin_proxy: "配置内置代理订阅", admin_proxy_refresh: "测速并更新内置代理节点",
  admin_keys: "查看 Key 池", admin_key_check: "检测 Key 池额度", admin_key_create: "添加 Key 配置", admin_key_save: "修改 Key 配置", admin_key_delete: "删除 Key 配置",
  admin_key_release: "释放 Key 占用", admin_key_leases: "查看 Key 占用", admin_releases: "查看客户端版本",
  admin_release_upload: "上传安装包", admin_release_replace: "覆盖同版本安装包", admin_update_policy: "修改更新策略",
  admin_logs: "查看操作日志", admin_logs_cleanup: "清理冗余日志", api_unknown: "未匹配的 API 请求",
  admin_account: "账号操作请求", admin_key: "Key 操作请求",
  service_started: "授权服务启动", service_stopped: "授权服务正常停止",
};
const reasons: Record<string, string> = { invalid_credentials: "账号或密码错误", rate_limited: "请求限流", takeover_required: "等待确认接管", takeover_expired: "接管凭据过期", account_expired: "账号到期", account_disabled: "账号停用", invalid_session: "登录状态无效", session_taken_over: "登录被接管", password_changed: "密码已变更", admin_login_required: "管理员登录失效", invalid_origin: "来源校验失败", csrf_failed: "请求防伪校验失败", update_required: "需要更新客户端", request_failed: "请求处理失败", key_capacity_exhausted: "Key 名额已满", key_store_unavailable: "凭据库不可用" };
const date = (at: number) => Number.isFinite(new Date(at).getTime()) ? new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "short", timeStyle: "medium", hour12: false }).format(at) : "无效时间";
const asUtc = (value: string) => value ? new Date(`${value}:00+08:00`).getTime() : undefined;
const isIpInferred = (event: Event) => {
  if (!event.detail) return false;
  try { return JSON.parse(event.detail)?.ipInferred === true; } catch { return false; }
};
const actor = (event: Event) => event.actorName ? (isIpInferred(event) ? `${event.actorName}（按 IP 关联）` : event.actorName) : (event.attemptedName ? `${event.attemptedName}（尝试登录）` : "未识别账号");
const targetLabel = (event: Event) => event.targetName || (event.action === "client_download" && event.version ? `v${event.version}` : "—");
const result = (event: Event) => event.status < 400 ? "成功" : reasons[event.reason] ?? "未成功";

export function ActivityLogPanel({ request, Dialog, notify = () => {} }: { request: Request; Dialog: Dialog; notify?: (message: string, failure?: boolean) => void }) {
  const [search, setSearch] = useState(""), [category, setCategory] = useState(""), [actionType, setActionType] = useState(""), [outcome, setOutcome] = useState("");
  const [from, setFrom] = useState(""), [to, setTo] = useState(""), [query, setQuery] = useState(""), [appliedAction, setAppliedAction] = useState("");
  const [pageNumber, setPageNumber] = useState(1), [jumpInput, setJumpInput] = useState(""), [revision, setRevision] = useState(0);
  const [loaded, setLoaded] = useState<{ key: string; revision: number; page: Page } | null>(null), [pending, setPending] = useState(false), [error, setError] = useState("");
  const [selected, setSelected] = useState<Event | null>(null), [automatic, setAutomatic] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false), [cleanupMode, setCleanupMode] = useState<"redundant" | "action">("redundant"), [cleanupBusy, setCleanupBusy] = useState(false), [cleanupError, setCleanupError] = useState("");
  const key = query ? `${query}&page=${pageNumber}` : `page=${pageNumber}`;
  const page = loaded?.page ?? null;
  const totalPages = Math.max(1, page?.totalPages ?? 1);
  const currentPage = Math.min(pageNumber, totalPages);
  const busy = pending || !error && (loaded?.key !== key || loaded?.revision !== revision);

  useEffect(() => {
    let active = true;
    const load = async () => {
      await Promise.resolve(); if (!active) return;
      setPending(true); setError("");
      try {
        const data = await request<Page>(`logs?${key}`);
        if (active) {
          setLoaded({ key, revision, page: data });
          if (data.page && data.page !== pageNumber) setPageNumber(data.page);
        }
      }
      catch (error) { if (active) setError(error instanceof Error ? error.message : "日志读取失败，请重试。"); }
      finally { if (active) setPending(false); }
    };
    void load();
    return () => { active = false; };
  }, [request, key, revision, pageNumber]);

  useEffect(() => {
    if (!automatic || pageNumber !== 1 || selected || cleanupOpen) return;
    const timer = setInterval(() => { if (!document.hidden) setRevision(value => value + 1); }, 30_000);
    return () => clearInterval(timer);
  }, [automatic, pageNumber, selected, cleanupOpen]);

  const actionOptions = useMemo(() => {
    const seen = new Set<string>(page?.availableActions ?? []);
    if (actionType) seen.add(actionType);
    return [...seen].sort((a, b) => (labels[a] ?? a).localeCompare(labels[b] ?? b, "zh-CN"));
  }, [page?.availableActions, actionType]);

  const current = page && loaded?.key === key;

  function apply() {
    const start = asUtc(from), end = asUtc(to);
    if (start !== undefined && !Number.isFinite(start) || end !== undefined && !Number.isFinite(end) || start !== undefined && end !== undefined && start > end) { setError("请选择有效时间范围，开始时间不能晚于结束时间。"); return; }
    const params = new URLSearchParams({ search: search.trim(), category, action: actionType, result: outcome });
    if (start !== undefined) params.set("from", String(start));
    if (end !== undefined) params.set("to", String(end + 59_999));
    setAppliedAction(actionType);
    setQuery(params.toString()); setPageNumber(1); setJumpInput(""); setRevision(value => value + 1);
  }

  function goToPage(target: number) {
    const clamped = Math.min(totalPages, Math.max(1, Math.trunc(target) || 1));
    setPageNumber(clamped);
    setJumpInput("");
  }

  function handleJump(event: FormEvent) {
    event.preventDefault();
    const target = Number(jumpInput.trim());
    if (!Number.isInteger(target) || target < 1) return;
    goToPage(target);
  }

  function openCleanup() {
    setCleanupError("");
    setCleanupMode(appliedAction ? "action" : "redundant");
    setCleanupOpen(true);
  }

  async function runCleanup() {
    if (cleanupBusy) return;
    setCleanupBusy(true); setCleanupError("");
    try {
      const payload = cleanupMode === "action" && appliedAction
        ? { mode: "action", action: appliedAction }
        : { mode: "redundant" };
      const res = await request<{ ok: boolean; deleted: number }>("logs/cleanup", "POST", payload);
      setCleanupOpen(false);
      if (cleanupMode === "action" && appliedAction) {
        setActionType("");
        setAppliedAction("");
        const params = new URLSearchParams({ search: search.trim(), category, action: "", result: outcome });
        const start = asUtc(from), end = asUtc(to);
        if (start !== undefined) params.set("from", String(start));
        if (end !== undefined) params.set("to", String(end + 59_999));
        setQuery(params.toString());
      }
      setPageNumber(1);
      setRevision(value => value + 1);
      notify(`已清理 ${res.deleted.toLocaleString("zh-CN")} 条日志。`);
    } catch (error) {
      setCleanupError(error instanceof Error ? error.message : "日志清理失败，请重试。");
    } finally {
      setCleanupBusy(false);
    }
  }

  const redundantCount = page?.redundantCount ?? 0;
  const visiblePages = pageItems(currentPage, totalPages);

  return <section className="activity-page">
    <div className="page-heading">
      <h1>操作日志 <span className="help" tabIndex={0} aria-label="日志范围与保留规则" title="记录服务收到的关键操作与异常，常规只读轮询（如自动查看 Key 池、账号列表）不再写入重复日志。保留90天、最多20万条；不记录密码、Key、令牌、音频或字幕。">ⓘ</span></h1>
      <div className="actions">
        <button type="button" className="danger-text" disabled={busy || (redundantCount === 0 && !appliedAction)} onClick={openCleanup}>
          {redundantCount > 0 ? `清理冗余日志（${redundantCount.toLocaleString("zh-CN")}）` : "清理日志"}
        </button>
        <label className="log-auto"><input type="checkbox" checked={automatic} onChange={event => setAutomatic(event.target.checked)}/>每30秒刷新首页</label>
        <button disabled={busy} onClick={() => { setPageNumber(1); setRevision(value => value + 1); }}>刷新最新</button>
      </div>
    </div>
    <form className="toolbar log-filters" onSubmit={event => { event.preventDefault(); apply(); }}>
      <label className="search">账号或 IP<input type="search" maxLength={80} value={search} onChange={event => setSearch(event.target.value)} placeholder="操作人 / 目标账号 / IP"/></label>
      <label>分类<select value={category} onChange={event => setCategory(event.target.value)}><option value="">全部</option><option value="client">客户端上报与授权</option><option value="admin">管理员操作</option><option value="read">后台查询</option><option value="system">服务运行</option></select></label>
      <label>日志类型<select value={actionType} onChange={event => setActionType(event.target.value)}><option value="">全部类型</option>{actionOptions.map(action => <option key={action} value={action}>{labels[action] ?? action}</option>)}</select></label>
      <label>结果<select value={outcome} onChange={event => setOutcome(event.target.value)}><option value="">全部</option><option value="success">成功</option><option value="failure">未成功／需处理</option></select></label>
      <label>开始时间（北京）<input type="datetime-local" value={from} onChange={event => setFrom(event.target.value)}/></label>
      <label>结束时间（北京）<input type="datetime-local" value={to} onChange={event => setTo(event.target.value)}/></label>
      <button className="primary" disabled={busy}>查询</button>
    </form>
    {page && !page.writable && <p className="error" role="alert">日志写入异常，部分操作可能未记录。请检查数据库权限和磁盘空间。</p>}
    <div className="log-feedback" role="status">{error ? <><span className="error">{error}</span> <button disabled={busy} onClick={() => setRevision(value => value + 1)}>重试</button></> : busy ? "正在读取日志…" : `第 ${currentPage} / ${totalPages} 页 · 每页 ${page?.pageSize ?? 20} 条`}</div>
    {page && <p className="muted log-count" aria-label="日志总数统计" title="本次查询的统计快照；新操作产生后，刷新可更新总数。">全部日志 {page.overallTotal.toLocaleString("zh-CN")} 条 · 筛选结果 {page.total.toLocaleString("zh-CN")} 条</p>}
    <div className="table-scroll activity-table" aria-busy={busy}><table><thead><tr><th>时间（北京）</th><th>操作账号</th><th>操作</th><th>操作对象</th><th>结果</th><th>IP</th><th>详情</th></tr></thead><tbody>{current && page.events.map(event => <tr key={event.seq}><td>{date(event.at)}</td><td>{actor(event)}</td><td>{labels[event.action] ?? "其他服务操作"}</td><td>{targetLabel(event)}</td><td className={event.status >= 400 ? "danger-text" : ""}>{result(event)}</td><td>{event.ip}</td><td><button onClick={() => setSelected(event)}>查看</button></td></tr>)}</tbody></table>{current && !page.events.length && <p className="empty">没有符合条件的日志。</p>}</div>
    <nav className="log-pagination" aria-label="日志分页">
      <div className="actions log-page-buttons">
        <button type="button" disabled={busy || currentPage <= 1} onClick={() => goToPage(currentPage - 1)}>上一页</button>
        {visiblePages.map((item, idx) => item === "ellipsis"
          ? <span key={`e-${idx}`} className="log-page-ellipsis" aria-hidden="true">…</span>
          : <button key={item} type="button" className={item === currentPage ? "primary" : ""} aria-current={item === currentPage ? "page" : undefined} disabled={busy} onClick={() => goToPage(item)}>{item}</button>)}
        <button type="button" disabled={busy || !current || currentPage >= totalPages} onClick={() => goToPage(currentPage + 1)}>下一页</button>
      </div>
      {totalPages > 1 && <form className="log-page-jump" onSubmit={handleJump}>
        <span>第 {currentPage} / {totalPages} 页</span>
        <label><span>跳至</span><input type="number" min={1} max={totalPages} step={1} inputMode="numeric" aria-label="跳转页码" placeholder={String(currentPage)} value={jumpInput} onChange={event => setJumpInput(event.target.value)} disabled={busy}/><span>页</span></label>
        <button type="submit" disabled={busy || !jumpInput.trim()}>跳转</button>
      </form>}
    </nav>
    {selected && <Dialog title="操作日志详情" close={() => setSelected(null)}><dl className="log-detail"><div><dt>时间（北京）</dt><dd>{date(selected.at)}</dd></div><div><dt>操作人</dt><dd>{actor(selected)}{selected.actorRole ? `（${{ admin: "管理员", student: "学员", service: "服务" }[selected.actorRole] ?? "未知"}）` : ""}</dd></div><div><dt>操作</dt><dd>{labels[selected.action] ?? "其他服务操作"}</dd></div><div><dt>操作对象</dt><dd>{targetLabel(selected)}</dd></div><div><dt>结果</dt><dd>{result(selected)} · HTTP {selected.status}</dd></div><div><dt>来源 IP</dt><dd>{selected.ip}</dd></div><div><dt>处理耗时</dt><dd>{selected.durationMs} ms</dd></div><div><dt>客户端版本</dt><dd>{selected.version || "未上报"}</dd></div>{selected.route && <div><dt>请求接口</dt><dd>{selected.method} {selected.route}</dd></div>}{selected.detail && <LogMetadata detail={selected.detail}/>}</dl></Dialog>}
    {cleanupOpen && <Dialog title="清理冗余日志" close={() => { if (!cleanupBusy) setCleanupOpen(false); }}>
      <p>后台已停止记录成功的只读轮询请求（如每 30 秒自动查看 Key 池、账号列表、使用驾驶舱等）。你可以清理已存在的历史冗余记录，不影响登录、翻译、账号增删改及异常报错日志。</p>
      <div className="log-cleanup-options">
        <label className="handoff-confirm"><input type="radio" name="cleanupMode" checked={cleanupMode === "redundant"} onChange={() => setCleanupMode("redundant")} disabled={cleanupBusy}/>清理全部冗余只读与历史更新检查日志（当前 {redundantCount.toLocaleString("zh-CN")} 条）</label>
        {appliedAction && <label className="handoff-confirm"><input type="radio" name="cleanupMode" checked={cleanupMode === "action"} onChange={() => setCleanupMode("action")} disabled={cleanupBusy}/>仅清理当前筛选类型「{labels[appliedAction] ?? appliedAction}」（全部该类型日志）</label>}
      </div>
      {cleanupError && <p className="error" role="alert">{cleanupError}</p>}
      <div className="actions">
        <button type="button" disabled={cleanupBusy} onClick={() => setCleanupOpen(false)}>取消</button>
        <button type="button" className="danger" disabled={cleanupBusy || (cleanupMode === "redundant" && redundantCount === 0)} onClick={() => void runCleanup()}>{cleanupBusy ? "清理中…" : "确认清理"}</button>
      </div>
    </Dialog>}
  </section>;
}

function LogMetadata({ detail }: { detail: string }) {
  let data: Record<string, unknown>;
  try { data = JSON.parse(detail); if (!data || typeof data !== "object" || Array.isArray(data)) return null; }
  catch { return null; }
  return <>
    {typeof data.audioSources === "string" && <div><dt>心跳音源</dt><dd>{{ none: "未选择", system: "系统声音", microphone: "麦克风", both: "系统声音与麦克风" }[data.audioSources] ?? "未上报"}</dd></div>}
    {typeof data.translating === "boolean" && <div><dt>心跳状态</dt><dd>{data.translating ? "翻译中" : "未翻译"}</dd></div>}
    {typeof data.expiresAt === "number" && <div><dt>新到期时间</dt><dd>{date(data.expiresAt)}</dd></div>}
    {typeof data.latest === "string" && <div><dt>最新版本</dt><dd>{data.latest}</dd></div>}
    {typeof data.minimum === "string" && <div><dt>最低版本</dt><dd>{data.minimum}</dd></div>}
    {typeof data.deleted === "number" && <div><dt>清理条数</dt><dd>{data.deleted.toLocaleString("zh-CN")} 条</dd></div>}
    {data.ipInferred === true && <div><dt>账号识别方式</dt><dd>按同 IP 活跃会话／近期登录记录关联</dd></div>}
  </>;
}
