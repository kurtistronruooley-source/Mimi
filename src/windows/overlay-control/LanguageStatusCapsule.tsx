import { useLayoutEffect, useRef, type MouseEvent } from "react";
import { Icon } from "../../components/Icon";
import { AudioInputIndicator } from "../../components/AudioInputIndicator";
import { RecordingIndicator } from "../../components/RecordingIndicator";
import { audioInputLabel } from "../../lib/audioInput";
import { effectiveUiLanguage, I18N } from "../../lib/i18n";
import { isTauri, overlayMoveStart } from "../../lib/ipc";
import { recordingStatusLabel } from "../../lib/recordingStatus";
import { diagnosticPlatform } from "../../lib/connectionDiagnostics";
import {
  OVERLAY_ACTIVITY_PHASES,
  type AudioRecordingStatus,
  type OverlayActivityPhaseKind,
  type SettingsSnapshot,
} from "../../lib/types";
import { PulseRing } from "../overlay/PulseRing";
import { useResolvedMotion } from "../overlay/animation";
import type { LanguageStatus } from "../overlay/overlayModel";
import { capsuleLabels } from "./capsuleLabels";
import { OverlayTitle } from "../overlay/OverlayTitle";

interface LanguageStatusCapsuleProps {
  phase: OverlayActivityPhaseKind;
  status: LanguageStatus;
  settings: SettingsSnapshot;
  audioRecording?: AudioRecordingStatus;
  isPaused: boolean;
  isWaitingForFinalTranslation: boolean;
  expanded: boolean;
  /** A hidden island still measures its full content without animating it. */
  animationVisible?: boolean;
  isStopping?: boolean;
  onToggle: () => void;
  onWidthChange?: (width: number) => void;
  showBrand?: boolean;
}

