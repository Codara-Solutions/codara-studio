import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import { SHARE_OFFER_EVENT, clearShareOffer, pendingShareOffer } from "./offer-store";
import { useShareStatus } from "./status";

// Share as link for HTML and Markdown files, a row of the file tab's View
// menu. Its prompt also opens when an agent offered this file
// (codara_share_offer); either way nothing is uploaded until the user clicks
// Share in the prompt. A build with no share service offers no row at all:
// offering an action that can only fail is worse than not offering it.

const SharePopover = lazy(() => import("./SharePopover"));

export function useSharePrompt(path: string) {
  const [open, setOpen] = useState(false);
  const status = useShareStatus();

  useEffect(() => {
    setOpen(pendingShareOffer(path));
    const onOffer = (event: Event) => {
      const offered = (event as CustomEvent<{ path?: string }>).detail?.path;
      if (offered === path && pendingShareOffer(path)) setOpen(true);
    };
    window.addEventListener(SHARE_OFFER_EVENT, onOffer);
    return () => window.removeEventListener(SHARE_OFFER_EVENT, onOffer);
  }, [path]);

  const close = useCallback(() => {
    clearShareOffer(path);
    setOpen(false);
  }, [path]);
  const show = useCallback(() => setOpen(true), []);
  return { available: Boolean(status?.available), open, show, close };
}

export function SharePrompt({
  anchorRef,
  path,
  getText,
  onClose,
}: {
  anchorRef: React.RefObject<HTMLElement | null>;
  path: string;
  getText: () => string;
  onClose: () => void;
}) {
  return (
    <Suspense fallback={null}>
      <SharePopover anchorRef={anchorRef} path={path} getText={getText} onClose={onClose} />
    </Suspense>
  );
}
