import { contextBridge, ipcRenderer } from "electron";

const boardApi = {
  loadBoard: async () => ipcRenderer.invoke("board:load"),
  saveBoard: async (payload: unknown) => {
    await ipcRenderer.invoke("board:save", payload);
  },
  saveBoardSync: (payload: unknown) => {
    const result = ipcRenderer.sendSync("board:save-sync", payload) as
      | { ok?: boolean; error?: string }
      | undefined;

    if (!result?.ok) {
      throw new Error(result?.error ?? "Unable to save board");
    }
  },
  getSharedPartition: async () =>
    ipcRenderer.invoke("board:get-shared-partition"),
  loadCardSets: async () => ipcRenderer.invoke("card-sets:load"),
  saveCardSets: async (payload: unknown) => {
    await ipcRenderer.invoke("card-sets:save-all", payload);
  },
  installUnpackedExtensionForNode: async (payload: unknown) =>
    ipcRenderer.invoke("extensions:install-unpacked-for-node", payload),
  loadNodeExtensionsForPartition: async (payload: unknown) =>
    ipcRenderer.invoke("extensions:load-many", payload),
  launchNodeExtension: async (payload: unknown) =>
    ipcRenderer.invoke("extensions:launch-for-node", payload),
  onSharedSessionCookieChanged: (
    callback: (payload: { domain: string; cause: string; removed: boolean }) => void,
  ) => {
    const listener = (
      _event: unknown,
      payload: { domain: string; cause: string; removed: boolean },
    ) => {
      callback(payload);
    };

    ipcRenderer.on("session:cookie-changed", listener);
    return () => {
      ipcRenderer.off("session:cookie-changed", listener);
    };
  },
};

contextBridge.exposeInMainWorld("boardApi", boardApi);
