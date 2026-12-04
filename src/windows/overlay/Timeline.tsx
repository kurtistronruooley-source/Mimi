import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";
import { effectiveUiLanguage, I18N, subscribeUiLanguage } from "../../lib/i18n";
import { subtitleFontFamily } from "../../lib/subtitleFont";
import { immersiveBackdropStyle, immersiveTextShadow, subtitleLineHeight, subtitleTextStyle } from "../../lib/subtitleTypography";
import type { ImmersiveTextStyle, SettingsSnapshot, SubtitleAlignment, SubtitleColor } from "../../lib/types";
import { observeTimelineResize } from "./timelineResize";
import { hitsVerticalScrollbar, TimelineScroll } from "./timelineScroll";
import { Icon } from "../../components/Icon";
import { compactRepetition } from "./compactRepetition";
import { CaptionSpeaker, SpeechStatusIcon } from "./CaptionSpeaker";
import "./caption-speech.css";
import { observeSpeech, speechPlayText, speechStop, useSpeechState } from "../../lib/speech";
import { isTauri } from "../../lib/ipc";
import { listen } from "@tauri-apps/api/event";
import {
  subtitleLaneBudget,
  timelineClassName,
  type SubtitleBlock,
} from "./overlayModel";

// SVG strokes do not receive text-shadow. Keep small source icons legible
// over light video frames without adding a background to immersive subtitles.
const IMMERSIVE_ICON_FILTER = "drop-shadow(0 1px 1px #000) drop-shadow(0 0 2px #000)";
/** Vertical rhythm: lines of one utterance sit close, sentences breathe. */
const LANE_GAP = 2;
const BLOCK_PADDING_Y = 2;
const LAST_BLOCK_PADDING_Y = 3;
/** Separator gap for the card presentation; immersive mode uses space only. */
const SEPARATOR_MARGIN_Y = 7;
const IMMERSIVE_BLOCK_GAP = 6;
const METADATA_HEIGHT = 22;
interface TimelineProps {
  blocks: SubtitleBlock[];
  fontSize: number;
  fontFamily?: string;
  alignment: SubtitleAlignment;
  color: SubtitleColor;
  /** Lane hierarchy follows the display mode: bilingual keeps the recognized
   * original as a neutral reference lane, single-language modes read in the
   * user's subtitle color. */
  displayMode: SettingsSnapshot["subtitleDisplayMode"];
  /** Optional metadata; hidden by default so sentence boundaries lead. */
  showTimestamps?: boolean;
  /** Source icons follow the selected inputs; old mic identity stays inline when time is off. */
  audioInput?: SettingsSnapshot["audioInput"];
  showSubtitleDividers?: boolean;
  /** Fixed-opacity debugger replay; not a persisted product setting. */
  keepTextOpaque?: boolean;
  microphoneColor?: SubtitleColor;
  /** Preserve cross-source reference styling when each source has its own viewport. */
  hasMixedSources?: boolean;
  /** Partitioned source lanes already display a header; omit per-row source icons. */
  hideSourceBadge?: boolean;
  /** Display-only sentence breaks belong to the Gemini live tail. */
  preserveLiveLineBreaks?: boolean;
  blendsWithBackground?: boolean;
  /** Immersive legibility treatment: crisp outline or per-line backdrop. */
  immersiveTextStyle?: ImmersiveTextStyle;
  /** Whether immersive captions render in bold or regular weight. */
  immersiveTextBold?: boolean;
  /** In immersive mode, leave only caption speaker buttons interactive. */
  immersiveSpeechOnly?: boolean;
  selectionSpeechMode?: boolean;
  /** Resolved motion setting: gates the roll-up glide. */
  motionEnabled?: boolean;
  /** A new request explicitly returns a history reader to the live tail. */
  followTailRequest?: number;
  onReadingHistoryChange?: (reading: boolean) => void;
}

type SelectionGesture = {
  pointerId: number;
  startedAt: number;
  startX: number;
  startY: number;
  target: HTMLElement;
  moved: boolean;
  longPress: boolean;
  doubleClick: boolean;
  timer: number;
};

type ImmersiveSelectionPoint = {
  x: number;
  y: number;
  generation: number;
};

type NativeSelectionGesture = {
  startX: number;
  startY: number;
  target: HTMLElement;
  generation: number;
};

/** Scrolling sentence blocks; auto-scrolls to the newest block. Memoized:
 * during live streaming the overlay re-renders on every session-state event,
 * but the timeline DOM only needs rebuilding when its blocks actually
 * change. */
