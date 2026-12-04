import { APP_NAME } from "../../lib/appBrand";
import { QuotaStatus } from "../account/QuotaStatus";

interface OverlayTitleProps {
  /** Large centered livestream-ready header in normal overlay mode. */
  prominent?: boolean;
  /** Show compact quota inline (used in immersive floating pill). */
  showQuota?: boolean;
}

/** Branding belongs above the captions, never in their replaceable live text. */
export function OverlayTitle({ prominent = false, showQuota = false }: OverlayTitleProps) {
  return (
    <h1
      data-testid="overlay-product-title"
      title={APP_NAME}
      style={prominent ? {
        margin: 0,
        minWidth: 0,
        flex: "1 1 auto",
        fontSize: 20,
        lineHeight: "26px",
        fontWeight: 800,
        letterSpacing: "0.03em",
        color: "#ffffff",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        textAlign: "left",
        textShadow: "0 1px 4px rgba(0,0,0,0.95), 0 0 12px rgba(122,168,255,0.38)",
      } : {
        margin: 0,
        minWidth: 0,
        flex: "1 1 auto",
        fontSize: 18,
        lineHeight: "24px",
        fontWeight: 800,
        letterSpacing: "0.02em",
        color: "#ffffff",
        whiteSpace: "nowrap",
        overflow: "hidden",
        textOverflow: "ellipsis",
        textAlign: "left",
        textShadow: "0 1px 4px rgba(0,0,0,0.95), 0 0 10px rgba(0,0,0,0.7)",
      }}
    >
      {APP_NAME}
      {showQuota && <QuotaStatus compact />}
    </h1>
  );
}
