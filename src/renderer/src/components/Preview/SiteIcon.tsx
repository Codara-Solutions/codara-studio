import type { ReactNode } from "react";
import { useSiteIcon } from "./siteIcons";

interface Props {
  /** Absent for a page no tab shows, such as a recent one. */
  tabId?: string | null;
  url: string;
  isolated?: boolean;
  size?: number;
  /** Shown until the site's icon is known, and when it has none. */
  fallback: ReactNode;
}

export default function SiteIcon({ tabId = null, url, isolated = false, size = 14, fallback }: Props) {
  const icon = useSiteIcon(tabId, url, isolated);
  if (!icon) return <>{fallback}</>;
  return <img className="site-icon" data-tone={icon.tone ?? undefined} src={icon.src} width={size} height={size} alt="" draggable={false} />;
}
