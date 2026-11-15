// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ClassroomWindow } from "./ClassroomWindow";
import { CLASSROOM_SECTIONS, EMPTY_CLASSROOM, reportText, type ClassroomView } from "../../lib/classroom";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));
let host: HTMLDivElement;
let root: Root;
const preview = (): ClassroomView => ({
  ...EMPTY_CLASSROOM,
  current: {
    id: "preview", title: "课堂测试", startedAt: 1, endedAt: 100, count: 2,
    roles: { system: "student", microphone: "tutor" }, deadline: null, auto: false,
    fired: false, incomplete: false, storageError: false, expiredReminder: false,
    firstAt: 1, lastAt: 100,
    report: {
      from: 1, through: 100, generatedAt: 101, partial: false, chunked: false, references: [],
      report: {
        sections: CLASSROOM_SECTIONS.map(s => ({ id: s.id, items: [{ text: { zh: "我们一起练习。", en: "Today we practised together. <script>bad()</script>" }, evidence: ["system:1"], kind: "observed" }] })),
        studentPlan: [{ text: { zh: "你的课后练习", en: "Your take-home practice" }, evidence: [], kind: "suggestion" }],
      },
    },
  },
});
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.clearAllMocks(); vi.unstubAllGlobals(); });

it("renders six Chinese-only headings and bilingual spoken paragraphs without evidence controls or category labels", async () => {
  await act(async () => root.render(<ClassroomWindow preview={preview()} />));
  expect([...host.querySelectorAll(".classroom-section h2")].map(h => h.textContent)).toEqual(CLASSROOM_SECTIONS.map(s => s.zh));
  expect(host.textContent).not.toMatch(/字幕观察|Observed|Suggestion|system:1/);
  expect(host.querySelector(".classroom-references,script")).toBeNull();
  expect(host.querySelectorAll(".classroom-section [lang=en]")).toHaveLength(6);
  expect(host.querySelectorAll(".classroom-section ul,.classroom-section li")).toHaveLength(0);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("shows the precise safe schema failure without replacing the previous report", async () => {
  const view = preview();
  view.job = { ...view.job, phase: "error", lessonId: "preview", error: "lesson_schema_bilingual" };
  await act(async () => root.render(<ClassroomWindow preview={view} />));
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("双语结构");
  expect(host.querySelectorAll(".classroom-section")).toHaveLength(6);
  expect(host.textContent).not.toContain("模型输出格式或字幕引用不正确");
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("separates student take-away and switches language without exposing internal evidence", async () => {
  await act(async () => root.render(<ClassroomWindow preview={preview()} />));
  const student = [...host.querySelectorAll("button")].find(b => b.textContent === "学生版计划")!;
  await act(async () => student.click());
  expect(host.querySelectorAll(".classroom-section")).toHaveLength(1);
  expect(host.querySelector(".classroom-section")?.textContent).toContain("Your take-home practice");
  const select = host.querySelector<HTMLSelectElement>('[aria-label="报告语言"]')!;
  await act(async () => { select.value = "en"; select.dispatchEvent(new Event("change", { bubbles: true })); });
  expect(host.querySelector('[lang="zh-CN"]')).toBeNull();
  const text = reportText(preview().current!, false, "both");
  expect(text).toContain("本课要点");
  expect(text).not.toContain("Lesson essentials");
  expect(text).not.toContain("system:1");
});

it("keeps classroom start opt-in with simple fields and collapsed role settings", async () => {
  await act(async () => root.render(<ClassroomWindow preview={EMPTY_CLASSROOM} />));
  await act(async () => [...host.querySelectorAll("button")].find(b => b.textContent?.includes("开始课堂"))!.click());
  const dialog = document.querySelector('[role="dialog"], [role="alertdialog"]')!;
  expect(dialog).not.toBeNull();
  expect(dialog.textContent).toContain("已确认字幕会在本机加密保存");
  expect(dialog.querySelector<HTMLDetailsElement>("details")?.open).toBe(false);
  expect(dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')?.checked).toBe(false);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("shows validated streaming modules without export/copy or treating them as a saved report", async () => {
  const view = preview();
  const sections = view.current!.report!.report.sections.slice(0, 2);
  view.current!.report = null;
  view.job = { ...view.job, phase: "analyzing", lessonId: "preview", preview: sections };
  await act(async () => root.render(<ClassroomWindow preview={view} />));
  expect(host.textContent).toContain("已完成 2/6 个板块");
  expect(host.textContent).toContain("尚未完整保存");
  expect(host.querySelectorAll(".classroom-section")).toHaveLength(2);
  expect([...host.querySelectorAll("button")].some(b => /复制|导出/.test(b.textContent ?? ""))).toBe(false);
  expect(mocks.invoke).not.toHaveBeenCalled();
});

it("discards failed streaming previews, keeps the saved report and shows a diagnostic id", async () => {
  const view = preview();
  view.job = { ...view.job, phase: "error", lessonId: "preview", error: "lesson_invalid_evidence", diagnosticId: "test-task-123", preview: view.current!.report!.report.sections.slice(0, 1) };
  await act(async () => root.render(<ClassroomWindow preview={view} />));
  expect(host.querySelectorAll(".classroom-section")).toHaveLength(6);
  expect(host.querySelector('[aria-label="正在生成的课堂报告"]')).toBeNull();
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("test-task-123");
  expect(host.querySelector('[role="alert"]')?.textContent).toContain("字幕引用");
});

it("does not show another lesson's transient modules", async () => {
  const view=preview();
  view.job = { ...view.job, phase: "analyzing", lessonId: "other", preview: view.current!.report!.report.sections.slice(0,1) };
  await act(async () => root.render(<ClassroomWindow preview={view} />));
  expect(host.querySelector('[aria-label="正在生成的课堂报告"]')).toBeNull();
});
