import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Icon } from "../../components/Icon";
import { useStore } from "../../lib/store";
import { isTauri } from "../../lib/ipc";
import { writeClipboardText } from "../../lib/clipboard";
import { subtitleBackgroundColor } from "../../lib/subtitleColor";
import { CLASSROOM_SECTIONS, EMPTY_CLASSROOM, classroomCommand, classroomError, classroomView, listenClassroom, listenClassroomCurrent, reportText, type AnalysisPlan, type Bilingual, type ClassroomLanguage, type ClassroomRequest, type ClassroomView, type Insight } from "../../lib/classroom";
import { SettingsConfirmation } from "../settings/DestructiveConfirmation";
import { SettingsToastRegion } from "../settings/SettingsToast";
import { useSettingsToast } from "../settings/useSettingsToast";
import "./classroom.css";

const date = (value: number | null | undefined) => value ? new Date(value).toLocaleString([], { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }) : "—";
const inputDate = (value: number | null) => value ? new Date(value - new Date(value).getTimezoneOffset() * 60000).toISOString().slice(0, 16) : "";
const parseDate = (value: string) => value ? new Date(value).getTime() : null;
type Modal = "start" | "configure" | "delete" | "export" | "range" | null;

/** Preview input is explicit and never enables provider calls or recording. */
export function ClassroomWindow({ preview }: { preview?: ClassroomView }) {
  const opacity = useStore(s => s.settings.subtitleBackgroundOpacity);
  const sessionStatus = useStore(s => s.session.status.kind);
  const [view, setView] = useState(preview ?? EMPTY_CLASSROOM);
  const [selected, setSelected] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [history, setHistory] = useState(false);
  const [language, setLanguage] = useState<ClassroomLanguage>("both");
  const [student, setStudent] = useState(false);
  const [modal, setModal] = useState<Modal>(null);
  const [plan, setPlan] = useState<AnalysisPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [readError, setReadError] = useState("");
  const [actionError, setActionError] = useState("");
  const [title, setTitle] = useState("");
  const [systemRole, setSystemRole] = useState("student");
  const [micRole, setMicRole] = useState("tutor");
  const [deadline, setDeadline] = useState("");
  const [automatic, setAutomatic] = useState(false);
  const [rearm, setRearm] = useState(false);
  const [from, setFrom] = useState("");
  const [through, setThrough] = useState("");
  const [format, setFormat] = useState<"md" | "txt">("md");
  const [clock, setClock] = useState(() => Date.now());
  const [draftOwner, setDraftOwner] = useState("");
  const mounted = useRef(true);
  const readGeneration = useRef(0);
  const { beginToast, clearToast } = useSettingsToast();
  const lesson = view.current;
  const active = !!lesson && view.activeId === lesson.id;
  const job = view.job.lessonId === lesson?.id ? view.job : null;
  const analyzing = view.job.phase === "analyzing" || view.job.phase === "retrying";
  const streamingSections = job?.phase === "analyzing" ? job.preview ?? [] : [];
  const draftKey = `${lesson?.id ?? ""}/${lesson?.deadline ?? ""}/${lesson?.auto ?? ""}`;
  if (draftOwner !== draftKey) {
    setDraftOwner(draftKey); setDeadline(inputDate(lesson?.deadline ?? null)); setAutomatic(lesson?.auto ?? false);
    setRearm(false); setActionError(""); setFrom(""); setThrough("");
  }
  const refresh = useCallback(async () => {
    if (preview) return;
    const generation = ++readGeneration.current;
    try { const next = await classroomView(selected, page); if (mounted.current && generation === readGeneration.current) { setView(next); setReadError(""); } }
    catch (error) { if (mounted.current && generation === readGeneration.current) setReadError(classroomError(error)); }
  }, [selected, page, preview]);
  useEffect(() => { mounted.current = true; const timer = setInterval(() => setClock(Date.now()), 15000); return () => { mounted.current = false; clearInterval(timer); }; }, []);
  useEffect(()=>{let disposed=false;let off:(()=>void)|undefined;void listenClassroomCurrent(()=>{setSelected(null);setHistory(false);}).then(unlisten=>{if(disposed)unlisten();else off=unlisten;}).catch(()=>{});return()=>{disposed=true;off?.();};},[]);
  useEffect(() => {
    let disposed = false; let off: (() => void) | undefined;
    // Coalesce caption bursts without polling the provider or retaining captions.
    let timer: ReturnType<typeof setTimeout> | undefined;
    void listenClassroom(() => { if (!timer) timer = setTimeout(() => { timer = undefined; void refresh(); }, 250); }).then(unlisten => { if (disposed) unlisten(); else { off = unlisten; void refresh(); } }).catch(() => { if (!disposed) setReadError("无法订阅课堂状态，请重新打开窗口。"); });
    const invalidate = () => { readGeneration.current++; };
    return () => { disposed = true; off?.(); clearTimeout(timer); invalidate(); };
  }, [refresh]);

  const command = async <T,>(request: ClassroomRequest): Promise<T | undefined> => {
    setBusy(true); setActionError("");
    try { if (preview || !isTauri) throw "lesson_ui_only"; const result = await classroomCommand<T>(request); if (mounted.current) await refresh(); return result; }
    catch (error) { if (mounted.current) setActionError(classroomError(error)); return undefined; }
    finally { if (mounted.current) setBusy(false); }
  };
  const prepare = async () => { if (!lesson) return; const result = await command<AnalysisPlan>({ action: "prepare", id: lesson.id, from: parseDate(from), through: parseDate(through) }); if (result) setPlan(result); };
  const exportReport = async () => { if (!lesson) return; const notify = beginToast(); const result = await command<{ saved: boolean }>({ action: "export", id: lesson.id, student, language, format }); if (result) { if (result.saved) notify("报告已导出"); setModal(null); } };
  const copy = async () => { if (!lesson) return; const notify = beginToast(); try { await writeClipboardText(reportText(lesson, student, language)); notify(student ? "已复制学生版计划" : "已复制导师报告"); } catch { notify("复制失败，请重试", true); } };

  return <main className="classroom-console settings-console" style={{ backgroundColor: subtitleBackgroundColor(opacity) }}>
    <header className="classroom-topbar">
      <div><Icon name="sparkles" /><strong>课堂总结</strong><span>Teacher Cui</span></div>
      <button aria-label="关闭课堂总结" title="关闭窗口，不结束课堂" onClick={() => { if (isTauri) void getCurrentWindow().close(); }}><Icon name="close" /></button>
    </header>
    <div className="classroom-content">
      <div className="classroom-toolbar">
        <button aria-pressed={history} onClick={() => { clearToast(); setHistory(!history); }}><Icon name="layers" />课堂历史 {view.total > 0 && `(${view.total})`}</button>
        <button className="classroom-primary" disabled={busy || !!view.activeId} onClick={() => { setTitle(""); setDeadline(""); setAutomatic(false); setSystemRole("student"); setMicRole("tutor"); setModal("start"); setActionError(""); }}><Icon name="plus" />开始课堂</button>
      </div>
      {readError && <div className="classroom-error" role="alert">{readError}<button onClick={() => void refresh()}>重新读取</button></div>}
      {history && <section className="classroom-history" aria-label="课堂历史">
        {view.items.length === 0 && <p>尚无课堂记录</p>}
        {view.items.map(item => <button key={item.id} className={lesson?.id === item.id ? "selected" : ""} onClick={() => { clearToast(); setSelected(item.id); setHistory(false); }}><strong>{item.title}</strong><span>{date(item.startedAt)} · {item.count} 条{item.incomplete ? " · 内容不完整" : ""}</span></button>)}
        <nav aria-label="历史分页"><button disabled={page === 0} onClick={() => setPage(page - 1)}>上一页</button><span>{page + 1} / {Math.max(1, Math.ceil(view.total / 20))}</span><button disabled={(page + 1) * 20 >= view.total} onClick={() => setPage(page + 1)}>下一页</button></nav>
      </section>}
      {view.activeId && !active && <button className="classroom-back" onClick={() => setSelected(view.activeId)}>返回正在收集的课堂</button>}
      {!lesson ? <section className="classroom-empty"><Icon name="captions-bubble" /><h1>把这一课，变成下一步</h1><p>手动开始课堂后，仅收集已确认字幕。翻译仍由原入口控制。</p><p>六个教学板块与独立学生版计划，帮助你完成有依据的复盘和精彩收尾。</p></section> : <>
        <section className="classroom-lesson">
          <div className="classroom-lesson-heading"><h1>{lesson.title}</h1><span className={`classroom-recording ${active && !lesson.incomplete ? "is-active" : ""}`}>{active ? lesson.storageError ? "收集已暂停" : lesson.incomplete ? "已达上限" : "正在收集" : lesson.endedAt ? "课堂已结束" : "收集未恢复"}</span></div>
          <div className="classroom-meta"><span>{lesson.count} 条字幕</span><span>截止 {date(lesson.deadline)}{lesson.auto ? " · 提前 5 分钟总结" : ""}</span></div>
          <div className="classroom-coverage">已记录 {date(lesson.firstAt)} — {date(lesson.lastAt)}</div>
          {active && sessionStatus !== "listening" && <p className="classroom-notice">课堂仍保留。请通过原入口启动或恢复翻译，以继续收集。</p>}
          {lesson.incomplete && <p className="classroom-error">内容不完整{lesson.storageError ? "：本地保存异常，已暂停收集。请检查磁盘、权限后结束本课并开始新课。" : "：已达到课堂文本容量上限。报告只覆盖已保存部分。"}</p>}
          {lesson.expiredReminder && <p className="classroom-notice">已过截止时间，未自动上传。可手动生成总结。</p>}
          <div className="classroom-actions">
            {active && <button disabled={busy} onClick={() => { setDeadline(inputDate(lesson.deadline)); setAutomatic(lesson.auto); setSystemRole(lesson.roles.system); setMicRole(lesson.roles.microphone); setRearm(false); setModal("configure"); }}><Icon name="gear" />课堂设置</button>}
            {active && <button disabled={busy} onClick={() => void command({ action: "end" })}>结束课堂</button>}
            <button className="classroom-primary" disabled={busy || analyzing || lesson.count === 0} onClick={() => void prepare()}><Icon name="sparkles" />{active ? "立即分析" : "生成最终总结"}</button>
          </div>
        </section>
        {job && ["analyzing", "retrying"].includes(job.phase) && <div className="classroom-job" role="status"><span className="classroom-spinner" /><div><strong>{job.phase === "retrying" ? `正在重试 ${job.attempt}/3 · ${job.retryIn} 秒` : streamingSections.length ? `正在生成 · 已完成 ${streamingSections.length}/6 个板块` : `正在分析 ${job.step || 1}/${job.steps}`}</strong><span>翻译与课堂收集继续；超时重发可能重复计费。</span></div><button disabled={busy} onClick={() => void command({ action: "cancel" })}>取消</button></div>}
        {job?.phase === "error" && <div className="classroom-error" role="alert"><p>{classroomError(job.error)}</p>{job.diagnosticId && <p>诊断编号：{job.diagnosticId}</p>}</div>}
        {job?.diagnosticsUnavailable && <p className="classroom-error" role="alert">诊断日志未能保存，请检查磁盘和目录权限；分析功能不受影响。</p>}
        {job?.phase === "cancelled" && <p className="classroom-notice">分析已取消，已保存内容和上一份报告保留。</p>}
        {streamingSections.length > 0 && <section className="classroom-report" aria-label="正在生成的课堂报告"><p className="classroom-cutoff">生成中，尚未完整保存；以下板块已通过格式与字幕引用校验。</p>{CLASSROOM_SECTIONS.filter(s => streamingSections.some(p => p.id === s.id)).map(s => <ReportSection key={s.id} id={s.id} title={s.zh} color={s.color} items={streamingSections.find(p => p.id === s.id)!.items} language={language} />)}</section>}
        {lesson.report ? <section className="classroom-report" aria-label="课堂报告">
          <div className="classroom-report-tools"><div role="group" aria-label="报告对象"><button aria-pressed={!student} onClick={() => setStudent(false)}>课堂讲评</button><button aria-pressed={student} onClick={() => setStudent(true)}>学生版计划</button></div><select aria-label="报告语言" value={language} onChange={e => setLanguage(e.target.value as ClassroomLanguage)}><option value="both">中英双语</option><option value="zh">中文</option><option value="en">English</option></select></div>
          <p className="classroom-cutoff">{lesson.report.partial ? "部分内容 · " : ""}报告截至 {date(lesson.report.through)}{active ? " · 非最终总结" : ""}</p>
          {student ? <ReportSection id="student" title="学生版计划" color="#85cba4" items={lesson.report.report.studentPlan} language={language} /> : CLASSROOM_SECTIONS.map(section => <ReportSection key={section.id} id={section.id} title={section.zh} color={section.color} items={lesson.report?.report.sections.find(s => s.id === section.id)?.items ?? []} language={language} />)}
          <div className="classroom-actions"><button onClick={() => void copy()}><Icon name="copy" />复制{student ? "学生计划" : "导师报告"}</button><button onClick={() => setModal("export")}><Icon name="download" />导出</button></div>
        </section> : streamingSections.length === 0 && !analyzing && <section className="classroom-report-empty"><Icon name="sparkles" /><h2>准备好时，生成有依据的复盘</h2><p>先确认字幕范围与请求次数，再上传文本。不自动上传其他课堂。</p></section>}
        <div className="classroom-actions"><button disabled={busy || analyzing} onClick={() => setModal("range")}>分析时间范围</button><button className="classroom-danger" disabled={active || analyzing || busy} onClick={() => setModal("delete")}><Icon name="trash" />删除课堂</button></div>
      </>}
      {actionError && <p className="classroom-error" role="alert">{actionError}</p>}
    </div>
    {modal === "start" && <SettingsConfirmation message="开始课堂记录" variant="default" confirmLabel="同意并开始课堂" confirmIcon="play" disabled={busy || (automatic && !deadline)} onCancel={() => setModal(null)} onConfirm={() => void (async () => { const result = await command({ action: "start", title, roles: { system: systemRole, microphone: micRole }, consent: true, deadline: parseDate(deadline), auto: automatic }); if (result !== undefined) { setModal(null); setSelected(null); } })()}>
      <div className="classroom-form"><label>课堂名称（可不填）<input maxLength={100} value={title} onChange={e => setTitle(e.target.value)} placeholder="例如：口语练习 · 第 6 课" /></label><label>几点下课？（可不填）<input type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} /></label><label className="classroom-check"><input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)} />下课前 5 分钟自动生成总结</label><details><summary>高级：谁是导师、谁是学生？</summary><div className="classroom-range"><RoleSelect label="系统声音" value={systemRole} onChange={setSystemRole} /><RoleSelect label="麦克风" value={micRole} onChange={setMicRole} /></div><p>默认系统声音＝学生、麦克风＝导师；角色由你指定，不是自动识别。</p></details><p>已确认字幕会在本机加密保存；分析时上传所选文本至千问，可能计费。请先取得参与者同意。不会自动开启翻译或麦克风。</p>{actionError && <p className="classroom-error">{actionError}</p>}</div>
    </SettingsConfirmation>}
    {modal === "configure" && lesson && <SettingsConfirmation message="课堂设置" variant="default" confirmLabel="保存设置" confirmIcon="checkmark" disabled={busy || (automatic && !deadline)} onCancel={() => setModal(null)} onConfirm={() => void (async () => { const result = await command({ action: "configure", id: lesson.id, deadline: parseDate(deadline), auto: automatic, rearm, roles: { system: systemRole, microphone: micRole } }); if (result !== undefined) setModal(null); })()}><div className="classroom-form"><label>几点下课？<input type="datetime-local" value={deadline} onChange={e => setDeadline(e.target.value)} /></label><label className="classroom-check"><input type="checkbox" checked={automatic} onChange={e => setAutomatic(e.target.checked)} />下课前 5 分钟自动生成总结</label>{lesson.fired && <label className="classroom-check"><input type="checkbox" checked={rearm} onChange={e => setRearm(e.target.checked)} />本课已自动生成过，再启用一次</label>}{automatic && (parseDate(deadline) ?? 0) > clock && (parseDate(deadline) ?? 0) - clock < 300000 && <p>距下课不足 5 分钟，保存后将立即分析。</p>}<details><summary>高级：谁是导师、谁是学生？</summary><div className="classroom-range"><RoleSelect label="系统声音" value={systemRole} onChange={setSystemRole} /><RoleSelect label="麦克风" value={micRole} onChange={setMicRole} /></div></details><p>自动分析会上传本课文本，可能计费；关闭窗口或暂停翻译不会取消。</p>{actionError && <p className="classroom-error">{actionError}</p>}</div></SettingsConfirmation>}
    {modal === "range" && <SettingsConfirmation message="分析时间范围" variant="default" confirmLabel="使用此范围" confirmIcon="checkmark" onCancel={() => { setFrom(""); setThrough(""); setModal(null); }} onConfirm={() => setModal(null)}><div className="classroom-form"><p>通常无需设置，留空即分析本课已记录的全部字幕。长课堂会自动分批、分层合并；请求次数会在确认框中显示。</p><label>从<input type="datetime-local" value={from} onChange={e => setFrom(e.target.value)} /></label><label>到<input type="datetime-local" value={through} onChange={e => setThrough(e.target.value)} /></label></div></SettingsConfirmation>}
    {plan && <SettingsConfirmation message="确认本次分析范围" variant="default" confirmLabel="上传文本并分析" confirmIcon="sparkles" disabled={busy} onCancel={() => setPlan(null)} onConfirm={() => void (async () => { const result = await command({ action: "analyze", token: plan.token, consent: true }); if (result !== undefined) setPlan(null); })()}><div className="classroom-form"><p>{date(plan.from)} — {date(plan.through)}</p><p>{plan.count} 条已确认字幕 · 预计 {plan.requests} 次请求{plan.partial ? " · 部分课堂内容" : ""}</p><p>模型：qwen3.8-max-0902。只上传本次所选范围。服务暂时故障最多重试 3 次；超时重发可能重复计费。可随时取消。</p>{actionError && <p className="classroom-error">{actionError}</p>}</div></SettingsConfirmation>}
    {modal === "delete" && lesson && <SettingsConfirmation message={`永久删除“${lesson.title}”？`} confirmLabel="删除课堂及报告" disabled={busy} onCancel={() => setModal(null)} onConfirm={() => void (async () => { const result = await command({ action: "delete", id: lesson.id, confirm: true }); if (result !== undefined) { setModal(null); setSelected(null); beginToast()("课堂已删除，无法恢复"); } })()}><p>本机字幕记录与报告均会删除。已经导出的文件不受影响。</p>{actionError && <p className="classroom-error">{actionError}</p>}</SettingsConfirmation>}
    {modal === "export" && lesson && <SettingsConfirmation message={`导出${student ? "学生版计划" : "课堂讲评"}`} variant="default" confirmLabel="选择保存位置" confirmIcon="download" disabled={busy} onCancel={() => setModal(null)} onConfirm={() => void exportReport()}><div className="classroom-form"><p>导出文件是明文，请自行妥善保管。</p><label>文件格式<select value={format} onChange={e => setFormat(e.target.value as "md" | "txt")}><option value="md">Markdown (.md)</option><option value="txt">文本 (.txt)</option></select></label>{actionError && <p className="classroom-error">{actionError}</p>}</div></SettingsConfirmation>}
    <SettingsToastRegion scopeKey={`${selected}/${history}`} />
  </main>;
}

function RoleSelect({ label, value, onChange }: { label: string; value: string; onChange: (value: string) => void }) { return <label>{label}<select value={value} onChange={e => onChange(e.target.value)}><option value="student">学生</option><option value="tutor">导师</option><option value="other">其他</option></select></label>; }
function BilingualText({ text, language }: { text: Bilingual; language: ClassroomLanguage }) { return <>{language !== "en" && <span lang="zh-CN">{text.zh}</span>}{language !== "zh" && <span lang="en" className={language === "both" ? "classroom-english" : ""}>{text.en}</span>}</>; }
function ReportSection({ id, title, color, items, language }: { id: string; title: string; color: string; items: Insight[]; language: ClassroomLanguage }) {
  return <article className="classroom-section" data-section={id} style={{ "--section-color": color } as CSSProperties}><h2>{title}</h2>{items.map((item, index) => <div className="classroom-insight" key={index}><p><BilingualText text={item.text} language={language} /></p></div>)}</article>;
}
