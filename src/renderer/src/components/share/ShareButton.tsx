import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { SHARE_OFFER_EVENT, clearShareOffer, pendingShareOffer } from "./offer-store";
import { useShareStatus } from "./status";

// Share as link for HTML and Markdown files, a row of the file tab's View
// menu. Its prompt also opens when an agent offered this file
// (codara_share_offer); either way nothing is uploaded until the user clicks
// Share in the prompt. A build with no share service offers no row at all:
// offering an action that can only fail is worse than not offering it.

const SharePopover = lazy(() => import("./SharePopover"));

/** `shareable`: the file is a kind Share as link takes; else nothing is asked. */
export function useSharePrompt(path: string, shareable: boolean) {
  const [open, setOpen] = useState(false);
  const status = useShareStatus(shareable);

  useEffect(() => {
    if (!shareable) return;
    setOpen(pendingShareOffer(path));
    const onOffer = (event: Event) => {
      const offered = (event as CustomEvent<{ path?: string }>).detail?.path;
      if (offered === path && pendingShareOffer(path)) setOpen(true);
    };
    window.addEventListener(SHARE_OFFER_EVENT, onOffer);
    return () => window.removeEventListener(SHARE_OFFER_EVENT, onOffer);
  }, [path, shareable]);

  const close = useCallback(() => {
    clearShareOffer(path);
    setOpen(false);
  }, [path]);
  const show = useCallback(() => setOpen(true), []);
  return { available: Boolean(status?.available), open, show, close };
}

export function SharePrompt({
  shown,
  anchorRef,
  path,
  getText,
  onClose,
  zIndex,
}: {
  /** False while the prompt's tab is hidden: nothing is drawn, its progress is kept. */
  shown: boolean;
  anchorRef: React.RefObject<HTMLElement | null>;
  path: string;
  getText: () => string;
  onClose: () => void;
  zIndex?: number;
}) {
  return (
    <Suspense fallback={null}>
      <SharePopover shown={shown} anchorRef={anchorRef} path={path} getText={getText} onClose={onClose} zIndex={zIndex} />
    </Suspense>
  );
}
