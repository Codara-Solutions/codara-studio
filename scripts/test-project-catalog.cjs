"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const esbuild = require("esbuild");

async function checkDocumentLinks(documentLink, { home, folder, documents, sharedLink, other }) {
  const links = path.join(home, "document-links.json");
  const saveLinks = (...roots) => fs.writeFileSync(links, JSON.stringify({ version: 1, roots }));
  const url = "https://example.sharepoint.com/sites/Design/Shared%20Documents/";
  const mapping = { folder: documents, url };
  const team = path.join(documents, "Team #1");
  const nested = path.join(folder, "workspace", "client", "SharePoint");
  const sheet = "résumé & 50%25.XLSX";
  fs.mkdirSync(team);
  fs.writeFileSync(path.join(team, sheet), "");
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.symlinkSync(team, nested, "junction");
  assert.equal(await documentLink(nested), null, "projects.json alone cannot authorize a URL");
  saveLinks(mapping);
  assert.equal(await documentLink(documents), url);
  assert.equal(await documentLink(sharedLink), url);
  assert.equal(await documentLink(nested), url + "Team%20%231");
  const expected = url + "Team%20%231/r%C3%A9sum%C3%A9%20%26%2050%2525.XLSX?web=1";
  assert.equal(await documentLink(path.join(nested, sheet)), expected);
  assert.equal(await documentLink(path.join(sharedLink, "Team #1", sheet)), expected);
  assert.equal(await documentLink(path.join(team, sheet)), expected);
  for (const name of ["report.docx", "slides.pptx", "notes.pdf"]) {
    fs.writeFileSync(path.join(team, name), "");
    assert.equal(await documentLink(path.join(nested, name)),
      url + "Team%20%231/" + name + (name.endsWith(".pdf") ? "" : "?web=1"));
  }
  fs.mkdirSync(path.join(team, "folder.docx"));
  assert.equal(await documentLink(path.join(nested, "folder.docx")), url + "Team%20%231/folder.docx");
  const sibling = documents + "-other";
  fs.mkdirSync(sibling);
  fs.symlinkSync(sibling, path.join(team, "outside"), "junction");
  for (const entry of [sibling, path.join(nested, "outside"), other, path.join(nested, "missing"),
    "ssh://example/documents", "relative", documents + "/../documents"]) {
    assert.equal(await documentLink(entry), null, entry);
  }
  saveLinks(mapping, { folder: team, url: "https://example.sharepoint.com/Team" });
  assert.equal(await documentLink(nested), "https://example.sharepoint.com/Team/");
  saveLinks(mapping, mapping);
  assert.equal(await documentLink(nested), null, "ambiguous roots");
  for (const bad of ["http://example.sharepoint.com/docs", "https://example.sharepoint.com.invalid/docs",
    "https://user@example.sharepoint.com/docs", "https://example.sharepoint.com/:w:/s/share",
    url + "?view=example", url + "#fragment", url + "%2e%2e", url + "Forms/AllItems.aspx"]) {
    saveLinks({ ...mapping, url: bad });
    assert.equal(await documentLink(nested), null, bad);
  }
  fs.writeFileSync(links, "{");
  assert.equal(await documentLink(nested), null);
}

