// The local pictures of a Markdown preview:
//   1. Main reads only a picture that is really inside the document's folder
//      or workspace (src/main/markdown-image.ts), links resolved, and the fs
//      sandbox has the last word.
//   2. The renderer's lexical paths agree on POSIX and Windows
//      (markdown-preview/paths.ts).
//
//   node scripts/test-markdown-image.cjs

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");

async function load(tmp, file) {
  const outfile = path.join(tmp, `${path.basename(file, ".ts")}.cjs`);
  await esbuild.build({ entryPoints: [path.join(ROOT, file)], bundle: true, platform: "node", format: "cjs", outfile, logLevel: "silent" });
  return require(outfile);
}

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}\n${error?.stack ?? error}`);
  }
}

const PNG = Buffer.from("89504e470d0a1a0a", "hex");

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "codara-markdown-image-"));
  try {
    const { readMarkdownImage } = await load(tmp, "src/main/markdown-image.ts");
    const paths = await load(tmp, "src/renderer/src/components/markdown-preview/paths.ts");
    const workspace = path.join(tmp, "project");
    const docs = path.join(workspace, "docs");
    const roots = [docs, workspace];
    const read = (file, extra = {}, gate = () => {}) => readMarkdownImage({ path: file, roots, ...extra }, gate);
    write(path.join(docs, "chart.png"), PNG);
    write(path.join(workspace, "assets", "logo.PNG"), PNG);

    await check("a picture in the document's folder or workspace is read", async () => {
      assert.deepEqual(Buffer.from(await read(path.join(docs, "chart.png"))), PNG);
      assert.deepEqual(Buffer.from(await read(path.join(docs, "..", "assets", "logo.PNG"))), PNG);
    });

    await check("anything else is refused", async () => {
      write(path.join(tmp, "outside.png"), PNG);
      write(path.join(tmp, "project-x", "a.png"), PNG);
      write(path.join(docs, "notes.txt"), "text");
      write(path.join(docs, ".secret.png"), PNG);
      write(path.join(workspace, ".git", "blob.png"), PNG);
      fs.mkdirSync(path.join(docs, "folder.png"));
      for (const file of [
        path.join(tmp, "outside.png"),
        path.join(tmp, "project-x", "a.png"),
        path.join(docs, "notes.txt"),
        path.join(docs, ".secret.png"),
        path.join(workspace, ".git", "blob.png"),
        path.join(docs, "folder.png"),
        path.join(docs, "missing.png"),
        "docs/chart.png",
      ]) {
        assert.equal(await read(file), null, file);
      }
      const chart = path.join(docs, "chart.png");
      assert.equal(await read(chart, { roots: [] }), null, "no roots");
      assert.equal(await read(chart, { roots: "x" }), null, "roots that are no list");
      assert.equal(await readMarkdownImage(null, () => {}), null, "no request");
    });

    await check("a picture over the size cap is refused, one at the cap is read", async () => {
      const file = path.join(docs, "large.png");
      write(file, "");
      fs.truncateSync(file, 5 * 1024 * 1024);
      assert.equal((await read(file)).length, 5 * 1024 * 1024);
      fs.truncateSync(file, 5 * 1024 * 1024 + 1);
      assert.equal(await read(file), null);
    });

    await check("the fs sandbox has the last word, asked about the path as named", async () => {
      const seen = [];
      const refused = await read(path.join(docs, "chart.png"), {}, (file) => {
        seen.push(file);
        throw new Error("Path not allowed");
      });
      assert.equal(refused, null);
      assert.deepEqual(seen, [path.join(docs, "chart.png")]);
    });

    if (process.platform !== "win32") {
      await check("a link is judged by where it really leads", async () => {
        write(path.join(tmp, "home", ".ssh", "id_ed25519"), "PRIVATE KEY");
        write(path.join(workspace, ".env"), "TOKEN=1");
        const link = (name, target) => {
          fs.symlinkSync(target, path.join(docs, name));
          return path.join(docs, name);
        };
        assert.ok(await read(link("inside.png", "../assets/logo.PNG")), "inside the workspace");
        assert.equal(await read(link("key.png", path.join(tmp, "home", ".ssh", "id_ed25519"))), null, "a key");
        assert.equal(await read(link("holiday.png", path.join(tmp, "outside.png"))), null, "a picture outside");
        assert.equal(await read(link("env.png", path.join(workspace, ".env"))), null, "a .env in the workspace");
        assert.equal(await read(link("text.png", path.join(docs, "notes.txt"))), null, "a text file");
        assert.equal(await read(link("loop.png", path.join(docs, "loop.png"))), null, "a loop");
      });

      await check("a workspace opened through a link still shows its own pictures", async () => {
        const linked = path.join(tmp, "workspace-link");
        fs.symlinkSync(workspace, linked);
        assert.ok(await read(path.join(linked, "docs", "chart.png"), { roots: [linked] }));
      });

      await check("a FIFO is not opened", async () => {
        const fifo = path.join(docs, "pipe.png");
        execFileSync("mkfifo", [fifo]);
        assert.equal(await read(fifo), null);
      });
    }

    await check("the renderer's paths agree on POSIX and Windows", () => {
      assert.equal(paths.resolveFrom("/a/b", "../c/x.png"), "/a/c/x.png");
      assert.equal(paths.resolveFrom("C:\\a\\b", "..\\c\\x.png"), "C:/a/c/x.png");
      assert.equal(paths.dirnameOf("C:\\x.md"), "C:/");
      assert.equal(paths.isAbsoluteFsPath("ssh://host/a.md"), false);
      assert.deepEqual(paths.allowedRootsFor("/w/p/docs/a.md", ["/w", "/w/p", "/w/p-x"]), ["/w/p/docs", "/w/p"], "the deepest workspace");
      assert.deepEqual(paths.allowedRootsFor("C:\\W\\docs\\a.md", ["c:\\w"]), ["C:/W/docs", "c:\\w"], "Windows ignores case");
      assert.deepEqual(paths.allowedRootsFor("/tmp/a.md", ["/w"]), ["/tmp"], "outside every workspace, its own folder only");
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  if (failures > 0) process.exit(1);
  console.log("PASS markdown image");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