export const Timeline = memo(function Timeline({
  blocks,
  fontSize,
  fontFamily,
  alignment,
  color,
  displayMode,
  blendsWithBackground = false,
  immersiveTextStyle = "outline",
  immersiveTextBold = true,
  immersiveSpeechOnly = false,
  selectionSpeechMode = false,
  motionEnabled = true,
  showTimestamps = false,
  audioInput = "both",
  showSubtitleDividers = false,
  keepTextOpaque = false,
  microphoneColor = "yellow",
  hasMixedSources,
  hideSourceBadge = false,
  preserveLiveLineBreaks = false,
  followTailRequest = 0,
  onReadingHistoryChange,
}: TimelineProps) {
  useSyncExternalStore(subscribeUiLanguage, effectiveUiLanguage, effectiveUiLanguage);
  const containerRef = useRef<HTMLDivElement>(null);
  // Keep the newest content pinned to the bottom: the block count changes when
  // an utterance is committed, and the live lanes grow while streaming (the
  // last block grows taller without changing the block count).
  const lastTextLength = useMemo(() => {
    const last = blocks[blocks.length - 1];
    return (last?.source?.length ?? 0) + (last?.translation?.length ?? 0);
  }, [blocks]);
  const blockLayoutKey = useMemo(() => JSON.stringify(blocks.map(block => block.id)), [blocks]);
  const liveBlockCount = blocks.filter(block => block.presentation === "live").length;
  const microphoneEnabled = audioInput !== "system";
  const mixedSources = hasMixedSources ?? new Set(blocks.map(block => block.audioSource).filter(Boolean)).size > 1;
  const prevBlockCountRef = useRef(blocks.length);
  const previousModeRef = useRef(displayMode);
  const modeChangedRef = useRef(false);
  const [scroll] = useState(() => new TimelineScroll());
  const [reading, setReading] = useState({ active: false, request: followTailRequest });
  const readingHistory = reading.active && reading.request === followTailRequest;
  const previousFollowRequest = useRef(followTailRequest);
  const setReadingHistory = useCallback((active: boolean) => setReading(previous =>
    previous.active === active && previous.request === followTailRequest
      ? previous : { active, request: followTailRequest }), [followTailRequest]);
  const [viewportHeight, setViewportHeight] = useState<number | null>(null);
  const [laneMeasurements, setLaneMeasurements] = useState({ blockId: "", source: 0, translation: 0 });
  const lastBlockId = blocks.at(-1)?.id ?? "";
  const measureLane = useCallback((kind: "source" | "translation", height: number) => {
    setLaneMeasurements(previous => {
      const current = previous.blockId === lastBlockId ? previous : { blockId: lastBlockId, source: 0, translation: 0 };
      return current[kind] === height ? previous : { ...current, [kind]: height };
    });
  }, [lastBlockId]);
  const measureSource = useCallback((height: number) => measureLane("source", height), [measureLane]);
  const measureTranslation = useCallback((height: number) => measureLane("translation", height), [measureLane]);
  const resolvedFontFamily = useMemo(() => subtitleFontFamily(fontFamily), [fontFamily]);
  const touchStartYRef = useRef<number | null>(null);
  const scrollbarPress = useRef<{ id: number; y: number } | null>(null);
  const tight = viewportHeight !== null && viewportHeight < 80;
  const laneGap = tight ? 1 : LANE_GAP;
  const paddingTop = tight ? 0 : blendsWithBackground ? IMMERSIVE_BLOCK_GAP : BLOCK_PADDING_Y;
  const paddingBottom = tight ? 1 : LAST_BLOCK_PADDING_Y;
  const selectionRef = useRef<SelectionGesture | null>(null);
  const lastTapRef = useRef<{ time: number; x: number; y: number; target: HTMLElement | null }>({
    time: 0,
    x: 0,
    y: 0,
    target: null,
  });
  const nativeSelectionRef = useRef<NativeSelectionGesture | null>(null);
  const [nativeInputError, setNativeInputError] = useState(false);
  const [selectedSpeechText, setSelectedSpeechText] = useState("");
  const [selectedSpeechPoint, setSelectedSpeechPoint] = useState({ x: 0, y: 0 });
  const [playingSelectionText, setPlayingSelectionText] = useState("");
  const speechState = useSpeechState();
  // Normal mode always supports drag/double-click selection and popup speech
  // regardless of selectionSpeechMode; immersive mode enables it when
  // selectionSpeechMode is turned on.
  const interactiveSelectionEnabled = !blendsWithBackground || selectionSpeechMode;
  const selectionReferenceActive = Boolean(
    selectedSpeechText &&
    playingSelectionText === selectedSpeechText &&
    speechState.reference?.startsWith("selection:"),
  );
  const selectionSynthesizing = selectionReferenceActive && speechState.phase === "loading";
  const selectionPlaying = selectionReferenceActive && speechState.phase === "playing";
  const selectionSpeechActive = selectionSynthesizing || selectionPlaying;

  useEffect(() => {
    observeSpeech();
  }, []);

  const selectableTarget = useCallback((target: EventTarget | null): HTMLElement | null => {
    if (!(target instanceof Element) || !containerRef.current?.contains(target)) return null;
    const element = target.closest<HTMLElement>("[data-caption-selectable]");
    return element && containerRef.current.contains(element) ? element : null;
  }, []);

  const clearSelectionGesture = useCallback(() => {
    const gesture = selectionRef.current;
    if (!gesture) return;
    window.clearTimeout(gesture.timer);
    selectionRef.current = null;
  }, []);

  const readSelectedText = useCallback((target: HTMLElement, playImmediately = false) => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
    const range = selection.getRangeAt(0);
    const anchor = selection.anchorNode instanceof Element ? selection.anchorNode : selection.anchorNode?.parentElement;
    const focus = selection.focusNode instanceof Element ? selection.focusNode : selection.focusNode?.parentElement;
    const anchorCaption = anchor?.closest<HTMLElement>("[data-caption-selectable]");
    const focusCaption = focus?.closest<HTMLElement>("[data-caption-selectable]");
    const rangeIntersectsTarget = range.intersectsNode(target);
    if (anchorCaption !== target && focusCaption !== target && !rangeIntersectsTarget) return;
    if (anchorCaption && focusCaption && anchorCaption !== focusCaption) return;
    const text = selection.toString().replace(/\s+/g, " ").trim();
    if (!text || text.length > 1000) return;
    if (interactiveSelectionEnabled) {
      setSelectedSpeechText(text);
      const rangeRect = range.getBoundingClientRect?.();
      const baseRect = rangeRect && (rangeRect.width > 0 || rangeRect.height > 0) ? rangeRect : target.getBoundingClientRect();
      const x = Math.min(Math.max(24, baseRect.left + baseRect.width / 2), window.innerWidth - 24);
      const y = baseRect.top >= 44
        ? baseRect.top - 36
        : Math.min(Math.max(8, window.innerHeight - 38), baseRect.bottom + 6);
      setSelectedSpeechPoint({ x, y });
      if (playImmediately) {
        setPlayingSelectionText(text);
        void speechPlayText(text).catch(() => {});
      }
    } else if (playImmediately) {
      void speechPlayText(text).catch(() => {});
    }
  }, [interactiveSelectionEnabled]);

  const caretRangeAtPoint = useCallback((x: number, y: number): Range | null => {
    const documentWithCaret = document as Document & {
      caretRangeFromPoint?: (x: number, y: number) => Range | null;
      caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    };
    const direct = documentWithCaret.caretRangeFromPoint?.(x, y);
    if (direct) return direct;
    const position = documentWithCaret.caretPositionFromPoint?.(x, y);
    if (!position) return null;
    const range = document.createRange();
    range.setStart(position.offsetNode, position.offset);
    range.collapse(true);
    return range;
  }, []);

  const caretRangeInTarget = useCallback((x: number, y: number, target: HTMLElement): Range | null => {
    const direct = caretRangeAtPoint(x, y);
    if (direct && target.contains(direct.startContainer)) return direct;
    const rect = target.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const clampedX = Math.min(Math.max(x, rect.left + 2), rect.right - 2);
    const clampedY = Math.min(Math.max(y, rect.top + 2), rect.bottom - 2);
    const clamped = caretRangeAtPoint(clampedX, clampedY);
    return clamped && target.contains(clamped.startContainer) ? clamped : null;
  }, [caretRangeAtPoint]);

  const selectRangeBetweenPoints = useCallback((startX: number, startY: number, endX: number, endY: number, target: HTMLElement) => {
    const start = caretRangeInTarget(startX, startY, target);
    const end = caretRangeInTarget(endX, endY, target);
    if (!start || !end) return;
    const selection = window.getSelection();
    if (!selection) return;
    const range = document.createRange();
    try {
      if (start.compareBoundaryPoints(Range.START_TO_START, end) <= 0) {
        range.setStart(start.startContainer, start.startOffset);
        range.setEnd(end.startContainer, end.startOffset);
      } else {
        range.setStart(end.startContainer, end.startOffset);
        range.setEnd(start.startContainer, start.startOffset);
      }
      selection.removeAllRanges();
      selection.addRange(range);
    } catch {
      // A caption can be replaced while the native gesture is in flight.
      selection.removeAllRanges();
    }
  }, [caretRangeInTarget]);

  const selectWordAtPoint = useCallback((x: number, y: number, target: HTMLElement) => {
    const range = caretRangeInTarget(x, y, target);
    const node = range?.startContainer;
    if (!range || !node || !target.contains(node)) return;
    let textNode: Node | null = node;
    while (textNode && textNode.nodeType !== Node.TEXT_NODE) {
      textNode = textNode.firstChild;
    }
    if (!textNode || textNode.nodeType !== Node.TEXT_NODE) return;
    const text = textNode.textContent ?? "";
    const offset = Math.min(range.startOffset, text.length);
    const stopRe = /[，。！？；：、“”‘’（）《》、,.!?;:\s]/;
    let start = offset;
    let end = offset;
    while (start > 0 && !stopRe.test(text[start - 1] ?? "")) start -= 1;
    while (end < text.length && !stopRe.test(text[end] ?? "")) end += 1;
    if (start === end) return;
    const word = document.createRange();
    word.setStart(textNode, start); word.setEnd(textNode, end);
    const selection = window.getSelection();
    selection?.removeAllRanges(); selection?.addRange(word);
  }, [caretRangeInTarget]);

  const beginSelection = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest(".selection-speech-button, .caption-speaker-wrap")) {
      return;
    }
    if ((blendsWithBackground && immersiveSpeechOnly && !selectionSpeechMode) || event.button !== 0 || !interactiveSelectionEnabled) return;
    const target = selectableTarget(event.target);
    if (!target) {
      setSelectedSpeechText("");
      return;
    }
    const now = performance.now();
    const prevTap = lastTapRef.current;
    const isDoubleClick = event.detail >= 2 || (
      prevTap.target === target &&
      now - prevTap.time <= 380 &&
      Math.hypot(event.clientX - prevTap.x, event.clientY - prevTap.y) <= 12
    );
    lastTapRef.current = isDoubleClick
      ? { time: 0, x: 0, y: 0, target: null }
      : { time: now, x: event.clientX, y: event.clientY, target };
    const timer = window.setTimeout(() => {
      const gesture = selectionRef.current;
      if (!gesture || gesture.pointerId !== event.pointerId) return;
      gesture.longPress = true;
      const currentSelection = window.getSelection();
      if (!currentSelection || currentSelection.isCollapsed) {
        selectWordAtPoint(gesture.startX, gesture.startY, gesture.target);
      }
    }, 450);
    if (!isDoubleClick) {
      window.getSelection()?.removeAllRanges();
    }
    setSelectedSpeechText("");
    selectionRef.current = { pointerId: event.pointerId, startedAt: now, startX: event.clientX,
      startY: event.clientY, target, moved: false, longPress: false, doubleClick: isDoubleClick, timer };
  }, [blendsWithBackground, immersiveSpeechOnly, selectionSpeechMode, interactiveSelectionEnabled, selectableTarget, selectWordAtPoint]);

  const moveSelection = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = selectionRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const distance = Math.hypot(event.clientX - gesture.startX, event.clientY - gesture.startY);
    if (distance > 4) {
      gesture.moved = true;
      if (!gesture.longPress) {
        window.clearTimeout(gesture.timer);
      }
      selectRangeBetweenPoints(gesture.startX, gesture.startY, event.clientX, event.clientY, gesture.target);
    }
  }, [selectRangeBetweenPoints]);

  const finishSelection = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const gesture = selectionRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    window.clearTimeout(gesture.timer);
    selectionRef.current = null;
    if (gesture.doubleClick && !gesture.moved) {
      const currentSelection = window.getSelection();
      if (!currentSelection || currentSelection.isCollapsed) {
        selectWordAtPoint(event.clientX, event.clientY, gesture.target);
      }
    }
    window.setTimeout(() => readSelectedText(gesture.target, false), 0);
    event.stopPropagation();
  }, [readSelectedText, selectWordAtPoint]);

  const handleDoubleClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (!interactiveSelectionEnabled) return;
    const target = selectableTarget(event.target);
    if (!target) return;
    const currentSelection = window.getSelection();
    if (!currentSelection || currentSelection.isCollapsed) {
      selectWordAtPoint(event.clientX, event.clientY, target);
    }
    window.setTimeout(() => readSelectedText(target, false), 0);
  }, [interactiveSelectionEnabled, selectableTarget, selectWordAtPoint, readSelectedText]);

  useEffect(() => {
    if (!interactiveSelectionEnabled) {
      clearSelectionGesture();
      nativeSelectionRef.current = null;
      window.getSelection()?.removeAllRanges();
      setSelectedSpeechText("");
    }
  }, [interactiveSelectionEnabled, clearSelectionGesture]);

  useEffect(() => () => clearSelectionGesture(), [clearSelectionGesture]);

  // Reconnects or clearing subtitles can invalidate DOM ranges. Preserve an
  // active selection while live text streams in unless the selected caption
  // node itself was removed from the DOM.
  useEffect(() => {
    const activeTarget = nativeSelectionRef.current?.target ?? selectionRef.current?.target;
    if (blocks.length > 0 && (!activeTarget || activeTarget.isConnected)) return;
    nativeSelectionRef.current = null;
    window.getSelection()?.removeAllRanges();
    setSelectedSpeechText("");
  }, [blockLayoutKey, blocks.length]);

  useEffect(() => {
    if (!isTauri || !blendsWithBackground || (immersiveSpeechOnly && !selectionSpeechMode)) return;
    let disposed = false;
    let remove: (() => void) | undefined;
    void listen<{ deltaY: number; x?: number; y?: number }>("immersive-wheel", event => {
      if (disposed || !containerRef.current || !Number.isFinite(event.payload.deltaY)) return;
      if (typeof event.payload.x === "number" && typeof event.payload.y === "number") {
        const rect = containerRef.current.getBoundingClientRect();
        if (
          event.payload.x < rect.left ||
          event.payload.x >= rect.right ||
          event.payload.y < rect.top ||
          event.payload.y >= rect.bottom
        ) {
          return;
        }
      }
      const delta = Math.max(-1200, Math.min(1200, event.payload.deltaY));
      containerRef.current.scrollBy({ top: delta, behavior: "auto" });
      if (delta < 0) { scroll.beginReading(containerRef.current); setReadingHistory(true); }
      else if (delta > 0) { scroll.userIntent(containerRef.current, "down"); setReadingHistory(!scroll.isFollowing()); }
    }).then(unlisten => { if (disposed) unlisten(); else remove = unlisten; }).catch(() => {});
    return () => { disposed = true; remove?.(); };
  }, [blendsWithBackground, immersiveSpeechOnly, selectionSpeechMode, scroll, setReadingHistory]);

  // In immersive mode the native caption window is click-through, so the
  // Windows hook recreates a text selection using viewport-local caret points.
  // The same final-lane validation is used as ordinary DOM selection, and no
  // selection text crosses the IPC boundary.
  useEffect(() => {
    if (!isTauri || !blendsWithBackground || (immersiveSpeechOnly && !selectionSpeechMode) || !selectionSpeechMode) return;
    let disposed = false;
    const removes: Array<() => void> = [];
    const start = (payload: ImmersiveSelectionPoint) => {
      if (disposed || !Number.isFinite(payload.x) || !Number.isFinite(payload.y)) return;
      const target = selectableTarget(document.elementFromPoint(payload.x, payload.y));
      if (!target || !containerRef.current?.contains(target)) return;
      window.getSelection()?.removeAllRanges();
      setSelectedSpeechText("");
      nativeSelectionRef.current = {
        startX: payload.x,
        startY: payload.y,
        target,
        generation: payload.generation,
      };
      selectWordAtPoint(payload.x, payload.y, target);
    };
    const move = (payload: ImmersiveSelectionPoint) => {
      const gesture = nativeSelectionRef.current;
      if (!gesture || gesture.generation !== payload.generation) return;
      selectRangeBetweenPoints(gesture.startX, gesture.startY, payload.x, payload.y, gesture.target);
    };
    const end = (payload: ImmersiveSelectionPoint) => {
      const gesture = nativeSelectionRef.current;
      nativeSelectionRef.current = null;
      if (!gesture || gesture.generation !== payload.generation) return;
      selectRangeBetweenPoints(gesture.startX, gesture.startY, payload.x, payload.y, gesture.target);
      window.setTimeout(() => readSelectedText(gesture.target), 0);
    };
    const attach = async <T,>(name: string, handler: (payload: T) => void) => {
      try {
        const remove = await listen<T>(name, event => handler(event.payload));
        if (disposed) remove();
        else removes.push(remove);
      } catch {
        // Native input is best-effort; the caption remains click-through.
      }
    };
    void attach<ImmersiveSelectionPoint>("immersive-selection-start", start);
    void attach<ImmersiveSelectionPoint>("immersive-selection-move", move);
    void attach<ImmersiveSelectionPoint>("immersive-selection-end", end);
    return () => {
      disposed = true;
      nativeSelectionRef.current = null;
      removes.forEach(remove => remove());
      window.getSelection()?.removeAllRanges();
    };
  }, [blendsWithBackground, immersiveSpeechOnly, selectionSpeechMode, readSelectedText, selectableTarget,
    selectRangeBetweenPoints, selectWordAtPoint]);

  useEffect(() => {
    if (!isTauri || !blendsWithBackground || (immersiveSpeechOnly && !selectionSpeechMode) || !selectionSpeechMode) return;
    let disposed = false;
    let remove: (() => void) | undefined;
    let timer: number | undefined;
    void listen<string>("immersive-input-error", () => {
      if (disposed) return;
      setNativeInputError(true);
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => setNativeInputError(false), 5000);
    }).then(unlisten => { if (disposed) unlisten(); else remove = unlisten; }).catch(() => {});
    return () => { disposed = true; remove?.(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [blendsWithBackground, immersiveSpeechOnly, selectionSpeechMode]);

  // The owner may expand/trim its history projection. Notify before paint so
  // that replacement shares this reading intent and its existing row anchor.
  useLayoutEffect(() => { onReadingHistoryChange?.(readingHistory); }, [onReadingHistoryChange, readingHistory]);
  useLayoutEffect(() => () => onReadingHistoryChange?.(false), [onReadingHistoryChange]);

  useEffect(() => {
    // A thumb can be released outside this viewport, before its last scroll event.
    const release = (event: Event) => {
      const element = containerRef.current;
      if (element) {
        const press = scrollbarPress.current;
        const pointer = event.type === "blur" ? null : event as PointerEvent;
        if (!press || pointer?.pointerId === undefined || pointer.pointerId === press.id) {
          scrollbarPress.current = null;
          const releasedDownGutter = !!(press && pointer?.type === "pointerup" && pointer.pointerType === "mouse" &&
            pointer.button === 0 && pointer.clientY > press.y &&
            hitsVerticalScrollbar(element, pointer.clientX, pointer.clientY));
          const wasDraggingScrollbar = scroll.isDraggingScrollbar();
          scroll.pointerUp(element, releasedDownGutter);
          if (wasDraggingScrollbar) setReadingHistory(!scroll.isFollowing());
        }
      }
      const gesture = selectionRef.current;
      if (gesture) {
        window.clearTimeout(gesture.timer);
        selectionRef.current = null;
        window.setTimeout(() => readSelectedText(gesture.target, false), 0);
      }
    };
    window.addEventListener("pointerup", release, true);
    window.addEventListener("pointercancel", release, true);
    window.addEventListener("blur", release);
    return () => {
      window.removeEventListener("pointerup", release, true);
      window.removeEventListener("pointercancel", release, true);
      window.removeEventListener("blur", release);
    };
  }, [scroll, setReadingHistory, readSelectedText]);

  useLayoutEffect(() => {
    if (containerRef.current) scroll.reflow(containerRef.current);
  }, [readingHistory, viewportHeight, showSubtitleDividers, showTimestamps, audioInput, scroll]);

  useLayoutEffect(() => {
    if (previousModeRef.current === displayMode) return;
    previousModeRef.current = displayMode;
    modeChangedRef.current = true;
    if (containerRef.current) scroll.displayChanged(containerRef.current);
  }, [displayMode, scroll]);

  // Explicit follow intent wins even if a display-mode change shares this
  // render. Later row-size observations keep it pinned as compact lanes settle.
  useLayoutEffect(() => {
    if (previousFollowRequest.current === followTailRequest) return;
    previousFollowRequest.current = followTailRequest;
    if (containerRef.current) {
      scroll.followTail(containerRef.current);
      containerRef.current.focus({ preventScroll: true });
    }
  }, [followTailRequest, scroll]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const newBlock = blocks.length !== prevBlockCountRef.current;
    prevBlockCountRef.current = blocks.length;
    // Do not overwrite the new mode's sentence anchor with a second passive
    // effect in the same render. Real subsequent text still follows the tail.
    if (modeChangedRef.current) { modeChangedRef.current = false; return; }
    scroll.contentChanged(element, newBlock && motionEnabled ? "smooth" : "instant", motionEnabled);
  }, [blocks.length, lastTextLength, fontSize, fontFamily, alignment, blendsWithBackground, immersiveTextStyle, immersiveTextBold, motionEnabled, displayMode, scroll]);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!element) return;
    const resized = () => {
      const height = Math.round(element.clientHeight);
      if (height > 0) setViewportHeight(height);
      scroll.reflow(element);
    };
    resized();
    return observeTimelineResize(element, resized);
  }, [scroll, blockLayoutKey]);

  return (
    <div
      ref={containerRef}
      tabIndex={0}
      onWheel={(event) => {
        scroll.finishScrollbarRelease();
        if (event.deltaY < 0) {
          scroll.beginReading(event.currentTarget);
          setReadingHistory(true);
        } else if (event.deltaY > 0) {
          scroll.userIntent(event.currentTarget, "down");
          // A downward gesture at the bottom also closes history when short
          // content has no scrollbar and would not emit a scroll event.
          scroll.followIfAtTail(event.currentTarget);
          setReadingHistory(!scroll.isFollowing());
        }
      }}
      onPointerDownCapture={beginSelection}
      onPointerMoveCapture={moveSelection}
      onPointerUpCapture={finishSelection}
      onPointerCancelCapture={finishSelection}
      onDoubleClick={handleDoubleClick}
      onTouchStart={(event) => {
        touchStartYRef.current = event.touches[0]?.clientY ?? null;
        scroll.endUserIntent();
      }}
      onTouchMove={(event) => {
        const y = event.touches[0]?.clientY;
        if (touchStartYRef.current !== null && y !== undefined && y - touchStartYRef.current > 2) {
          scroll.beginReading(event.currentTarget);
          setReadingHistory(true);
          touchStartYRef.current = y;
        } else if (touchStartYRef.current !== null && y !== undefined && y - touchStartYRef.current < -2) {
          scroll.userIntent(event.currentTarget, "down");
          scroll.followIfAtTail(event.currentTarget);
          setReadingHistory(!scroll.isFollowing());
          touchStartYRef.current = y;
        }
      }}
      onTouchEnd={() => { touchStartYRef.current = null; scroll.endUserIntent(); }}
      onTouchCancel={() => { touchStartYRef.current = null; scroll.endUserIntent(); }}
      onPointerDown={(event) => {
        const scrollbar = event.target === event.currentTarget && event.pointerType === "mouse" &&
          event.button === 0 && event.isPrimary !== false && hitsVerticalScrollbar(event.currentTarget, event.clientX);
        scrollbarPress.current = scrollbar ? { id: event.pointerId, y: event.clientY } : null;
        scroll.pointerDown(event.currentTarget, scrollbar);
      }}
      onPointerMove={(event) => { if (event.buttons !== 0) scroll.pointerMove(event.currentTarget); }}
      onKeyDown={(event) => {
        scroll.finishScrollbarRelease();
        if (event.key === "Home") {
          event.preventDefault();
          scroll.readFromStart(event.currentTarget);
          setReadingHistory(true);
        } else if (["ArrowUp", "PageUp"].includes(event.key) || (event.key === " " && event.shiftKey)) {
          scroll.beginReading(event.currentTarget);
          setReadingHistory(true);
        } else if (event.key === "End") {
          event.preventDefault();
          scroll.followTail(event.currentTarget);
          setReadingHistory(false);
        } else if (["ArrowDown", "PageDown", " "].includes(event.key)) {
          scroll.userIntent(event.currentTarget, "down");
          scroll.followIfAtTail(event.currentTarget);
          setReadingHistory(!scroll.isFollowing());
        }
      }}
      onScroll={(event) => {
        scroll.scrolled(event.currentTarget);
        // Hiding the reading footer lengthens the track under the held thumb.
        // Publish the return to live after release, when the track can resize.
        const following = scroll.isFollowing();
        if (!following || !scroll.isDraggingScrollbar()) setReadingHistory(!following);
      }}
      onScrollEnd={() => scroll.finishScrollbarRelease()}
      className={`overlay-timeline ${timelineClassName(blendsWithBackground)}${blendsWithBackground && immersiveSpeechOnly ? " overlay-timeline--speech-only" : ""}`}
      style={{
        display: "flex", flexDirection: "column",
        position: "relative",
        overscrollBehavior: "contain", overflowAnchor: "none",
        // Native window hit testing is opened for speaker-only immersive mode
        // so the button can be reached. Keep the timeline itself inert and
        // opt the speaker wrapper back in via caption-speech.css, unless
        // selection speech mode is active.
        pointerEvents: blendsWithBackground && immersiveSpeechOnly && !selectionSpeechMode ? "none" : undefined,
      }}
    >
      {nativeInputError && blendsWithBackground && !immersiveSpeechOnly && <span role="alert" style={{ position: "absolute", left: 8, bottom: 6,
        zIndex: 4, pointerEvents: "none", padding: "3px 8px", borderRadius: 6,
        color: "#fff", background: "rgba(40, 40, 40, 0.86)", fontSize: 12 }}>
        选择朗读暂不可用
      </span>}
      {interactiveSelectionEnabled && selectedSpeechText && <button type="button"
        aria-label={selectionSynthesizing ? "正在合成语音" : selectionPlaying ? "正在播放" : "朗读选中内容"}
        title={selectionSynthesizing ? "正在合成语音（点击停止）" : selectionPlaying ? "正在播放（点击停止）" : "朗读选中内容"}
        aria-pressed={selectionSpeechActive}
        aria-busy={selectionSynthesizing || undefined}
        className={`selection-speech-button${selectionSynthesizing ? " selection-speech-button--loading" : selectionPlaying ? " selection-speech-button--playing" : ""}`}
        style={{ left: selectedSpeechPoint.x, top: selectedSpeechPoint.y }}
        onMouseDown={event => { event.preventDefault(); event.stopPropagation(); }}
        onPointerDown={event => { event.preventDefault(); event.stopPropagation(); }}
        onClick={() => {
          if (selectionSpeechActive) {
            void speechStop().catch(() => {});
          } else {
            setPlayingSelectionText(selectedSpeechText);
            void speechPlayText(selectedSpeechText).catch(() => {});
          }
        }}>
        <SpeechStatusIcon phase={selectionSynthesizing ? "loading" : selectionPlaying ? "playing" : "idle"} />
      </button>}
      {blocks.map((block, index) => {
        const isLast = index === blocks.length - 1;
        // Following keeps completed long utterances in the same bounded tail
        // as the live sentence. Deliberate reading opens either kind of row;
        // it does not confirm or retain a replaceable live draft.
        const compact = !readingHistory;
        // Only a sentence that appears for the first time animates in. A
        // committed utterance replaces the live row it was already visible as,
        // so animating it again would blink the text the user is reading.
        const sourceColor = block.audioSource === "microphone" ? microphoneColor : color;
        const entering = !keepTextOpaque && block.presentation === "live";
        // Two independent live sources share the visible lane budget, so a
        // long microphone preview cannot push system speech out of view.
        const liveSeparatorHeight = showSubtitleDividers && !blendsWithBackground
          ? Math.max(0, liveBlockCount - 1) * (SEPARATOR_MARGIN_Y * 2 + 1) : 0;
        const blockViewportHeight = viewportHeight === null ? null
          : compact && block.presentation === "live" && liveBlockCount > 1
            ? (viewportHeight - liveSeparatorHeight) / liveBlockCount : viewportHeight;
        const timestamp = showTimestamps && block.createdAt !== null
          ? block.createdAt : null;
        // Source icons follow the input selection; confirmation times follow
        // their own preference. Partitioned lanes already show a column header.
        const showSource = !hideSourceBadge && block.audioSource != null && (microphoneEnabled || block.audioSource === "microphone");
        const inlineSource = showSource && timestamp === null
          && (!microphoneEnabled || blockViewportHeight !== null && blockViewportHeight < 80);
        const tintReference = mixedSources && (microphoneEnabled || block.audioSource === "microphone");
        const hasMetadata = (showSource && !inlineSource) || timestamp !== null;
        const metadataColor = blendsWithBackground ? "rgba(255,255,255,0.95)" : "rgba(255,255,255,0.6)";
        const sourceIndicator = showSource && <span className="subtitle-audio-source" role="img"
          aria-label={block.audioSource === "system" ? I18N.settings.audioInputSystem : I18N.settings.audioInputMicrophone}
          title={block.audioSource === "system" ? I18N.settings.audioInputSystem : I18N.settings.audioInputMicrophone}
          style={{ display: "inline-flex", alignItems: "center", fontSize: blendsWithBackground ? 16 : 14, flexShrink: 0,
            color: metadataColor }}>
          <Icon name={block.audioSource === "system" ? "speaker" : "microphone"}
            style={{ filter: blendsWithBackground ? IMMERSIVE_ICON_FILTER : undefined }} />
        </span>;
        const metadataHeight = hasMetadata ? METADATA_HEIGHT : 0;
        const availableLaneHeight = blockViewportHeight === null ? null
          : blockViewportHeight - paddingTop - paddingBottom - metadataHeight - (block.source !== null && block.translation !== null ? laneGap : 0);
        // When the original has not arrived, the translation owns the full
        // viewport rather than reserving height for an absent reference lane.
        const budgetMode = displayMode === "bilingual" && block.source === null ? "translation" : displayMode;
        const budget = subtitleLaneBudget(budgetMode, block.translation !== null, availableLaneHeight, fontSize,
          isLast && laneMeasurements.blockId === block.id ? laneMeasurements : null);
        // A new sentence must not collapse the previous phrase to its last
        // word. Every following row keeps the viewport's bounded lane budget;
        // the timeline's outer scroll chooses which rows remain in view.
        return (
          <div
            key={block.id}
            data-utterance-id={block.id}
            className={entering ? "relative subtitle-row subtitle-block" : "relative subtitle-row"}
            style={{
              // Short output stays at the reading edge instead of hanging
              // beneath the controls. Auto margin yields to zero once the
              // history overflows, keeping every sentence scrollable.
              marginTop: index === 0 ? "auto" : undefined,
              flexShrink: 0,
              paddingLeft: 10,
              paddingRight: 10,
              paddingTop,
              paddingBottom: tight ? 1 : isLast ? LAST_BLOCK_PADDING_Y : BLOCK_PADDING_Y,
              // New blocks settle in with a brief rise; the class runs
              // the animation once on mount (the key is stable per block, so
              // streaming text updates do not re-trigger it) and is skipped
              // when motion is off.
            }}
          >
            {hasMetadata && <div className="subtitle-metadata" style={{
              display: "flex", alignItems: "center", gap: 7, height: 18, marginBottom: 4,
              justifyContent: alignment === "center" ? "center" : alignment === "right" ? "flex-end" : "flex-start",
              color: metadataColor,
              textShadow: blendsWithBackground ? immersiveTextShadow(immersiveTextStyle, 13) : undefined,
            }}>
              {sourceIndicator}
              {timestamp !== null && <time className="subtitle-timestamp" dateTime={new Date(timestamp).toISOString()}
                style={{ fontSize: blendsWithBackground ? 13 : 12, lineHeight: "18px", fontWeight: blendsWithBackground ? 500 : 400,
                  fontFamily: "var(--mimi-ui-font)", fontVariantNumeric: "tabular-nums", letterSpacing: "0.02em" }}>
                {formatTimestamp(timestamp)}
              </time>}
            </div>}
            <div style={{ display: "flex", alignItems: "flex-start", gap: inlineSource ? 6 : 0 }}>
            {inlineSource && <span style={{ paddingTop: 4, display: "inline-flex" }}>{sourceIndicator}</span>}
            <div style={{ display: "flex", flexDirection: "column", gap: laneGap, minWidth: 0, flex: 1 }}>
              {block.source !== null && displayMode !== "translation" ? (
                <Lane
                  text={block.source}
                  kind="source"
                  lines={compact && budget.source > 0 ? budget.source : null}
                  fontFamily={resolvedFontFamily}
                  fontSize={fontSize}
                  alignment={alignment}
                  displayMode={displayMode}
                  color={sourceColor}
                  tintReference={tintReference}
                  blendsWithBackground={blendsWithBackground}
                  immersiveTextStyle={immersiveTextStyle}
                  immersiveTextBold={immersiveTextBold}
                  motionEnabled={motionEnabled}
                  entering={entering}
                  keepTextOpaque={keepTextOpaque}
                  preserveLineBreaks={preserveLiveLineBreaks && block.presentation === "live"}
                  selectable={interactiveSelectionEnabled}
                  onMeasure={isLast ? measureSource : undefined}
                />
              ) : null}
              {block.translation !== null && displayMode !== "original" ? (
                <Lane
                  text={block.translation}
                  kind="translation"
                  lines={compact && budget.translation > 0 ? budget.translation : null}
                  fontFamily={resolvedFontFamily}
                  fontSize={fontSize}
                  alignment={alignment}
                  displayMode={displayMode}
                  color={sourceColor}
                  tintReference={tintReference}
                  blendsWithBackground={blendsWithBackground}
                  immersiveTextStyle={immersiveTextStyle}
                  immersiveTextBold={immersiveTextBold}
                  motionEnabled={motionEnabled}
                  entering={entering}
                  keepTextOpaque={keepTextOpaque}
                  preserveLineBreaks={preserveLiveLineBreaks && block.presentation === "live"}
                  selectable={interactiveSelectionEnabled}
                  onMeasure={isLast ? measureTranslation : undefined}
                />
              ) : null}
            </div>
            {block.translation !== null && displayMode !== "original" && (block.speechReference || (block.createdAt !== null && block.presentation !== "live")) && <CaptionSpeaker reference={block.speechReference ?? `${block.audioSource ?? "system"}:${block.createdAt}`} />}
            </div>
            {/* The separator scrolls with the sentence above;
                Immersive Mode keeps space only. */}
            {showSubtitleDividers && !isLast && !blendsWithBackground ? (
              <div
                aria-hidden="true"
                className="subtitle-separator"
                style={{
                  height: 1,
                  width: "100%",
                  margin: `${SEPARATOR_MARGIN_Y}px auto`,
                }}
              />
            ) : null}
          </div>
        );
      })}
    </div>
  );
});

