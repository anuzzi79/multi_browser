import { app, BrowserWindow, ipcMain, session, shell } from "electron";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SHARED_PARTITION = "persist:multi-browser-shared-session";
const BOARD_STATE_FILE = "board-state.json";
const CARD_SETS_FILE = "card-sets.json";
let sharedSessionCookieHooked = false;

type BoardPayload = {
  nodes: unknown[];
  viewport: {
    x: number;
    y: number;
    scale: number;
  };
};

type CardSetPayload = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  board: BoardPayload;
};

const DEFAULT_BOARD: BoardPayload = {
  nodes: [],
  viewport: { x: 0, y: 0, scale: 1 },
};

const DEFAULT_CARD_SETS: CardSetPayload[] = [];

const isBrokenPipeError = (error: unknown): boolean => {
  if (!error || typeof error !== "object") {
    return false;
  }

  const maybeError = error as { code?: string; message?: string };
  return (
    maybeError.code === "EPIPE" ||
    (typeof maybeError.message === "string" &&
      maybeError.message.toUpperCase().includes("EPIPE"))
  );
};

const guardProcessStdIoAgainstBrokenPipe = (): void => {
  const suppressBrokenPipe = (error: unknown) => {
    if (!isBrokenPipeError(error)) {
      throw error;
    }
  };

  process.stdout?.on("error", suppressBrokenPipe);
  process.stderr?.on("error", suppressBrokenPipe);

  process.on("uncaughtException", (error) => {
    if (isBrokenPipeError(error)) {
      return;
    }
    throw error;
  });
};

// Register this immediately so early startup logs cannot crash on broken pipes.
guardProcessStdIoAgainstBrokenPipe();

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

const isBoardPayload = (value: unknown): value is BoardPayload => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<BoardPayload>;
  const viewport = candidate.viewport;

  return (
    Array.isArray(candidate.nodes) &&
    !!viewport &&
    isFiniteNumber(viewport.x) &&
    isFiniteNumber(viewport.y) &&
    isFiniteNumber(viewport.scale)
  );
};

const isCardSetPayload = (value: unknown): value is CardSetPayload => {
  if (!value || typeof value !== "object") {
    return false;
  }

  const candidate = value as Partial<CardSetPayload>;
  return (
    isNonEmptyString(candidate.id) &&
    isNonEmptyString(candidate.name) &&
    isNonEmptyString(candidate.createdAt) &&
    isNonEmptyString(candidate.updatedAt) &&
    isBoardPayload(candidate.board)
  );
};

const isCardSetPayloadList = (value: unknown): value is CardSetPayload[] =>
  Array.isArray(value) && value.every((entry) => isCardSetPayload(entry));

const getBoardFilePath = (): string =>
  path.join(app.getPath("userData"), BOARD_STATE_FILE);

const getCardSetsFilePath = (): string =>
  path.join(app.getPath("userData"), CARD_SETS_FILE);

const loadBoardFromDisk = async (): Promise<BoardPayload> => {
  try {
    const raw = await fs.readFile(getBoardFilePath(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isBoardPayload(parsed) ? parsed : DEFAULT_BOARD;
  } catch {
    return DEFAULT_BOARD;
  }
};

const loadCardSetsFromDisk = async (): Promise<CardSetPayload[]> => {
  try {
    const raw = await fs.readFile(getCardSetsFilePath(), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isCardSetPayloadList(parsed) ? parsed : DEFAULT_CARD_SETS;
  } catch {
    return DEFAULT_CARD_SETS;
  }
};

const saveBoardToDisk = async (payload: BoardPayload): Promise<void> => {
  await fs.mkdir(app.getPath("userData"), { recursive: true });
  await fs.writeFile(getBoardFilePath(), JSON.stringify(payload, null, 2), "utf8");
};

const saveCardSetsToDisk = async (payload: CardSetPayload[]): Promise<void> => {
  await fs.mkdir(app.getPath("userData"), { recursive: true });
  await fs.writeFile(
    getCardSetsFilePath(),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
};

const saveBoardToDiskSync = (payload: BoardPayload): void => {
  fsSync.mkdirSync(app.getPath("userData"), { recursive: true });
  fsSync.writeFileSync(
    getBoardFilePath(),
    JSON.stringify(payload, null, 2),
    "utf8",
  );
};

const createMainWindow = async (): Promise<void> => {
  const mainWindow = new BrowserWindow({
    width: 1620,
    height: 980,
    minWidth: 1080,
    minHeight: 680,
    autoHideMenuBar: true,
    backgroundColor: "#0a1220",
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: false,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: "deny" };
  });

  const devServerUrl = process.env.VITE_DEV_SERVER_URL;

  if (devServerUrl) {
    await mainWindow.loadURL(devServerUrl);
    mainWindow.webContents.openDevTools({ mode: "detach" });
    return;
  }

  await mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
};

const registerIpcHandlers = (): void => {
  ipcMain.handle("board:load", async () => loadBoardFromDisk());

  ipcMain.handle("board:save", async (_event, payload: unknown) => {
    if (!isBoardPayload(payload)) {
      throw new Error("Invalid board payload");
    }
    await saveBoardToDisk(payload);
    return true;
  });

  ipcMain.on("board:save-sync", (event, payload: unknown) => {
    if (!isBoardPayload(payload)) {
      event.returnValue = { ok: false, error: "Invalid board payload" };
      return;
    }

    try {
      saveBoardToDiskSync(payload);
      event.returnValue = { ok: true };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unable to save board";
      event.returnValue = { ok: false, error: message };
    }
  });

  ipcMain.handle("board:get-shared-partition", () => SHARED_PARTITION);

  ipcMain.handle("card-sets:load", async () => loadCardSetsFromDisk());

  ipcMain.handle("card-sets:save-all", async (_event, payload: unknown) => {
    if (!isCardSetPayloadList(payload)) {
      throw new Error("Invalid card sets payload");
    }

    await saveCardSetsToDisk(payload);
    return true;
  });
};

const registerSharedSessionEvents = (): void => {
  if (sharedSessionCookieHooked) {
    return;
  }
  sharedSessionCookieHooked = true;

  const sharedSession = session.fromPartition(SHARED_PARTITION);
  sharedSession.cookies.on("changed", (_event, cookie, cause, removed) => {
    const domain = (cookie.domain ?? "").replace(/^\./, "").toLowerCase();
    if (!domain) {
      return;
    }

    for (const windowInstance of BrowserWindow.getAllWindows()) {
      if (!windowInstance.isDestroyed()) {
        windowInstance.webContents.send("session:cookie-changed", {
          domain,
          cause,
          removed,
        });
      }
    }
  });
};

app.whenReady().then(async () => {
  registerIpcHandlers();
  registerSharedSessionEvents();
  await createMainWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      void createMainWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
