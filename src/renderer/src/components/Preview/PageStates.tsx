// What a browser pane shows when it has no page to show: an empty new tab, a
// page on its way, one that failed or crashed, and a sleeping one.

import { shortUrl } from "./tabs-memory/sleepPolicy";
import type { PageFailure } from "./pageFailure";
import { clearRecentPages, useRecentPages } from "./recentPages";
import SiteIcon from "./SiteIcon";
import { clearSiteIcons } from "./siteIcons";
import { GlobeIcon } from "../icons";
import { serverUrl } from "./toolbar/address";
import { serverRuns, useDevServers } from "./toolbar/useDevServers";

export function EmptyTab({ workspaceId, visible, onOpen }: { workspaceId: string | null; visible: boolean; onOpen: (url: string) => void }) {
  const servers = [...useDevServers(workspaceId, visible)]
    .sort((a, b) => Number(serverRuns(b)) - Number(serverRuns(a)) || b.updatedAt - a.updatedAt)
    .slice(0, 4);
  const pages = useRecentPages(workspaceId, 6);
  return (
    <div className="bp-state bp-empty" data-testid="preview-empty">
      <p className="bp-empty__hint">Type an address, or a port such as 3000 for a local server.</p>
      {servers.length ? (
        <div className="bp-empty__list" role="group" aria-label="Dev servers">
          {servers.map((server) => {
            const url = serverUrl(server)!;
            return (
              <button key={server.id} type="button" className="bp-empty__row" title={server.command} onClick={() => onOpen(url)}>
                <span className={`bp-dot${serverRuns(server) ? " is-up" : ""}`} aria-hidden />
                <span className="bp-empty__name">{server.id}</span>
                <span className="bp-empty__url">{serverRuns(server) ? shortUrl(url) : "not running"}</span>
              </button>
            );
          })}
        </div>
      ) : null}
      {pages.length ? (
        <div className="bp-empty__list" role="group" aria-label="Recent pages">
          {pages.map((page) => (
            <button key={page.url} type="button" className="bp-empty__row" title={page.url} onClick={() => onOpen(page.url)}>
              <span className="bp-empty__icon"><SiteIcon url={page.url} fallback={<GlobeIcon size={13} />} /></span>
              <span className="bp-empty__name">{page.title || shortUrl(page.url)}</span>
              <span className="bp-empty__url">{shortUrl(page.url)}</span>
            </button>
          ))}
          <button type="button" className="bp-empty__clear" onClick={() => { clearRecentPages(workspaceId); clearSiteIcons(); }}>
            Clear recent pages
          </button>
        </div>
      ) : null}
    </div>
  );
}

/** Covers the pane until the first page paints; after that only the line shows a load. */
export function LoadingPage({ url, snapshot }: { url: string; snapshot: string | null }) {
  return (
    <div className="bp-state bp-loading" role="status" aria-label="Loading">
      {snapshot ? <img className="bp-asleep__picture" src={snapshot} alt="" /> : <span className="bp-loading__text">Loading {shortUrl(url)}</span>}
    </div>
  );
}

export function FailedPage({ failure, onRetry }: { failure: PageFailure; onRetry: () => void }) {
  return (
    <div className="bp-state bp-failed" role="alert" data-testid="preview-failed" data-kind={failure.kind}>
      <h2 className="bp-failed__title">{failure.title}</h2>
      <p className="bp-failed__text">{failure.text}</p>
      <button type="button" className="spark-btn" onClick={onRetry}>
        {failure.kind === "crash" ? "Reload the page" : "Try again"}
      </button>
      <p className="bp-failed__detail" title={failure.url}>{failure.detail}</p>
    </div>
  );
}
