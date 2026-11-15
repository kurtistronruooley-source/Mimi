import { APP_NAME } from "../../lib/appBrand";
import { QuotaStatus } from "../account/QuotaStatus";

/** Branding belongs above the captions, never in their replaceable live text. */
export function OverlayTitle() {
  return <h1 data-testid="overlay-product-title" title={APP_NAME} style={{
    margin: 0, minWidth: 0, flex: "1 1 auto", fontSize: 14, lineHeight: "18px",
    fontWeight: 600, color: "rgba(255,255,255,0.82)", whiteSpace: "nowrap",
    overflow: "hidden", textOverflow: "ellipsis", textAlign: "left",
    textShadow: "0 1px 3px rgba(0,0,0,0.85)",
  }}>{APP_NAME}<QuotaStatus compact /></h1>;
}
