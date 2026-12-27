import type { BrowserWindow } from "electron";

let main: BrowserWindow | null = null;
export const setMainWindowForTest = (window: BrowserWindow) => { main = window; };
export const getTrustedMainWindow = () => main;