interface LaneProps {
  text: string;
  kind: "source" | "translation";
  /** Visual lines to keep, newest text first in view; `null` renders the whole
   * confirmed sentence when the user is reading history. */
  lines: number | null;
  fontSize: number;
  fontFamily: string;
  alignment: SubtitleAlignment;
  displayMode: SettingsSnapshot["subtitleDisplayMode"];
  color: SubtitleColor;
  blendsWithBackground: boolean;
  immersiveTextStyle?: ImmersiveTextStyle;
  immersiveTextBold?: boolean;
  motionEnabled: boolean;
  /** Runs the lane fade only for text that was not on screen before. */
  entering: boolean;
  hidden?: boolean;
  onMeasure?: (height: number) => void;
  tintReference?: boolean;
  keepTextOpaque?: boolean;
  preserveLineBreaks?: boolean;
  selectable?: boolean;
}

const Lane = memo(function Lane({
  text,
  kind,
  lines,
  fontSize,
  fontFamily,
  alignment,
  displayMode,
  color,
  blendsWithBackground,
  immersiveTextStyle = "outline",
  immersiveTextBold = true,
  motionEnabled,
  entering,
  hidden = false,
  onMeasure,
  tintReference = false,
  keepTextOpaque = false,
  preserveLineBreaks = false,
  selectable = false,
}: LaneProps) {
  const textStyle = subtitleTextStyle({ fontSize, fontFamily, displayMode, kind, color,
    blendsWithBackground, immersiveTextStyle, immersiveTextBold, tintReference, keepTextOpaque, preserveLineBreaks });
  const lineHeightPx = subtitleLineHeight(textStyle.fontSize);
  const backdrop = immersiveBackdropStyle(blendsWithBackground, immersiveTextStyle);
  const content = backdrop ? <span className="subtitle-backdrop" style={backdrop}>{text}</span> : text;

  if (lines === null) {
    return (
      <span
        {...(__MIMI_DEVELOPMENT_BUILD__ ? { "data-debug-lane": kind } : {})}
        data-caption-selectable={selectable ? "true" : undefined}
        className={entering ? "block min-w-0 subtitle-lane" : "block min-w-0"}
        hidden={hidden}
        style={{ textAlign: alignment, ...textStyle, display: hidden ? "none" : undefined,
          ...(selectable ? { userSelect: "text", cursor: "text" } : {}) }}
      >
        {content}
      </span>
    );
  }

  return (
    <CompactLane
      text={text}
      kind={kind}
      lines={lines}
      lineHeightPx={lineHeightPx}
      alignment={alignment}
      textStyle={textStyle}
      motionEnabled={motionEnabled}
      entering={entering}
      hidden={hidden}
      onMeasure={onMeasure}
      selectable={selectable}
      backdrop={backdrop}
    />
  );
});