/** Compact, always-reachable entry point for the subtitle control panel. */
export function LanguageStatusCapsule({
  phase,
  status,
  settings,
  audioRecording,
  isPaused,
  isWaitingForFinalTranslation,
  expanded,
  animationVisible = true,
  isStopping = false,
  onToggle,
  onWidthChange,
  showBrand = false,
}: LanguageStatusCapsuleProps) {
  const capsuleRef = useRef<HTMLButtonElement>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const pulseOn = useResolvedMotion(settings.pulseAnimation);
  const transientPhase = phase === "error" || phase === "idle" ? phase
    : isStopping ? "stopping" : phase === "connecting" ? "connecting"
      : isPaused ? "paused" : phase === "translating" || isWaitingForFinalTranslation ? "translating" : null;
  const actionLabel = expanded
    ? I18N.overlay.closeControls
    : I18N.overlay.openControls;
  const compact = capsuleLabels(settings, transientPhase);
  const sources = audioInputLabel(settings.audioInput, settings.systemAudioTarget);
  const phaseLabel = isStopping ? I18N.overlay.stopping : OVERLAY_ACTIVITY_PHASES[phase].accessibilityLabel;
  const sourceLabel = compact.source === I18N.settings.recognitionServiceDefault ? compact.source : status.source;
  const recordingLabel = recordingStatusLabel(audioRecording, effectiveUiLanguage());
  const recordingSuffix = recordingLabel ? ` · ${recordingLabel}` : "";
  const fullLabel = `${sources} · ${phaseLabel} · ${sourceLabel} ${status.separator} ${status.target}${recordingSuffix}`;

  const handleContextMenu = (event: MouseEvent<HTMLButtonElement>) => {
    // Right-click is intentionally inert. The 1.2.2 interaction model uses
    // the primary button on the chevron/island to open the panel; a context
    // click must never toggle it as a side effect.
    event.preventDefault();
  };

  useLayoutEffect(() => {
    const capsule = capsuleRef.current;
    if (expanded || !onWidthChange || !capsule) return;
    const windowsResize = diagnosticPlatform() === "windows";
    let active = true;
    let lastWidth = 0;
    let lastPixelRatio = 0;
    const measure = () => {
      if (!active) return;
      const title = rowRef.current?.querySelector<HTMLElement>('[data-testid="overlay-product-title"]');
      // Report the natural title width, not the clamped child viewport: this
      // lets a resized native overlay grow the header again without IPC loops.
      const classroom = rowRef.current?.querySelector<HTMLElement>("[data-classroom-button]");
      const root = capsule.closest(".overlay-control-root, .overlay-control-embedded") ?? rowRef.current?.parentElement;
      const immersiveActions = root?.querySelector<HTMLElement>(".immersive-action-strip");
      const capsuleWidth = Math.max(capsule.getBoundingClientRect().width, capsule.scrollWidth, capsule.offsetWidth);
      const classroomWidth = classroom
        ? Math.max(classroom.getBoundingClientRect().width, classroom.scrollWidth, classroom.offsetWidth)
        : 0;
      const immersiveWidth = immersiveActions
        ? Math.max(immersiveActions.getBoundingClientRect().width, immersiveActions.scrollWidth, immersiveActions.offsetWidth)
        : 0;
      const width = Math.ceil(capsuleWidth + (title ? 8 + title.scrollWidth : 0)
        + (classroom ? 8 + classroomWidth : 0)
        + (immersiveActions ? 8 + immersiveWidth : 0));
      const pixelRatio = windowsResize ? window.devicePixelRatio : 1;
      if (width <= 0 || (width === lastWidth && pixelRatio === lastPixelRatio)) return;
      lastWidth = width;
      lastPixelRatio = pixelRatio;
      onWidthChange(width);
    };
    // max-content makes this independent of the previous native window size.
    // Measure synchronously too: a hidden WebView may defer animation frames.
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(capsule);
    if (rowRef.current) observer.observe(rowRef.current);
    const root = capsule.closest(".overlay-control-root, .overlay-control-embedded");
    const actions = root?.querySelector<HTMLElement>(".immersive-action-strip");
    if (actions) observer.observe(actions);
    if (windowsResize) window.addEventListener("resize", measure);
    return () => {
      active = false;
      observer.disconnect();
      if (windowsResize) window.removeEventListener("resize", measure);
    };
  }, [expanded, onWidthChange, showBrand, settings.subtitleBlendsWithBackground]);

  const button = (
    <button
      ref={capsuleRef}
      type="button"
      className={expanded ? "overlay-control-header" : "overlay-control-island"}
      onClick={onToggle}
      onContextMenu={handleContextMenu}
      title={`${fullLabel}. ${actionLabel}`}
      aria-label={`${sources} · ${phaseLabel}${I18N.overlay.accessibilityCurrentLanguagePrefix}${sourceLabel} ${status.separator} ${status.target}${recordingSuffix}. ${actionLabel}`}
      aria-haspopup={expanded ? undefined : "dialog"}
      aria-expanded={expanded ? undefined : false}
      aria-controls={expanded ? undefined : "overlay-control-panel"}
    >
      <PulseRing phase={phase} compact motionEnabled={pulseOn} animationVisible={animationVisible} pulseStyle={settings.pulseStyle} />
      <AudioInputIndicator input={settings.audioInput} target={settings.systemAudioTarget} />
      {transientPhase && !(transientPhase === "paused" && audioRecording === "paused") && (
        <span className="overlay-control-island__phase">{compact.phase}</span>
      )}
      <span className="overlay-control-island__summary">
        <strong>{compact.source}</strong>
        <span aria-hidden="true">{status.separator}</span>
        <span>{compact.target}</span>
      </span>
      <RecordingIndicator status={audioRecording} language={effectiveUiLanguage()} />
      <span data-testid="overlay-control-chevron" style={{ display: "inline-flex", pointerEvents: "auto" }}>
        <Icon name={expanded ? "chevron-up" : "chevron-down"} />
      </span>
    </button>
  );
  return showBrand && !expanded
    ? (
      <div
        ref={rowRef}
        className="overlay-control-brand-row"
        style={!settings.isOverlayLocked ? { cursor: "grab" } : undefined}
        onMouseDown={(event) => {
          if (event.button !== 0 || settings.isOverlayLocked) return;
          if (
            event.target instanceof Element &&
            event.target.closest("button, a, input, select, [role='button']")
          ) {
            return;
          }
          event.preventDefault();
          if (isTauri) {
            void overlayMoveStart().catch(() => {});
          }
        }}
      >
        {button}
        <OverlayTitle
          prominent={!settings.subtitleBlendsWithBackground}
          showQuota={settings.subtitleBlendsWithBackground}
        />
      </div>
    )
    : button;
}
