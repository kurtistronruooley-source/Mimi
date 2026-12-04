import { memo, useCallback, useMemo, useRef, useSyncExternalStore, type ComponentProps } from "react";
import { Timeline } from "./Timeline";
import { AudioLevelWave } from "./AudioLevelWave";
import { subtitleColorHex } from "../../lib/subtitleColor";
import { hexToRgba } from "../../lib/types";
import { effectiveUiLanguage, subscribeUiLanguage } from "../../lib/i18n";

type Props = ComponentProps<typeof Timeline> & {
  layout?: "vertical" | "horizontal";
  systemDirection?: string;
  microphoneDirection?: string;
  audioWaveActive?: boolean;
};

const SOURCE_LABELS = {
  system: { primary: "对方声音", detail: "（系统声音）", waiting: "等待对方声音…" },
  microphone: { primary: "我的声音", detail: "（麦克风）", waiting: "等待我的声音…" },
} as const;

/** Render the existing Timeline independently for each selected source.
 * Keep keys stable across layout changes so scrolling/streaming state survives. */
export const SourceLanes = memo(function SourceLanes({
  layout = "horizontal",
  systemDirection,
  microphoneDirection,
  audioWaveActive = false,
  ...props
}: Props) {
  useSyncExternalStore(subscribeUiLanguage, effectiveUiLanguage, effectiveUiLanguage);
  const reading = useRef({ system: false, microphone: false });
  const { onReadingHistoryChange } = props;
  const systemReading = useCallback((active: boolean) => {
    reading.current.system = active;
    onReadingHistoryChange?.(active || reading.current.microphone);
  }, [onReadingHistoryChange]);
  const microphoneReading = useCallback((active: boolean) => {
    reading.current.microphone = active;
    onReadingHistoryChange?.(active || reading.current.system);
  }, [onReadingHistoryChange]);
  const partition = useMemo(() => ({
    system: props.blocks.filter(block => (block.audioSource ?? "system") === "system"),
    microphone: props.blocks.filter(block => block.audioSource === "microphone"),
  }), [props.blocks]);
  const hasBoth = props.audioInput === "both" || (partition.system.length > 0 && partition.microphone.length > 0);
  const sources = hasBoth ? ["system", "microphone"] as const
    : [partition.microphone.length ? "microphone" : partition.system.length ? "system" : props.audioInput === "microphone" ? "microphone" : "system"] as const;
  return <div className="teacher-cui-source-lanes" data-layout={layout} style={{
    display: "grid", flex: "1 1 0", minHeight: 0, minWidth: 0, overflow: "hidden",
    gridTemplateColumns: layout === "horizontal" ? `repeat(${sources.length}, minmax(0, 1fr))` : "minmax(0, 1fr)",
    gridTemplateRows: layout === "vertical" ? `repeat(${sources.length}, minmax(0, 1fr))` : "minmax(0, 1fr)",
    gap: 8,
  }}>
    {sources.map(source => {
      const color = source === "system" ? props.color : props.microphoneColor ?? "yellow";
      const hex = subtitleColorHex(color);
      const blocks = partition[source];
      const label = SOURCE_LABELS[source];
      const direction = source === "system" ? systemDirection : microphoneDirection;
      return <section key={source} aria-label={`${label.primary}${label.detail}`}
        data-audio-source={source} style={{
          display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0,
          borderTop: `2px solid ${hex}`,
        }}>
        <div style={{
          display: "flex",
          alignItems: "center",
          gap: 7,
          flexShrink: 0,
          minWidth: 0,
          padding: "5px 12px",
          background: props.blendsWithBackground ? "transparent" : hexToRgba(hex, 0.1),
          borderRadius: props.blendsWithBackground ? undefined : "0 0 6px 6px",
        }}>
          <span aria-hidden="true" style={{
            width: 8,
            height: 8,
            borderRadius: 999,
            flexShrink: 0,
            background: hex,
            boxShadow: `0 0 8px ${hexToRgba(hex, 0.75)}`,
          }} />
          <span style={{
            display: "inline-flex",
            alignItems: "baseline",
            minWidth: 0,
            overflow: "hidden",
            whiteSpace: "nowrap",
            textOverflow: "ellipsis",
            textShadow: "0 1px 3px rgba(0,0,0,0.9)",
          }}>
            <strong style={{ color: hex, fontSize: 15, fontWeight: 800, letterSpacing: "0.02em" }}>
              {label.primary}
            </strong>
            <span style={{ color: hex, fontSize: 12, fontWeight: 600, opacity: 0.78 }}>
              {label.detail}
            </span>
          </span>
          <div style={{
            flex: "1 1 0",
            minWidth: 0,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "0 4px",
            overflow: "hidden",
          }}>
            <AudioLevelWave
              source={source}
              colorHex={hex}
              active={audioWaveActive}
              motionEnabled={props.motionEnabled}
            />
          </div>
          {direction && <span style={{
            flexShrink: 0,
            padding: "2px 8px",
            borderRadius: 999,
            fontSize: 11,
            lineHeight: "15px",
            fontWeight: 600,
            color: "rgba(255,255,255,0.92)",
            background: props.blendsWithBackground ? "rgba(0,0,0,0.45)" : "rgba(255,255,255,0.1)",
            border: "1px solid rgba(255,255,255,0.18)",
            whiteSpace: "nowrap",
          }}>{direction}</span>}
        </div>
        {blocks.length ? <Timeline {...props} blocks={blocks} hideSourceBadge
          // Partitioned lanes already separate system and microphone with headers;
          // keep bilingual originals white so original and translation stay distinct.
          hasMixedSources={false}
          onReadingHistoryChange={source === "system" ? systemReading : microphoneReading} />
          : <div role="status" style={{ color: hex, padding: "8px 12px", fontSize: props.fontSize,
              textAlign: props.alignment, overflow: "hidden" }}>{label.waiting}</div>}
      </section>;
    })}
  </div>;
});