interface CompactLaneProps {
  text: string;
  kind: "source" | "translation";
  lines: number;
  lineHeightPx: number;
  motionEnabled: boolean;
  entering: boolean;
  alignment: SubtitleAlignment;
  hidden?: boolean;
  onMeasure?: (height: number) => void;
  textStyle: ReturnType<typeof subtitleTextStyle>;
  selectable?: boolean;
  backdrop?: ReturnType<typeof immersiveBackdropStyle>;
}

/**
 * A lane that keeps only its newest `lines` visual lines. The full text is laid
 * out by the browser and anchored to the bottom, so the line breaker, CJK
 * wrapping, and font metrics stay the platform's job; the viewport clips the
 * old content from the top. A continuation marker appears only once the text
 * actually overflows, and the accessible name stays the full sentence.
 */
function CompactLane({
  text,
  kind,
  lines,
  lineHeightPx,
  motionEnabled,
  entering,
  alignment,
  textStyle,
  hidden = false,
  onMeasure,
  selectable = false,
  backdrop,
}: CompactLaneProps) {
  // Compact presentation can abbreviate extreme exact repetition. Keep the
  // original text for accessibility and the unabridged reading-mode lane.
  const displayText = useMemo(() => compactRepetition(text), [text]);
  const viewportRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLSpanElement>(null);
  const { overflowed, innerHeight } = useLaneOverflow(viewportRef, onMeasure);
  const maximumHeight = Math.round(lines * lineHeightPx);
  // Let the text glide upward when a new line pushes it instead of jumping.
  useRollupGlide(innerRef, innerHeight, maximumHeight, motionEnabled);
  return (
    <div
      ref={viewportRef}
      {...(__MIMI_DEVELOPMENT_BUILD__ ? { "data-debug-lane": kind } : {})}
      data-caption-selectable={selectable ? "true" : undefined}
      aria-label={text}
      aria-hidden={hidden || undefined}
      hidden={hidden}
      style={{
        display: hidden ? "none" : "flex",
        flexDirection: "column",
        justifyContent: "flex-end",
        position: "relative",
        // Before measurement, normal flow gives short text its actual height;
        // the same bottom-aligned limit already clips long text from the top.
        // Later measurements retain the existing explicit clipping/glide path.
        height: innerHeight > 0 ? Math.min(innerHeight, maximumHeight) : undefined,
        maxHeight: maximumHeight,
        overflow: "hidden",
        ...(selectable ? { userSelect: "text", cursor: "text" } : {}),
      }}
    >
      <span
        ref={innerRef}
        className={entering ? "subtitle-lane" : undefined}
        aria-hidden="true"
        style={{
          position: innerHeight > 0 ? "absolute" : "relative",
          flexShrink: 0,
          left: 0,
          right: 0,
          // Text starts on the first line while it fits; once it fills the
          // budget the same element stays pinned to the bottom so new content
          // grows upward and the old content rolls off the top.
          ...(overflowed ? { bottom: 0 } : { top: 0 }),
          textAlign: alignment,
          ...textStyle,
          ...(selectable ? { userSelect: "text", cursor: "text" } : {}),
        }}
      >
        {backdrop ? <span className="subtitle-backdrop" style={backdrop}>{displayText}</span> : displayText}
      </span>
    </div>
  );
}

