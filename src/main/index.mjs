import { app, BrowserWindow, ipcMain, shell, dialog, safeStorage, session } from "electron";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCore } from "../core/core.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
let win = null;
let core = null;
let closing = false;

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 780,
    minWidth: 380,
    minHeight: 520,
    backgroundColor: "#0b0e17",
    title: "COID AI",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(here, "../preload/index.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Links open in the user's browser; the window itself never leaves the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  win.webContents.on("will-navigate", (event, url) => {
    if (url !== win.webContents.getURL()) event.preventDefault();
  });

  if (process.env.ELECTRON_RENDERER_URL) win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else win.loadFile(path.join(here, "../renderer/index.html"));
  win.on("closed", () => (win = null));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    // While developing, COID_AI_DATA points the app at models already downloaded
    // for testing; an installed app always uses its own folder.
    const dataDir = (!app.isPackaged && process.env.COID_AI_DATA) || app.getPath("userData");
    core = await createCore({
      dataDir,
      version: app.getVersion(),
      // Connector settings such as keys are locked with the system's own
      // protection (Keychain, Windows data protection, the Linux keyring).
      ...(safeStorage.isEncryptionAvailable()
        ? { secrets: { seal: (text) => safeStorage.encryptString(text).toString("base64"), open: (text) => safeStorage.decryptString(Buffer.from(text, "base64")) } }
        : {}),
      // Sign-in pages for online connectors open in the user's own browser.
      openExternal: (address) => shell.openExternal(address),
      // The system's own folder picker: the screen never names a path itself.
      pickFolder: async () => {
        const result = await dialog.showOpenDialog(win, { title: "Choose a project folder", properties: ["openDirectory", "createDirectory"] });
        return result.canceled ? null : result.filePaths[0] || null;
      },
    });
    core.on((event) => {
      // "Remove everything" finished: clear the window's own saved data too, then close.
      if (event.type === "app.quit") {
        closing = true;
        session.defaultSession.clearStorageData().catch(() => {}).finally(() => app.quit());
        return;
      }
      win?.webContents.send("coid:event", event);
    });
    ipcMain.handle("coid:call", async (event, method, params) => {
      try {
        // Only the app's own page may ask; a frame inside it may not.
        if (event.senderFrame !== win?.webContents.mainFrame) throw new Error("Not allowed.");
        return { ok: true, result: await core.call(String(method), params) };
      } catch (error) {
        return { ok: false, error: error?.message || "Something went wrong." };
      }
    });
    createWindow();
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) createWindow();
    });
  }).catch((error) => {
    dialog.showErrorBox("COID AI could not start", error?.message || "Something went wrong.");
    app.quit();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  // The model runner is a separate program: make sure it stops with the app.
  app.on("before-quit", (event) => {
    if (closing || !core) return;
    closing = true;
    event.preventDefault();
    core.close().finally(() => app.quit());
  });
}
