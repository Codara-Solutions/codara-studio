// Why a page is not on screen, in plain words. Kept free of React so
// scripts/test-browser-pane.cjs bundles it as is.

export interface PageFailure {
  kind: "load" | "crash";
  url: string;
  /** Chromium's own words, shown small. */
  detail: string;
  title: string;
  text: string;
}

function hostOf(url: string): { name: string; local: boolean } {
  try {
    const { host, hostname, protocol } = new URL(url);
    if (protocol === "file:") return { name: "this file", local: false };
    return { name: host || "the page", local: /^(localhost|127(\.\d+){3}|\[::1\]|0\.0\.0\.0)$/.test(hostname) };
  } catch {
    return { name: "the page", local: false };
  }
}

export function loadFailure(code: number, description: string, url: string): PageFailure {
  const { name, local } = hostOf(url);
  const text = (() => {
    if (code === -6) return "The file is not there. It may have been moved or deleted.";
    if (code === -105 || code === -137) return `No site was found at ${name}. Check the address.`;
    if (code === -106) return "This computer is offline.";
    if (code === -7 || code === -118) return `${name} took too long to answer.`;
    if (code <= -200 && code > -300) return `The connection to ${name} is not secure, so the page was not opened.`;
    if (code === -102 || code === -100 || code === -101 || code === -324) {
      return local ? `Nothing answers at ${name}. Start its server, then try again.` : `${name} refused the connection.`;
    }
    return `${name} could not be opened.`;
  })();
  return { kind: "load", url, detail: `${description || "Failed"} (${code})`, title: "This page did not load", text };
}

export function crashFailure(reason: string | undefined, url: string): PageFailure {
  return {
    kind: "crash",
    url,
    detail: reason || "crashed",
    title: "This page crashed",
    text: reason === "oom" ? "It ran out of memory. Your other tabs are fine." : "Your other tabs are fine.",
  };
}