async function main() {
  // Windows TEMP may use a short name. The catalog checks canonical paths
  // with the native realpath implementation, including for parent folders.
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "project-catalog-")));
  const file = path.join(home, "projects.json");
  const save = (...projects) => fs.writeFileSync(file, JSON.stringify({ version: 1, projects }));
  const built = esbuild.buildSync({
    entryPoints: [path.join(__dirname, "../src/main/project-catalog.ts")],
    bundle: true, platform: "node", write: false, format: "cjs", external: ["./git-exec", "./codara-home"],
  });
  const calls = [];
  const mod = { exports: {} };
  const runGit = async (cwd, args) => {
    calls.push({ cwd, args });
    return { stdout: "https://example.com/team/app.git\n" };
  };
  new Function("require", "module", built.outputFiles[0].text)((id) => {
    if (id === "./codara-home") return { codaraHome: () => home };
    if (id === "./git-exec") return { runGit };
    return require(id);
  }, mod);
  const { projectCatalog, prepareProject, projectContext, projectDocuments, documentLink } = mod.exports;
  const folder = path.join(home, "app");
  const documents = path.join(home, "documents");
  const project = { name: "Example", folder, documents, provider: "example", scope: "client:a", create: true };
  try {
    assert.deepEqual(await projectCatalog(), { projects: [] });
    assert.equal(await projectContext(home), null);
    save(project, project);
    assert.ok((await projectCatalog()).error);
    for (const bad of [{ folder: "../repo" }, { folder: home + "/../escape" }, { provider: "run shell" },
      { repository: "file:///repo" }, { repository: "https://user@example.com/team/app" }]) {
      save({ ...project, ...bad });
      assert.ok((await projectCatalog()).error);
    }
    save(project);
    const listed = await projectCatalog();
    assert.deepEqual(listed.projects, [project], listed.error);
    const preview = await prepareProject(project);
    assert.equal(preview.action, "create", preview.error);
    if (process.platform === "win32") {
      save({ ...project, folder: folder.replaceAll("\\", "/") });
      assert.equal((await prepareProject(project)).action, "create");
      save(project, { ...project, folder: folder.toUpperCase() });
      assert.ok((await projectCatalog()).error);
      save(project);
    }
    assert.ok((await prepareProject(project, "create", true)).error);
    assert.ok((await prepareProject({ ...project, scope: "client:b" }, "create")).error);
    assert.equal(fs.existsSync(folder), false);
    fs.mkdirSync(documents);
    assert.equal((await prepareProject(project, "create", true)).action, "create");
    assert.ok((await prepareProject(project, "create")).error);
    assert.equal((await prepareProject(project, "open")).action, "open");
    assert.equal((await projectContext(folder)).scope, "client:a");
    assert.equal(await projectContext(documents), null);
    assert.equal(await projectDocuments(documents), null);
    const sharedLink = path.join(folder, "Shared");
    const other = path.join(home, "other", "documents");
    fs.mkdirSync(other, { recursive: true });
    fs.symlinkSync(other, path.join(folder, "Other"), "junction");
    assert.deepEqual(await projectDocuments(folder), { documents, available: true });
    fs.symlinkSync(documents, sharedLink, "junction");
    assert.deepEqual(await projectDocuments(folder), { documents, shortcut: sharedLink, available: true });
    fs.renameSync(documents, documents + "-offline");
    assert.deepEqual(await projectDocuments(folder), { documents, shortcut: sharedLink, available: false });
    fs.renameSync(documents + "-offline", documents);
    await checkDocumentLinks(documentLink, { home, folder, documents, sharedLink, other });
    assert.equal(await projectContext(folder, documents), null);
    const child = path.join(folder, "child");
    fs.mkdirSync(child);
    assert.equal((await projectContext(folder, child)).scope, "client:a");
    assert.equal(await projectContext(child, child), null);
    assert.equal((await projectContext(home, folder)).scope, "client:a");
    assert.equal(await projectContext(home, child), null);
    save({ name: "Hub", folder: home }, project);
    assert.equal((await projectContext(home, folder)).scope, "client:a");
    assert.equal(await projectContext(home, child), null);
    save(project, { name: "Other", folder: child, provider: "example", scope: "client:αλφα" });
    assert.equal((await projectContext(child)).scope, "client:αλφα");
    assert.equal(await projectContext(folder, child), null);
    save(project, { name: "Documents", folder: child, documents });
    assert.equal((await projectContext(child, child)).scope, undefined);
    assert.equal((await projectContext(home, child)).scope, undefined);
    assert.equal((await projectContext(folder, child))?.scope, undefined);
    fs.mkdirSync(path.join(child, ".git"));
    save(project);
    assert.equal(await projectContext(folder, child), null);
    const alias = path.join(home, "alias");
    fs.symlinkSync(documents, alias, "junction");
    save({ ...project, folder: alias });
    assert.equal(await projectContext(alias), null);
    const inside = { ...project, folder: path.join(documents, "work") };
    save(inside);
    assert.ok((await prepareProject(inside, "create")).error);
    const repo = { name: "Code", folder: path.join(home, "code"), repository: "https://example.com/team/app.git" };
    save(repo);
    assert.equal((await prepareProject(repo)).action, "clone");
    assert.ok((await prepareProject(repo, "open")).error);
    assert.equal(calls.length, 0);
    assert.equal((await prepareProject(repo, "clone")).action, "clone");
    assert.deepEqual(calls[0].args.slice(-3), ["--", repo.repository, repo.folder]);
    fs.mkdirSync(repo.folder);
    assert.ok((await prepareProject(repo, "open")).error);
    fs.mkdirSync(path.join(repo.folder, ".git"));
    assert.equal((await prepareProject(repo, "open")).action, "open");
    save({ ...repo, repository: "https://example.com/other.git" });
    assert.equal(await projectContext(repo.folder), null);

    const checkout = { ...repo, folder: child, provider: "example", scope: "repo:app" };
    const source = path.join(child, "src");
    fs.mkdirSync(source);
    save(project, checkout);
    for (const workspace of [child, folder, home, source]) {
      assert.deepEqual(await projectContext(workspace, source), checkout);
    }
    assert.equal((await projectContext(folder, folder)).scope, "client:a");
    assert.equal(await projectContext(documents, child), null);
    assert.equal(await projectContext(child, folder), null);
    assert.equal(await projectContext(home, repo.folder), null);
    const shortcut = path.join(folder, "shortcut");
    fs.symlinkSync(child, shortcut, "junction");
    assert.equal(await projectContext(shortcut, source), null);
    assert.equal(await projectContext(folder, shortcut), null);
    fs.symlinkSync(path.join(child, ".git"), path.join(documents, ".git"), "junction");
    save({ ...checkout, folder: documents });
    const beforeShortcut = calls.length;
    assert.equal(await projectContext(documents, documents), null);
    assert.equal(calls.length, beforeShortcut);
    save(project, { ...checkout, repository: "https://example.com/other.git" });
    assert.equal(await projectContext(folder, source), null);
    save(project, { ...checkout, folder: source });
    assert.equal(await projectContext(folder, source), null);
    save(project, checkout);
    fs.writeFileSync(path.join(source, ".git"), "gitdir: ../.git");
    assert.equal(await projectContext(child, source), null);
    assert.equal(await projectContext(folder, source), null);
    fs.mkdirSync(path.join(folder, ".git"));
    assert.equal(await projectContext(folder, folder), null);
    assert.equal(await projectContext(folder, child), null);
    console.log("Project catalog checks passed");
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
