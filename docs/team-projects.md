# Team projects

If you already have a shared drive, a Git host or an agent memory service,
you can connect them to Studio using a local project list. No service is
required. With no list, Studio shows the usual workspace menu and agent tools.

## Set up one computer

Save a private `projects.json` in the Studio data directory (normally
`~/.codarastudio`). Replace the example paths with absolute local paths.
You can also generate this file from your team's directory or onboarding tool.
Keep credentials, tokens and instructions out of it. Studio never reads a
project list from a checkout.

```json
{
  "version": 1,
  "projects": [
    {
      "name": "Design review",
      "folder": "/work/design",
      "create": true,
      "documents": "/shared/design",
      "provider": "team-memory",
      "scope": "project:design"
    },
    {
      "name": "Example application",
      "folder": "/work/example-app",
      "repository": "https://example.org/team/app.git"
    }
  ]
}
```

Open **Workspaces > + > New workspace**. Choose a local folder or type a
project name, repository or memory scope. Pick a result to review its
paths before opening, creating or cloning it. Either route reuses a
workspace already at that location. Without a project list, New workspace
opens the system folder chooser directly.

- Only `name` and `folder` are required. Use one entry per local directory.
  The list supports up to 500 projects in 512 KiB. Use real directory paths
  instead of aliases. The parent must exist.
- `create` allows creating the final folder when missing. A `repository`
  offers a clone instead. Use an HTTPS Git URL with no embedded credentials.
  Git uses your local credential helper. Existing checkouts must match the
  configured origin. Studio never pulls or overwrites an existing checkout.
- `documents` points to a locally mounted or synced folder. You can attach it
  as another Explorer root. Edits there affect the original files. If the
  drive is offline, uncheck **Add Documents to Explorer**. Removing an
  attached root in Explorer keeps the files.
  If a direct shortcut or child folder already points there, Explorer
  shows one cloud icon. The dot indicates local availability only. Check
  your drive app for sync progress. Existing attachments remain available
  to open tabs and reappear if the shortcut is removed.
- Supply `provider` and `scope` together for an existing memory integration.
  These are identifiers. The provider handles sign-in, authorization,
  retrieval and writes. Studio does not send files, chat logs or private
  notes to that service or create records there.

## Open synced documents in SharePoint

Save an optional `document-links.json` in the same Studio data directory.
It works independently of `projects.json`.

```json
{
  "version": 1,
  "roots": [
    {
      "folder": "/shared/design",
      "url": "https://example.sharepoint.com/sites/Design/Shared%20Documents/"
    }
  ]
}
```

Use the real absolute path of each synced folder and the direct HTTPS path
to the matching SharePoint library or subfolder. Omit sharing links, view
pages, query strings and credentials. If roots overlap, the closest one wins.

Right-click a file or folder in Explorer and choose **Open in SharePoint**.
Each time, pick **Open in Codara browser**, **Open in default browser** or
**Copy link**. Press Escape to cancel. Your browser preference stays unchanged.

Studio follows local shortcuts and checks the destination against the mapped
roots. Office links ask SharePoint to open the document on the web. Sign in
there if prompted.

## Agent integration

For a supported local session, an agent can call `codara_project_context`
without arguments to read its own project's name, folder, documents path
and memory reference. The configured paths are visible to the agent even
if you skip adding the documents to Explorer. The result contains no
document contents. Use your provider's own authenticated tools to fetch
context and save project decisions. Treat an absent binding or denied
request as unavailable. Never fall back to another project.

Studio checks the agent's working directory inside the workspace. A
configured nested checkout uses its own memory after origin verification.
Leave a parent that contains several projects without a scope. An agent
working directly in a configured client folder can then use that entry.
An unrelated checkout or an unverified shortcut gets no binding.

The tool is for local Studio terminal agents. Terminal
lookup requires peer verification on Linux or macOS. Remote workspaces,
imported pull requests and unverified callers receive no project data.
Open a new session if your client caches its MCP tool list.

Remove an entry to end its binding or remove the file to disable the
integration. Reopen the menu to refresh it. Workspaces and Explorer roots
you already added remain local until you remove them. Manage file access
and team membership through your drive and provider.
