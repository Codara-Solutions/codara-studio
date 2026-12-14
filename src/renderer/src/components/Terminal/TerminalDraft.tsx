import { useEffect, useLayoutEffect, useRef, useState, type MutableRefObject, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { PaneChatTarget } from "@shared/pane-chat";
import { pasteDraftImages, type DraftImage } from "./chatImageDraft";
import { ChatPictures } from "./PaneChatImages";
import { subscribeTerminalAgentState } from "./terminalAgentEvents";
import { draftTerminal, emptyAgentPrompt, startsSharedDraft } from "./terminalPrompt";
import "./terminal-draft.css";

interface Props extends PaneChatTarget {
  field: RefObject<HTMLTextAreaElement>;
  selection: MutableRefObject<[number, number] | null>;
  draft: string;
  owner: string | null;
  label: string;
  native: boolean;
  sending: boolean;
  error: string;
  images: DraftImage[];
  attach(files: File[], identity: string): void;
  change(text: string, cursor: number, identity: string): void;
  send(identity: string): void;
}

// This is an editor over an empty prompt. It never imports native input,
// sends edits to the PTY, or tries to clear the CLI's own line editor.
export default function TerminalDraft({
  paneId, sessionId, runtime, field, selection, draft, owner, label, native, sending, error, images, attach, change, send,
}: Props) {
  const [identity, setIdentity] = useState<string | null>(null);
  const [idle, setIdle] = useState(false);
  const [empty, setEmpty] = useState(false);
  const [editing, setEditing] = useState(false);
  const [manual, setManual] = useState(native);
  const term = draftTerminal(paneId);
  const hasDraft = !!draft || !!images.length;
  const compatible = identity && (!owner || owner === identity);
  // Codex keeps an editable prompt during a turn. Only an idle prompt
  // can receive a submission, even when the working footer offers Tab.
  const canEdit = compatible && (idle || runtime === "codex");
  const first = useRef(true);

  useEffect(() => {
    let request = 0;
    let settle: number | undefined;
    async function check(afterLaunch = false) {
      window.clearTimeout(settle);
      const current = ++request;
      const frame = await window.spark.paneChat.read({ paneId, runtime, sessionId, promptOnly: true }).catch(() => null);
      if (request !== current) return;
      setIdle(frame?.state === "idle" && !frame.refusal);
      setIdentity((frame?.state === "idle" || frame?.state === "working") && !frame.refusal ? frame.identity : null);
      // The first status can precede the foreground process. A resumed
      // agent can stay "launching" until its first message (inspect's 2.5s
      // grace period). Recheck once, only while this pane has the keyboard.
      if (!afterLaunch && (!frame?.identity || frame.state === "launching")) {
        settle = window.setTimeout(() => void check(true), 2600);
      }
    }
    void check();
    const off = subscribeTerminalAgentState(paneId, state => {
      if (state.state !== "idle") {
        setIdle(false);
        setManual(false);
      }
      void check();
    });
    return () => { request++; window.clearTimeout(settle); off(); };
  }, [paneId, runtime, sessionId]);

  function nativeInput() {
    setManual(true);
    setEditing(false);
    term?.focus();
  }

  useLayoutEffect(() => {
    if (!term || !canEdit || sending) return;
    const read = () => setEmpty(emptyAgentPrompt(term, runtime));
    read();
    const listeners = [term.onWriteParsed(read), term.onSelectionChange(read), term.onScroll(read)];
    return () => listeners.forEach(listener => listener.dispose());
  }, [term, canEdit, runtime, sending]);

  useLayoutEffect(() => {
    const host = term?.textarea;
    if (!host || !editing) return;
    const returnToTerminal = () => { setManual(true); setEditing(false); };
    host.addEventListener("focus", returnToTerminal);
    return () => host.removeEventListener("focus", returnToTerminal);
  }, [term, editing]);

  useLayoutEffect(() => {
    if (!term?.textarea || !canEdit || !identity || !empty || sending || manual || editing) return;
    const host = term.textarea;
    if (first.current && startsSharedDraft(draft) && emptyAgentPrompt(term, runtime) && !document.querySelector('[aria-modal="true"]')) {
      first.current = false;
      setEditing(true);
      return;
    }
    // Intercept only the first printable key or paste. Once a key, history
    // recall, or composition goes native the whole line belongs to the CLI.
    const start = (event: Event, text: string) => {
      if (event.defaultPrevented || hasDraft || !startsSharedDraft(text) || !emptyAgentPrompt(term, runtime)) {
        setManual(true);
        return;
      }
      event.preventDefault();
      event.stopImmediatePropagation();
      selection.current = [text.length, text.length];
      flushSync(() => {
        change(text, text.length, identity);
        setEditing(true);
      });
    };
    const key = (event: KeyboardEvent) => {
      if (event.target !== host) return;
      if (["Shift", "Control", "Alt", "Meta", "CapsLock"].includes(event.key)) return;
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === "v" && !hasDraft) {
        // Let Chromium deliver the clipboard to the paste handler before
        // xterm can forward Ctrl+V or start a separate asynchronous paste.
        event.stopPropagation();
        return;
      }
      if (event.isComposing || event.keyCode === 229 || event.ctrlKey || event.altKey || event.metaKey ||
          event.key.length !== 1 || event.repeat) {
        setManual(true);
        return;
      }
      start(event, event.key);
    };
    let listening = true;
    const startImages = (files: File[]) => {
      if (!listening || !emptyAgentPrompt(term, runtime)) return;
      selection.current = null;
      flushSync(() => {
        attach(files, identity);
        setEditing(true);
      });
    };
    const paste = (event: ClipboardEvent) => {
      if (event.target !== host || !event.clipboardData) return;
      const { files } = event.clipboardData;
      const text = event.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
      if (!text.trim() && !hasDraft && Array.from(files).every(file => file.type.startsWith("image/")) &&
          emptyAgentPrompt(term, runtime) && pasteDraftImages(event, startImages)) return;
      start(event, text);
    };
    const compose = () => setManual(true);
    host.dataset.sharedPrompt = runtime;
    // The terminal container captures image pastes before they reach the
    // textarea. Only handle events belonging to this pane's own input.
    document.addEventListener("keydown", key, true);
    document.addEventListener("paste", paste, true);
    host.addEventListener("compositionstart", compose, true);
    return () => {
      listening = false;
      delete host.dataset.sharedPrompt;
      document.removeEventListener("keydown", key, true);
      document.removeEventListener("paste", paste, true);
      host.removeEventListener("compositionstart", compose, true);
    };
  });

  useLayoutEffect(() => {
    const node = field.current;
    if (!editing || !compatible || sending || !node) return;
    node.focus({ preventScroll: true });
    const end = node.value.length;
    node.setSelectionRange(...(selection.current ?? [end, end]));
    return () => { selection.current = [node.selectionStart, node.selectionEnd]; };
  }, [editing, compatible, sending, field, selection]);

  useLayoutEffect(() => {
    if (editing && !hasDraft && !sending && !error) {
      setEditing(false);
      term?.focus();
      setManual(false);
    }
  }, [editing, hasDraft, sending, error, term]);

  if (!term || !identity || !compatible) return null;
  if (!editing) {
    if (!hasDraft) return null;
    return <button type="button" className="terminal-draft-resume" onClick={() => setEditing(true)}>
      Edit draft{images.length ? " · " + images.length + (images.length > 1 ? " images" : " image") : ""}
    </button>;
  }
  const enabled = !sending && !error && idle && empty && startsSharedDraft(draft);
  function submit() {
    if (enabled && identity && term && emptyAgentPrompt(term, runtime)) send(identity);
  }
  return <div className="terminal-draft" onPaste={event => {
    if (pasteDraftImages(event.nativeEvent, files => attach(files, identity))) event.stopPropagation();
  }}>
    {error && <span role="status">{error}</span>}
    {!error && !idle && <span role="status">Send when {label} finishes this turn.</span>}
    {!error && idle && (!empty || !startsSharedDraft(draft)) && <span role="status">Review this draft in Chat before sending.</span>}
    {images.length > 0 && <ChatPictures files={images.map(image => image.file)} />}
    <div className="terminal-draft-row">
      <textarea data-terminal-draft="" aria-label={"Message " + label} rows={1} maxLength={32000} value={draft} ref={field}
        readOnly={sending}
        onChange={event => change(event.currentTarget.value, event.currentTarget.selectionStart, identity)}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            nativeInput();
          } else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
            event.preventDefault();
            if (!event.repeat) submit();
          }
        }} />
      <button type="button" onClick={nativeInput} title="Keep draft and use the native prompt">Esc · Terminal</button>
      <button type="button" disabled={!enabled} onClick={submit} title="Enter to send, Shift + Enter for a new line">Send</button>
    </div>
  </div>;
}
