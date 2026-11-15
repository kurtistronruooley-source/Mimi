import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isTauri } from "./ipc";

export type ClassroomLanguage = "both" | "zh" | "en";
export interface Bilingual { zh: string; en: string }
export interface Insight { text: Bilingual; evidence: string[]; kind: "observed" | "suggestion" | "insufficient" }
export interface ClassroomReport { sections: { id: string; items: Insight[] }[]; studentPlan: Insight[] }
export interface ClassroomRoles { system: string; microphone: string }
export interface SavedReport { report: ClassroomReport; generatedAt: number; through: number; from: number; partial: boolean; chunked: boolean; references: { id: string; at: number }[] }
export interface LessonItem { id: string; title: string; startedAt: number; endedAt: number | null; count: number; incomplete: boolean; hasReport: boolean }
export interface LessonDetail extends Omit<LessonItem, "hasReport"> { roles: ClassroomRoles; deadline: number | null; auto: boolean; fired: boolean; storageError: boolean; expiredReminder: boolean; firstAt: number | null; lastAt: number | null; report: SavedReport | null }
export interface ClassroomView { current: LessonDetail | null; activeId: string | null; items: LessonItem[]; total: number; page: number; job: { phase: string; attempt: number; step: number; steps: number; retryIn: number; error: string | null; lessonId: string | null; diagnosticId?: string | null; diagnosticsUnavailable?: boolean; preview?: ClassroomReport["sections"] } }
export interface AnalysisPlan { token: string; count: number; requests: number; from: number; through: number; partial: boolean }
export interface ClassroomCaption { id: string; at: number; source: string; original: string; translation: string }
export type ClassroomRequest =
  | { action: "start"; title: string; roles: ClassroomRoles; consent: boolean; deadline: number | null; auto: boolean }
  | { action: "end" }
  | { action: "configure"; id: string; deadline: number | null; auto: boolean; rearm: boolean; roles?: ClassroomRoles }
  | { action: "prepare"; id: string; from: number | null; through: number | null }
  | { action: "analyze"; token: string; consent: boolean }
  | { action: "cancel" }
  | { action: "delete"; id: string; confirm: boolean }
  | { action: "export"; id: string; student: boolean; language: ClassroomLanguage; format: "md" | "txt" };

export const EMPTY_CLASSROOM: ClassroomView = { current: null, activeId: null, items: [], total: 0, page: 0, job: { phase: "", attempt: 0, step: 0, steps: 0, retryIn: 0, error: null, lessonId: null } };
export const CLASSROOM_SECTIONS = [
  { id: "keypoints", zh: "本课要点", en: "Lesson essentials", color: "#84b9f3", icon: "captions-bubble" },
  { id: "progress", zh: "学生进步", en: "Student progress", color: "#85cba4", icon: "checkmark-circle" },
  { id: "practiceNeeds", zh: "待巩固点", en: "Learning focus", color: "#e9bc72", icon: "help" },
  { id: "nextLesson", zh: "下节课计划", en: "Next lesson", color: "#bca1e8", icon: "layers" },
  { id: "exercises", zh: "巩固练习", en: "Practice activities", color: "#7ccbd1", icon: "clipboard" },
  { id: "ending", zh: "精彩收尾", en: "A memorable ending", color: "#efaa96", icon: "sparkles" },
] as const;
export const classroomView = (selected: string | null, page: number) => isTauri
  ? invoke<ClassroomView>("classroom_view", { selected, page }) : Promise.resolve(EMPTY_CLASSROOM);
export const classroomCommand = <T = null>(request: ClassroomRequest) => invoke<T>("classroom_command", { request });
export const classroomEvidence = (id: string, reference: string) => invoke<ClassroomCaption>("classroom_evidence", { id, reference });
export const listenClassroom = (callback: () => void) => isTauri ? listen("classroom-changed", callback) : Promise.resolve(() => {});
export const listenClassroomCurrent = (callback: () => void) => isTauri ? listen("classroom-show-current", callback) : Promise.resolve(() => {});
export const openClassroom = () => isTauri ? invoke<void>("classroom_open") : Promise.resolve(window.open("/?window=classroom", "classroom"));

