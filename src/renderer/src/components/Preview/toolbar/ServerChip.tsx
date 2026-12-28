import { useRef, useState } from "react";

import AnchoredMenu from "../../chat/composer/AnchoredMenu";
import { serverForUrl, serverUrl } from "./address";
import { serverRuns, useDevServers } from "./useDevServers";
import { ChevronDownIcon } from "./icons";
import { BROWSER_MENU_Z } from "../fullScreen";

// The dev servers this workspace runs, at the left end of the address pill.
// It names the server the tab shows, and its menu opens any other one. It
// takes the place of a list of guessed ports: Codara already knows which
// servers run (src/main/servers/), and a port typed alone ("5173") opens
// localhost.

interface Props {
  workspaceId: string | null;
  url: string;
  /** Its tab is on screen. */
  shown: boolean;
  onOpen: (url: string) => void;
}

export default function ServerChip({ workspaceId, url, shown, onOpen }: Props) {
  const servers = useDevServers(workspaceId, shown).filter(serverRuns);
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement | null>(null);

  if (servers.length === 0) return null;
  const current = serverForUrl(servers, url);
  const label = current ? current.id : servers.length === 1 ? servers[0].id : `${servers.length} servers`;
  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        className="bp-server"
        data-testid="preview-servers"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={current ? `Dev server ${current.id}. Open another dev server` : "Open a dev server of this workspace"}
        title={current ? `${current.command} (${serverUrl(current)})` : "Dev servers running in this workspace"}
        onMouseDown={(event) => event.stopPropagation()}
        onClick={() => setOpen((value) => !value)}
      >
        <span className={`bp-dot${current?.health === "up" || (!current && servers.some((s) => s.health === "up")) ? " is-up" : ""}`} aria-hidden />
        <span className="bp-server__name">{label}</span>
        <ChevronDownIcon />
      </button>
      <AnchoredMenu
        zIndex={BROWSER_MENU_Z}
        anchorRef={anchorRef}
        open={open && shown}
        onClose={() => setOpen(false)}
        className="spark-menu bp-menu"
        role="menu"
        ariaLabel="Dev servers"
        placement="below"
        menuItems
      >
        <div style={{ width: 300 }}>
          {servers.map((server) => {
            const target = serverUrl(server)!;
            return (
              <button
                key={server.id}
                type="button"
                role="menuitem"
                className={`spark-menu-item${server === current ? " is-active" : ""}`}
                title={server.command}
                onClick={() => {
                  setOpen(false);
                  onOpen(target);
                }}
              >
                <span className="bp-menu__icon"><span className={`bp-dot${server.health === "up" ? " is-up" : ""}`} /></span>
                <span className="bp-menu__label">{server.id}</span>
                <span className="bp-menu__hint">{target.replace(/^https?:\/\//, "")}</span>
              </button>
            );
          })}
        </div>
      </AnchoredMenu>
    </>
  );
}
