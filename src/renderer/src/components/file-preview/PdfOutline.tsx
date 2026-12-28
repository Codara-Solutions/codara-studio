import { safeLink, type OutlineItem, type PdfDest } from "./pdfParts";

/** The PDF's own chapters beside its pages (View, Outline). */
export default function PdfOutline({ items, onOpen }: { items: OutlineItem[]; onOpen: (dest: PdfDest) => void }) {
  return (
    <nav className="codara-pdf-outline" aria-label="Outline">
      {items.map((item, index) => (
        <button
          key={index}
          type="button"
          title={item.title}
          style={{ paddingLeft: 10 + Math.min(item.depth, 6) * 12 }}
          onClick={() => {
            const url = safeLink(item.url);
            if (item.dest) onOpen(item.dest);
            else if (url) void window.spark.openExternal(url);
          }}
        >
          {item.title}
        </button>
      ))}
    </nav>
  );
}
