import { Icon, type IconName } from "../../components/Icon";
import { Tooltip } from "../../components/Tooltip";
import "./control-button.css";

interface ControlButtonProps {
  icon: IconName;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  busy?: boolean;
  active?: boolean;
  "data-testid"?: string;
}

/** 24×24 rounded control with a 10pt icon (matches `OverlayControlButton`). */
export function ControlButton({
  icon,
  label,
  onClick,
  disabled = false,
  busy = false,
  active = false,
  "data-testid": dataTestId,
}: ControlButtonProps) {
  return (
    <Tooltip label={label}>
      {(descriptionId, hovered) => (
        <button
          type="button"
          onClick={onClick}
          aria-label={label}
          aria-describedby={descriptionId}
          aria-busy={busy || undefined}
          aria-pressed={active || undefined}
          disabled={disabled || busy}
          data-testid={dataTestId}
          data-hovered={hovered || undefined}
          data-active={active || undefined}
          className="overlay-control-button flex items-center justify-center"
        >
          {busy ? <span className="overlay-control-button__busy" aria-hidden="true" /> : <Icon name={icon} />}
        </button>
      )}
    </Tooltip>
  );
}
