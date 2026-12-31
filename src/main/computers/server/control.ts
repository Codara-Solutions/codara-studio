import { chmodSync, rmSync } from "node:fs";
import { connect, createServer, type Server } from "node:net";
import { join } from "node:path";

// How a second `codara-studio` command talks to the server that already runs.
// The socket is in the server's own folder (0700), so only this user, who
// could read the keys there anyway, can reach it.

export const controlSocket = (dir: string): string => join(dir, "control.sock");

const MOST = 64 * 1024;
const ANSWER_MS = 15_000;

export interface ControlRequest { command: "link" | "status" | "remove" | "stop"; [option: string]: unknown }

/** `alive` before `serve`: the leftover of a server that crashed is removed. */
export function serveControl(path: string, answer: (request: ControlRequest) => Promise<unknown>): Promise<Server> {
  rmSync(path, { force: true });
  const server = createServer((socket) => {
    let text = "";
    let asked = false;
    socket.setTimeout(ANSWER_MS, () => socket.destroy());
    socket.on("error", () => undefined);
    socket.setEncoding("utf8").on("data", (chunk: string) => {
      text += chunk;
      if (text.length > MOST) return socket.destroy();
      if (asked || !text.includes("\n")) return;
      asked = true;
      void (async () => answer(JSON.parse(text) as ControlRequest))()
        .catch(() => ({ error: "The server could not do that." }))
        .then((reply) => socket.end(`${JSON.stringify(reply)}\n`));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      chmodSync(path, 0o600);
      resolve(server);
    });
  });
}

/** Null when no server runs. */
export function askControl<T>(path: string, request: ControlRequest): Promise<T | null> {
  return new Promise((resolve, reject) => {
    let text = "";
    const socket = connect(path);
    socket.setTimeout(ANSWER_MS, () => socket.destroy(new Error("The server does not answer.")));
    socket.on("connect", () => socket.write(`${JSON.stringify(request)}\n`));
    socket.setEncoding("utf8").on("data", (chunk: string) => { text += chunk; });
    socket.on("error", (error: NodeJS.ErrnoException) => (error.code === "ENOENT" || error.code === "ECONNREFUSED" ? resolve(null) : reject(error)));
    socket.on("end", () => {
      try {
        resolve(JSON.parse(text) as T);
      } catch {
        reject(new Error("The server does not answer."));
      }
    });
  });
}
