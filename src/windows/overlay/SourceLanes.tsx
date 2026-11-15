import { memo, useCallback, useMemo, useRef, useSyncExternalStore, type ComponentProps } from "react";
import { Timeline } from "./Timeline";
import { subtitleColorHex } from "../../lib/subtitleColor";
import { audioInputLabel } from "../../lib/audioInput";
import { effectiveUiLanguage, subscribeUiLanguage } from "../../lib/i18n";

type Props = ComponentProps<typeof Timeline> & { layout?: "vertical" | "horizontal" };

/** Render the existing Timeline independently for each selected source.
 * Keep keys stable across layout changes so scrolling/streaming state survives. */
export const SourceLanes = memo(function SourceLanes({ layout = "vertical", ...props }: Props) {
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
      const blocks = partition[source];
      return <section key={source} aria-label={audioInputLabel(source)}
        data-audio-source={source} style={{ display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0,
          borderTop: `2px solid ${subtitleColorHex(color)}`, paddingTop: 4 }}>
        <div style={{ color: subtitleColorHex(color), fontSize: 12, fontWeight: 600, flexShrink: 0, padding: "2px 12px 4px" }}>
          {audioInputLabel(source)}
        </div>
        {blocks.length ? <Timeline {...props} blocks={blocks} hasMixedSources={partition.system.length > 0 && partition.microphone.length > 0}
          onReadingHistoryChange={source === "system" ? systemReading : microphoneReading} />
          : <div role="status" style={{ color: subtitleColorHex(color), padding: "8px 12px", fontSize: props.fontSize,
              textAlign: props.alignment, overflow: "hidden" }}>等待{source === "system" ? "系统声音" : "麦克风人声"}…</div>}
      </section>;
    })}
  </div>;
});
