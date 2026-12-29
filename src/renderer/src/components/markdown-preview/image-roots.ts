// The workspace folders open in Codara, which bound the local pictures a
// Markdown preview may show (MarkdownImage).

let workspaceRoots: readonly string[] = [];

export function setMarkdownImageRoots(roots: readonly string[]): void {
  workspaceRoots = roots;
}

export function markdownImageRoots(): readonly string[] {
  return workspaceRoots;
}
