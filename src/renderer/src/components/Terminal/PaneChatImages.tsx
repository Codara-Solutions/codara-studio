import { useEffect, useRef, useState } from "react";
import { CHAT_IMAGE_TYPES } from "@shared/pane-chat-images";

export function AttachImages({ disabled, add }: { disabled: boolean; add(files: File[]): void }) {
  const picker = useRef<HTMLInputElement>(null);
  return <>
    <input hidden ref={picker} type="file" accept={CHAT_IMAGE_TYPES.join(",")} multiple
      onChange={event => {
        add(Array.from(event.currentTarget.files ?? []));
        event.currentTarget.value = "";
      }} />
    <button className="pane-chat-attach" type="button" aria-label="Attach images" title="Attach images (or paste or drop here)"
      disabled={disabled} onClick={() => picker.current?.click()}>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
        strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="m20 11-8.6 8.6a5.7 5.7 0 0 1-8-8l9.4-9.4a4 4 0 0 1 5.7 5.7l-9.3 9.3a2.1 2.1 0 0 1-3-3L15 5.5" />
      </svg>
    </button>
  </>;
}

export function Picture({ file, index, remove, disabled }: { file: File; index: number; remove?: () => void; disabled?: boolean }) {
  const [url, setUrl] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const next = URL.createObjectURL(file);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  return <div className="pane-picture">
    <button type="button" aria-label={"Preview " + file.name} title={"Image #" + (index + 1) + " · " + file.name} onClick={() => dialog.current?.showModal()}>
      {url && <img src={url} alt={file.name} />}
      <span className="pane-picture-index">#{index + 1}</span>
    </button>
    {remove && <button className="pane-picture-remove" type="button" aria-label={"Remove " + file.name}
      title="Remove image" disabled={disabled} onClick={remove}>×</button>}
    <dialog ref={dialog} aria-label={file.name} onClick={() => dialog.current?.close()}>
      {url && <img src={url} alt={file.name} />}
      <button type="button" aria-label="Close preview">×</button>
    </dialog>
  </div>;
}

export function ChatPictures({ files, remove, disabled }: {
  files: File[]; remove?(index: number): void; disabled?: boolean;
}) {
  return <div className="pane-pictures" aria-label={remove ? "Attached images" : "Sent images"} role="group">
    {files.map((file, i) => <Picture key={i + file.name + file.lastModified} index={i} file={file}
      remove={remove && (() => remove(i))} disabled={disabled} />)}
  </div>;
}
