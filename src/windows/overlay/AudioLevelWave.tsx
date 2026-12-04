import { memo, useEffect, useState } from "react";
import { hexToRgba } from "../../lib/types";
import { AUDIO_WAVE_BAR_COUNT, audioWaveStore, type AudioWaveSource } from "./audioWaveStore";
import "./audio-level-wave.css";

const EDGE_WEIGHTS = Array.from({ length: AUDIO_WAVE_BAR_COUNT }, (_, index) => {
  const edgeDistance = Math.min(index, AUDIO_WAVE_BAR_COUNT - 1 - index);
  if (edgeDistance === 0) return 0.52;
  if (edgeDistance === 1) return 0.78;
  return 1;
});
const EMPTY_BARS: readonly number[] = Object.freeze(new Array<number>(AUDIO_WAVE_BAR_COUNT).fill(0));

type Props = {
  source: AudioWaveSource;
  colorHex: string;
  active: boolean;
  motionEnabled?: boolean;
};

/** Real-time scrolling audio capture waveform for a single source lane header.
 * Subscribes directly to the shared audio-level store so 15 Hz meter ticks
 * never re-render the surrounding OverlayWindow or Timeline. */
export const AudioLevelWave = memo(function AudioLevelWave({
  source,
  colorHex,
  active,
  motionEnabled = true,
}: Props) {
  const [, setVersion] = useState(0);

  useEffect(() => {
    if (!active) {
      audioWaveStore.reset();
      return;
    }
    return audioWaveStore.subscribe(() => setVersion(v => (v + 1) & 0xffff));
  }, [active]);

  const bars = active ? audioWaveStore.bars(source) : EMPTY_BARS;
  const hasSound = active && bars.some(level => level > 0.02);

  return (
    <span
      className={`audio-level-wave${motionEnabled ? " audio-level-wave--animated" : ""}`}
      aria-hidden="true"
      data-testid={`audio-level-wave-${source}`}
      data-active={hasSound ? "true" : "false"}
    >
      {bars.map((level, index) => {
        const weighted = level * EDGE_WEIGHTS[index];
        const height = weighted > 0.02 ? Math.max(4, Math.round(3 + weighted * 15)) : 3;
        const opacity = weighted > 0.02 ? Math.min(1, 0.45 + weighted * 0.55) : 0.28;
        return (
          <span
            key={index}
            className="audio-level-wave__bar"
            style={{
              height,
              opacity,
              background: colorHex,
              boxShadow: weighted > 0.22 ? `0 0 6px ${hexToRgba(colorHex, 0.55)}` : undefined,
            }}
          />
        );
      })}
    </span>
  );
});