const ERRORS: Record<string, string> = {
  lesson_range_required: "当前范围无法放入单次分析请求；系统会自动分批，若仍失败请缩小分析时间范围。",
  lesson_caption_too_large: "有一条字幕本身过长，无法放入单次分析请求。请缩小时间范围，或拆分这条字幕后重试。",
  lesson_request_too_large: "单次分析请求仍然过大。系统已自动分批，请缩小分析时间范围后重试。",
  lesson_model_unavailable: "指定模型不可用或当前空间没有权限。不会自动更换模型。",
  lesson_invalid_report: "模型输出格式或字幕引用不正确。上一份报告仍保留。",
  lesson_invalid_content: "模型未返回可读取的报告正文。上一份报告仍保留。（正文类型）",
  lesson_invalid_json: "模型报告的 JSON 不完整或格式错误。上一份报告仍保留。（JSON）",
  lesson_invalid_schema: "模型报告缺少必需字段或字段类型不符。上一份报告仍保留。（字段结构）",
  lesson_schema_sections: "模型报告的六模块字段缺失或不是列表。上一份报告仍保留。（模块结构）",
  lesson_schema_student_plan: "模型报告的学生计划缺失或不是列表。上一份报告仍保留。（计划结构）",
  lesson_schema_section_id: "模型报告的模块标识缺失或类型不正确。上一份报告仍保留。（模块标识）",
  lesson_schema_items: "模型报告的模块段落不是列表。上一份报告仍保留。（段落结构）",
  lesson_schema_bilingual: "模型报告没有按约定返回中英文段落。上一份报告仍保留。（双语结构）",
  lesson_schema_evidence: "模型报告的字幕引用不是文本列表。上一份报告仍保留。（引用结构）",
  lesson_schema_kind: "模型报告缺少判断类型。上一份报告仍保留。（判断类型）",
  lesson_invalid_sections: "模型未完整返回六个课堂模块，或模块重复。上一份报告仍保留。（模块）",
  lesson_invalid_student_plan: "模型未正确返回学生版计划。上一份报告仍保留。（学生计划）",
  lesson_invalid_items: "模型报告中存在空模块或段落数量超限。上一份报告仍保留。（段落数量）",
  lesson_invalid_item: "模型报告存在缺失的双语内容、无依据的判断或不符合要求的段落。上一份报告仍保留。（段落内容）",
  lesson_invalid_evidence: "模型引用了本次课堂快照中不存在的字幕。为避免错误归纳，本次报告未采用；上一份报告仍保留。（字幕引用）",
  lesson_invalid_finish: "模型未正常完成报告输出。上一份报告仍保留。（完成状态）",
  lesson_stream_incomplete: "模型流式输出中断或未完整结束。上一份报告仍保留，可重新分析。",
  lesson_stream_protocol: "模型流式响应不符合约定。上一份报告仍保留。（流式协议）",
  lesson_stream_limit: "模型流式输出超过安全容量，请缩小课堂范围后重试。",
  lesson_output_truncated: "模型输出达到长度上限，报告没有完整生成。请缩小课堂范围后重试。",
  lesson_request_rejected: "模型拒绝了请求，请核对模型标识、接口与权限。",
  lesson_rate_limited: "模型请求受限，请稍后重试。",
  lesson_service_unavailable: "模型服务暂时不可用。",
  lesson_empty: "还没有已确认字幕。请从原入口启动翻译后再分析。",
  lesson_budget: "当前范围较长，系统会自动分批并分层合并；预计请求次数较多，请确认费用后继续。",
  lesson_too_large: "当前范围较长，系统会自动分批；若模型仍拒绝，请缩小分析时间范围。",
  lesson_storage: "课堂本地记录无法读写。请检查磁盘与权限；实时翻译不受影响。",
  lesson_reference_missing: "此条依据已不可读取。",
  lesson_key_invalid: "当前账号尚无可用的翻译 Key，请检查登录及分配状态。",
  lesson_auth: "模型鉴权失败，请检查已分配的 Key。",
  lesson_permission: "当前空间无此模型权限。不会自动更换模型。",
  lesson_quota: "模型余额或额度不足，请联系管理员。",
  lesson_parameter: "模型或请求参数不可用，请核对模型权限与接口。",
  lesson_format: "模型输出格式或字幕引用不正确。上一份报告仍保留。",
  lesson_network: "分析网络连接失败。可稍后重试；超时重发可能重复计费。",
  lesson_timeout: "分析请求超时。可重试；重发可能重复计费。",
  lesson_rate: "模型请求受限，请稍后重试。",
  lesson_service: "模型服务暂时不可用。",
  lesson_busy: "已有分析任务，请先等待完成或取消。",
  lesson_plan_expired: "分析快照已过期，请重新确认范围。",
  lesson_deadline: "请设置尚未截止的日期和时间。",
  lesson_invalid_settings: "请检查课堂名称、时间与角色设置。",
  lesson_ui_only: "此预览不保存课堂，也不调用模型。",
  lesson_export: "导出未完成，请检查所选文件位置。",
  lesson_no_report: "请先生成报告。",
  authorization_required: "请重新登录。",
};
export function classroomError(error: unknown): string { return ERRORS[String(error)] ?? "课堂操作未完成，请重试。"; }
export function bilingualText(text: Bilingual, language: ClassroomLanguage): string { return language === "zh" ? text.zh : language === "en" ? text.en : `${text.zh}\n${text.en}`; }
export function reportText(lesson: LessonDetail, student: boolean, language: ClassroomLanguage): string {
  if (!lesson.report) return "";
  const sections = student ? [{ id: "student", items: lesson.report.report.studentPlan }] : lesson.report.report.sections;
  return `${lesson.title}\n${new Date(lesson.report.from).toLocaleString()} — ${new Date(lesson.report.through).toLocaleString()}${lesson.report.partial ? "（部分内容 / Partial coverage）" : ""}\n\n` + sections.map(section => {
    const definition = CLASSROOM_SECTIONS.find(s => s.id === section.id);
    const heading = definition?.zh ?? "学生版计划";
    return `${heading}\n${section.items.map(item => bilingualText(item.text, language)).join("\n\n")}`;
  }).join("\n\n");
}
