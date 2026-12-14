import { lstat, mkdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { PiGoogleState } from "../shared/pi-google";

type Profiles = Pick<PiGoogleState, "profiles" | "active">;
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
export const validGoogleLabel = (label: unknown): label is string =>
  typeof label === "string" && /^[\p{L}\p{N}][\p{L}\p{N}\p{M} ._@+-]{0,63}$/u.test(label);

export async function piGoogleRoot(home: string) {
  if (!isAbsolute(home)) throw new Error("Missing Studio home");
  let dir = await realpath(home);
  for (const part of ["integrations", "pi", "google"]) {
    dir = join(dir, part);
    const stat = await lstat(dir).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (stat && !stat.isDirectory()) throw new Error("Invalid Pi directory");
  }
  return dir;
}

export async function googleProfiles(root: string): Promise<Profiles> {
  const file = join(root, "profiles.json");
  const info = await lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!info) return { profiles: [] };
  if (!info.isFile() || info.size > 1024 * 1024) throw new Error("Invalid Pi profiles");
  const { profiles, active }: Profiles = JSON.parse(await readFile(file, "utf8"));
  if (!Array.isArray(profiles) || !profiles.every((p) => validId(p.id) && validGoogleLabel(p.label)) ||
      (active !== undefined && (!validId(active) || !profiles.some((p) => p.id === active)))) {
    throw new Error("Invalid Pi profiles");
  }
  return { profiles: profiles.map(({ id, label }) => ({ id, label })), active };
}

export async function googleProfileDir(root: string, id: string, reconnect = false) {
  if (!validId(id)) throw new Error("Unknown Pi profile");
  const dir = join(root, id);
  if (reconnect) await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid Pi profile");
  const info = await lstat(join(dir, "auth.json")).catch((error: NodeJS.ErrnoException) => {
    if (!reconnect || error.code !== "ENOENT") throw error;
  });
  if (info && (!info.isFile() || info.nlink !== 1 || info.size > 1024 * 1024)) throw new Error("Invalid Pi login");
  return dir;
}

// Pi's native provider handles expiration and refresh in this directory.
export async function activePiGoogleDir(home: string): Promise<string | undefined> {
  try {
    const root = await piGoogleRoot(home);
    const { active } = await googleProfiles(root);
    if (active) return await googleProfileDir(root, active);
  } catch {
    // Missing or malformed local state must never redirect Pi elsewhere.
  }
}
