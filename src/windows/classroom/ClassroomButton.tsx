import { useState } from "react";
import { Icon } from "../../components/Icon";
import { openClassroom } from "../../lib/classroom";
import "./classroom-button.css";

export function ClassroomButton({ compact = false }: { compact?: boolean }) {
  const [failed, setFailed] = useState(false);
  return <button type="button" data-classroom-button className={`classroom-summary-button${compact ? " classroom-summary-button--compact" : ""}`}
    title={failed ? "课堂窗口打开失败，点击重试" : "课堂总结与课末收尾助手"}
    onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
    onClick={event => { event.stopPropagation(); void openClassroom().then(() => setFailed(false)).catch(() => setFailed(true)); }}>
    <Icon name={failed ? "exclamation-triangle" : "sparkles"} />{failed ? "重试打开" : "课堂总结"}
  </button>;
}
