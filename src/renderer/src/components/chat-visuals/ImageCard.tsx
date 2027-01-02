import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { cardImages } from "@shared/chat-cards";
import type { ChatCard } from "@shared/chat-visuals";
import { ActionButton } from "./controls";

const ImagePreview = lazy(() => import("../file-preview/ImagePreview"));

type Loaded = { src?: string; error?: string } | undefined;
const fileName = (path: string) => path.split(/[\\/]/).pop() || path;

function usePictures(id: string, count: number): Loaded[] {
  const [pictures, setPictures] = useState<Loaded[]>([]);
  useEffect(() => {
    let live = true;
    setPictures([]);
    void (async () => {
      // One at a time: a gallery can hold a dozen files of several megabytes.
      for (let i = 0; i < count && live; i++) {
        const src = await window.spark.chatVisuals.image(id, i).catch(() => null);
        const next: Loaded = src ? { src }
          : { error: src === undefined ? "No longer saved" : "File moved or changed" };
        if (live) setPictures(all => { const copy = all.slice(); copy[i] = next; return copy; });
      }
    })();
    return () => { live = false; };
  }, [id, count]);
  return pictures;
}

function Picture({ picture, alt }: { picture: Loaded; alt: string }) {
  if (picture?.src) return <img src={picture.src} alt={alt} draggable={false} />;
  return <span className="chat-visual-missing" role={picture ? "img" : "status"} aria-label={picture ? `${alt}: ${picture.error}` : `Loading ${alt}`}>
    {picture?.error}
  </span>;
}

export default function ImageCard({ id, card, full, index, setIndex, onOpen }: {
  id: string;
  card: Extract<ChatCard, { type: "gallery" | "compare" }>;
  full: boolean;
  index: number;
  setIndex(index: number): void;
  onOpen(): void;
}) {
  const pictures = usePictures(id, cardImages(card).length);
  if (card.type === "compare") return <Compare card={card} pictures={pictures} full={full} />;
  const { images } = card;
  const name = (i: number) => images[i].caption ?? fileName(images[i].path);
  if (full) {
    const go = (to: number) => setIndex((to + images.length) % images.length);
    return <div className="chat-visual-viewer" onKeyDown={event => {
      // Arrow keys pan a zoomed picture while it has the focus.
      if ((event.target as Element).closest("[data-image-viewport]") || images.length < 2) return;
      if (event.key === "ArrowLeft") go(index - 1);
      if (event.key === "ArrowRight") go(index + 1);
    }}>
      {pictures[index]?.src ? <Suspense fallback={null}>
        <ImagePreview key={index} src={pictures[index]!.src!} alt={name(index)} forceLocalToolbar onError={() => {}} />
      </Suspense> : <Picture picture={pictures[index]} alt={name(index)} />}
      <footer>
        {images.length > 1 && <ActionButton icon="previous" label="Previous image" onClick={() => go(index - 1)} />}
        <span aria-live="polite">{name(index)}{images.length > 1 && <small>{index + 1} of {images.length}</small>}</span>
        {images.length > 1 && <ActionButton icon="next" label="Next image" onClick={() => go(index + 1)} />}
      </footer>
    </div>;
  }
  return <div className="chat-visual-gallery" data-single={images.length === 1 || undefined}>
    {images.map((item, i) => <figure key={i}>
      <button type="button" aria-label={`Open ${name(i)}`} onClick={() => { setIndex(i); onOpen(); }}>
        <Picture picture={pictures[i]} alt={name(i)} />
      </button>
      {item.caption && <figcaption>{item.caption}</figcaption>}
    </figure>)}
  </div>;
}

function Compare({ card, pictures, full }: { card: Extract<ChatCard, { type: "compare" }>; pictures: Loaded[]; full: boolean }) {
  const [split, setSplit] = useState(50);
  const [side, setSide] = useState(false);
  const stage = useRef<HTMLDivElement>(null);
  const before = card.before.label ?? "Before";
  const after = card.after.label ?? "After";
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.type === "pointerdown") event.currentTarget.setPointerCapture(event.pointerId);
    else if (!(event.buttons & 1)) return;
    const box = stage.current!.getBoundingClientRect();
    setSplit(Math.round(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)) * 100));
  };
  const both = !!pictures[0]?.src && !!pictures[1]?.src;
  return <div className="chat-visual-compare" data-full={full || undefined}>
    <div className="chat-visual-modes" role="group" aria-label="View">
      <button type="button" aria-pressed={!side} onClick={() => setSide(false)}>Slider</button>
      <button type="button" aria-pressed={side} onClick={() => setSide(true)}>Side by side</button>
    </div>
    {side || !both ? <div className="chat-visual-pair">
      <figure><Picture picture={pictures[0]} alt={before} /><figcaption>{before}</figcaption></figure>
      <figure><Picture picture={pictures[1]} alt={after} /><figcaption>{after}</figcaption></figure>
    </div> : <>
      <div ref={stage} className="chat-visual-stage" style={{ "--split": split + "%" } as CSSProperties}
        onPointerDown={drag} onPointerMove={drag}>
        <Picture picture={pictures[1]} alt={after} />
        <div className="chat-visual-before"><Picture picture={pictures[0]} alt={before} /></div>
        <i aria-hidden />
      </div>
      <div className="chat-visual-slider">
        <span>{before}</span>
        <input type="range" min={0} max={100} value={split} aria-label={`How much of ${before} covers ${after}`}
          aria-valuetext={`${split}% ${before}`} onChange={event => setSplit(Number(event.target.value))} />
        <span>{after}</span>
      </div>
    </>}
  </div>;
}
