import type { ElectronApplication } from "@playwright/test";

import { stubChats } from "./inert-chats";

// These tests drive tab and keyboard routing. Stop at the IPC boundary so an
// agent launch, a restored session, a shortcut or a Chat never reaches a real CLI.
export async function stubPanes(app: ElectronApplication): Promise<void> {
  await stubChats(app);
  await app.evaluate(({ ipcMain }) => {
    const state = globalThis as typeof globalThis & { injections: unknown[] };
    state.injections = [];
    ipcMain.removeHandler("pty:spawn");
    ipcMain.handle("pty:spawn", (_event, { id }) => ({ id, pid: 0, startupCommandHandled: true }));
    ipcMain.removeHandler("pty:inject");
    ipcMain.handle("pty:inject", (_event, args) => { state.injections.push(args); });
  });
}

export function injections(app: ElectronApplication): Promise<unknown[]> {
  return app.evaluate(() => (globalThis as typeof globalThis & { injections: unknown[] }).injections);
}
