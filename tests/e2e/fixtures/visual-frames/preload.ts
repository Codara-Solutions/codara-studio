import { contextBridge, ipcRenderer } from "electron";
import { chatVisualFramesApi } from "../../../../src/preload/areas/chat-visual-frames";

contextBridge.exposeInMainWorld("spark", {
  chatVisualFrames: chatVisualFramesApi,
  preferences: {
    load: () => ipcRenderer.invoke("preferences"),
    set: async () => {},
    onChanged: (listener: (change: unknown) => void) => {
      const handler = (_event: unknown, change: unknown) => listener(change);
      ipcRenderer.on("preference", handler);
      return () => ipcRenderer.off("preference", handler);
    },
  },
  openInSystemBrowser: (url: string) => ipcRenderer.invoke("open-link", url),
  clipboard: { writeText: async () => {} },
});
