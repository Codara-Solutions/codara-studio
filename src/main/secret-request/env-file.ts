// The file a secret goes into: which one a path really means, whether git
// keeps or would upload it, and the write. Electron-free for the unit suite.

import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../fs-atomic";
import { errorText, isNotARepo, runGit } from "../git-exec";
import { kernelPath } from "../open-file";
import { isProtectedCliPath } from "../outside-write-guard";
import { isEnvFileName, setEnvValue } from "./env-text";

const MAX_FILE_BYTES = 1024 * 1024;

/** Characters that are not seen, or turn the text around them. */
export const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/u;

/** A reason for the user and the agent. Holds paths, never a value. */
export class SecretFileError extends Error {}

export interface SecretFile {
  /** With every link followed. */
  path: string;
  /** From the workspace, or whole when outside it. */
  shown: string;
  outside: boolean;
}

const code = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

function isInside(file: string, folder: string): boolean {
  const relative = path.relative(folder, file);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function realFile(requested: string): Promise<string> {
  const spelled = await kernelPath(requested);
  const entry = await fs.lstat(spelled).catch((error) => {
    if (code(error) === "ENOENT") return null;
    throw new SecretFileError(`${spelled} cannot be read.`);
  });
  try {
    if (!entry) return path.join(await fs.realpath(path.dirname(spelled)), path.basename(spelled));
    const real = await fs.realpath(spelled);
    if (!(await fs.stat(real)).isFile()) throw new SecretFileError(`${real} is not a file.`);
    return real;
  } catch (error) {
    if (error instanceof SecretFileError) throw error;
    throw new SecretFileError(entry ? `${spelled} is a link to nothing.` : `The folder of ${spelled} does not exist.`);
  }
}

/** Refuses a file git holds or would add. Answers with the repository's own git folder, if any. */
async function gitFolder(file: string): Promise<string | null> {
  const folder = path.dirname(file);
  try {
    // Exits 1 for a tracked file too, whatever .gitignore says.
    await runGit(folder, ["check-ignore", "-q", "--", `./${path.basename(file)}`]);
    return (await runGit(folder, ["rev-parse", "--absolute-git-dir"])).stdout.trim();
  } catch (error) {
    if (isNotARepo(errorText(error))) return null;
    if ((code(error) as unknown) === 1) {
      throw new SecretFileError(`Git tracks ${file} or would upload it. Use a file that .gitignore covers.`);
    }
    throw new SecretFileError(`Codara could not check with git whether ${file} stays private.`);
  }
}

export async function resolveSecretFile(requested: string, workspace: string): Promise<SecretFile> {
  if (!path.isAbsolute(requested)) throw new SecretFileError("file must be an absolute path.");
  const real = await realFile(requested);
  // A link can lead to a name that would read as another one in the box.
  if (HIDDEN.test(real)) throw new SecretFileError("file leads to a path with characters that hide what it is.");
  if (!isEnvFileName(path.basename(real))) {
    throw new SecretFileError(`${real} is not an env file. Use a name such as .env, .env.local or .dev.vars.`);
  }
  if (isProtectedCliPath(real)) throw new SecretFileError(`Codara does not write inside another tool's home: ${real}`);
  await gitFolder(real);
  const root = await fs.realpath(workspace).catch(() => workspace);
  const outside = !isInside(real, root);
  return { path: real, shown: outside ? real : path.relative(root, real), outside };
}

// Two cards for one file must not each write back what the other replaced.
let tail: Promise<unknown> = Promise.resolve();

/** Writes the value, if the path still means the file the card showed. */
export function saveSecret(requested: string, workspace: string, shown: SecretFile, name: string, value: string): Promise<void> {
  const work = async () => {
    const now = await resolveSecretFile(requested, workspace);
    if (now.path !== shown.path || now.outside !== shown.outside) {
      throw new SecretFileError("The path now leads to another file. Nothing was saved.");
    }
    const git = await gitFolder(now.path);
    const old = await fs.readFile(now.path).catch((error) => {
      if (code(error) === "ENOENT") return Buffer.alloc(0);
      throw new SecretFileError(`${now.path} cannot be read.`);
    });
    const text = old.toString("utf8");
    if (old.length > MAX_FILE_BYTES || !Buffer.from(text, "utf8").equals(old)) {
      throw new SecretFileError(`${now.path} is not a plain text env file.`);
    }
    const next = setEnvValue(text, name, value);
    try {
      // .gitignore seldom covers the temporary name, so it is written where
      // git never looks. Only a git folder on another disk needs the sibling.
      await writeFileAtomic(now.path, next, { mode: 0o600, ...(git ? { tempDir: git } : {}) }).catch((error) => {
        if (git && code(error) === "EXDEV") return writeFileAtomic(now.path, next, { mode: 0o600 });
        throw error;
      });
    } catch (error) {
      throw new SecretFileError(`${now.path} could not be written${code(error) ? ` (${code(error)})` : ""}.`);
    }
  };
  const next = tail.then(work, work);
  tail = next.catch(() => undefined);
  return next;
}
