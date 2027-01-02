import { useRef } from "react";

interface Props {
  label: string;
  width: number;
  defaultWidth: number;
  zoom?: number;
  onResize: (width: number) => void;
}

const MIN = 40;
const MAX = 640;

/** Store widths at 100% so zooming never changes a user's adjustments. */
export default function ColumnResize({ label, width, defaultWidth, zoom = 1, onResize }: Props) {
  const start = useRef({ x: 0, width });
  const resize = (next: number) => onResize(Math.max(MIN, Math.min(MAX, Math.round(next))));
  return (
    <div
      className="column-resize"
      role="separator"
      tabIndex={0}
      aria-label={`Resize ${label}`}
      aria-orientation="vertical"
      aria-valuemin={MIN}
      aria-valuemax={MAX}
      aria-valuenow={Math.round(width)}
      title="Drag or use arrow keys to resize. Double-click or press Enter to reset."
      onDoubleClick={() => onResize(defaultWidth)}
      onKeyDown={(event) => {
        if (event.key === "Enter") onResize(defaultWidth);
        else if (event.key === "ArrowLeft") resize(width - 16);
        else if (event.key === "ArrowRight") resize(width + 16);
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onPointerDown={(event) => {
        // The grid under it would start a selection.
        event.stopPropagation();
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width };
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          resize(start.current.width + (event.clientX - start.current.x) / zoom);
        }
      }}
    />
  );
}