/** Whether the lane's text overflows its budget, plus its laid-out height. */
function useLaneOverflow(viewportRef: RefObject<HTMLDivElement | null>, onMeasure?: (height: number) => void): {
  overflowed: boolean;
  innerHeight: number;
} {
  const [measured, setMeasured] = useState({ overflowed: false, innerHeight: 0 });
  const reportHeight = useRef(onMeasure);
  useLayoutEffect(() => { reportHeight.current = onMeasure; });
  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    if (viewport === null) return;
    const measure = () => {
      const inner = viewport.firstElementChild;
      if (inner === null) return;
      const height = Math.round(inner.getBoundingClientRect().height);
      reportHeight.current?.(height);
      // Two pixels of hysteresis keep the marker from flickering on the exact
      // boundary while the text streams in.
      const overflowed = height > viewport.clientHeight + 2;
      setMeasured(previous => previous.innerHeight === height && previous.overflowed === overflowed
        ? previous
        : { overflowed, innerHeight: height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    // The viewport pins the height, so streaming text growth shows up on the
    // inner element; a font or width change shows up on the viewport.
    observer.observe(viewport);
    const inner = viewport.firstElementChild;
    if (inner !== null) observer.observe(inner);
    return () => observer.disconnect();
  }, [viewportRef]);
  return measured;
}

/**
 * Bottom-anchored text moves up by one line whenever it grows past the
 * budget. Shifting it back by the growth and releasing that offset turns the
 * jump into a short glide, which is what makes a roll-up feel continuous.
 */
function useRollupGlide(
  innerRef: RefObject<HTMLSpanElement | null>,
  innerHeight: number,
  maximumHeight: number,
  enabled: boolean,
): void {
  const previousSizeRef = useRef({ height: 0, maximumHeight });
  useLayoutEffect(() => {
    const inner = innerRef.current;
    const previous = previousSizeRef.current;
    previousSizeRef.current = { height: innerHeight, maximumHeight };
    if (inner === null) return;
    if (!enabled || innerHeight <= maximumHeight + 2 || previous.maximumHeight !== maximumHeight) {
      inner.style.transition = "none";
      inner.style.transform = "translateY(0)";
      return;
    }
    if (previous.height === 0 || innerHeight <= previous.height) return;
    // Only growth beyond the clip budget moves existing text. A chunk can
    // cross from one fitting line to several overflowing lines at once.
    // Restore its previous position with a positive offset, then slide up.
    const shift = Math.max(0, innerHeight - maximumHeight)
      - Math.max(0, previous.height - maximumHeight);
    inner.style.transition = "none";
    inner.style.transform = `translateY(${shift}px)`;
    void inner.offsetHeight;
    inner.style.transition = "transform 180ms ease-out";
    inner.style.transform = "translateY(0)";
  }, [innerRef, innerHeight, maximumHeight, enabled]);
}

/** Confirmed subtitle time, in local HH:mm:ss; never a fabricated live clock. */
function formatTimestamp(createdAt: number): string {
  const date = new Date(createdAt);
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  const seconds = String(date.getSeconds()).padStart(2, "0");
  return `${hours}:${minutes}:${seconds}`;
}
