// The only doorway between the window and the rest of the app: two
// functions, nothing else from Node or Electron is exposed to the page.
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("coid", {
  async call(method, params) {
    const reply = await ipcRenderer.invoke("coid:call", method, params);
    if (!reply.ok) throw new Error(reply.error);
    return reply.result;
  },
  on(listener) {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on("coid:event", handler);
    return () => ipcRenderer.removeListener("coid:event", handler);
  },
});
