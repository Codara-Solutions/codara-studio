import { zoomPercent } from "./zoom-math";

// Minus, percent and plus: the zoom row every viewer's toolbar carries. The
// percent is also the reset to 100%. A Fit button follows only where fitting
// is something else than 100% (a PDF page's width, an image's pane). Docked,
// the toolbar lives in the pane chrome's pointer-none slot, so each control
// re-enables the pointer for itself.

export default function ZoomControl({
  zoom,
  onZoomOut,
  onZoomIn,
  onReset,
  onFit,
  fitLabel = "Fit",
  fitTitle = "Fit to view",
}: {
  zoom: number;
  onZoomOut: () => void;
  onZoomIn: () => void;
  onReset: () => void;
  /** Leave out where fit and 100% are the same level. */
  onFit?: () => void;
  fitLabel?: string;
  fitTitle?: string;
}) {
  return (
    <>
      <button type="button" className="spark-btn" style={buttonStyle} onClick={onZoomOut} title="Zoom out" aria-label="Zoom out">
        −
      </button>
      <button
        type="button"
        data-testid="viewer-zoom-level"
        onClick={onReset}
        title="Reset zoom to 100%"
        aria-label={`Zoom level ${zoomPercent(zoom)}, reset to 100%`}
        className="spark-zoom-level"
        style={levelStyle}
      >
        {zoomPercent(zoom)}
      </button>
      <button type="button" className="spark-btn" style={buttonStyle} onClick={onZoomIn} title="Zoom in" aria-label="Zoom in">
        +
      </button>
      {onFit && (
        <button
          type="button"
          className="spark-btn"
          style={{ ...buttonStyle, width: "auto", padding: "0 8px" }}
          onClick={onFit}
          title={fitTitle}
        >
          {fitLabel}
        </button>
      )}
    </>
  );
}

const buttonStyle: React.CSSProperties = {
  width: 24,
  height: 22,
  padding: 0,
  fontSize: 13,
  lineHeight: 1,
  flex: "0 0 auto",
  pointerEvents: "auto",
};

// Reads as the label it was; a button only to the pointer and keyboard.
const levelStyle: React.CSSProperties = {
  fontFamily: "var(--font-mono)",
  fontSize: "inherit",
  fontVariantNumeric: "tabular-nums",
  minWidth: 42,
  height: 22,
  padding: "0 2px",
  textAlign: "center",
  color: "inherit",
  border: "none",
  borderRadius: 4,
  cursor: "default",
  pointerEvents: "auto",
};
