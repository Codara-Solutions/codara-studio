import { useEffect, useRef, useState } from "react";
import { Icon } from "./icons";
import type { DraftPicture } from "./composerDraft";

export function useBlobUrl(blob: Blob): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const next = URL.createObjectURL(blob);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [blob]);
  return url;
}

export function useBytesUrl(bytes: Uint8Array, mime: string): string | null {
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    const next = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mime }));
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [bytes, mime]);
  return url;
}

export function Lightbox({ url, name, close }: { url: string; name: string; close(): void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    const origin = document.activeElement as HTMLElement | null;
    dialog.showModal();
    return () => {
      dialog.close();
      origin?.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} className="ce-lightbox" aria-label={name} onCancel={close} onClick={close}
    onKeyDown={event => event.stopPropagation()}>
    <img src={url} alt={name} />
    <button type="button" className="ce-ghost" aria-label="Close preview"><Icon name="close" size={18} /></button>
  </dialog>;
}

export function DraftPictureView({ picture, number, remove }: { picture: DraftPicture; number: number; remove(): void }) {
  const url = useBlobUrl(picture.blob);
  const [open, setOpen] = useState(false);
  return <div className="ce-thumb">
    <button type="button" aria-label={"Preview " + picture.name} title={`Image ${number}: ${picture.name}`} onClick={() => setOpen(true)}>
      {url && <img src={url} alt={picture.name} />}<b aria-hidden="true">{number}</b>
    </button>
    <button type="button" className="ce-thumb-remove" aria-label={"Remove " + picture.name} title="Remove" onClick={remove}><Icon name="close" size={12} /></button>
    {open && url && <Lightbox url={url} name={picture.name} close={() => setOpen(false)} />}
  </div>;
}
