import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  session,
  shell,
  webContents as electronWebContents,
} from "electron";
import type { Session, WebContents } from "electron";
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
let webContentsLifecycleHooked = false;
const tracedWebContents = new WeakSet<WebContents>();
const windowOpenHookedWebContents = new WeakSet<WebContents>();
const hookedDownloadSessions = new Set<string>();
const hookedRequestTraceSessions = new Set<string>();
const manualDownloadCooldown = new Map<string, number>();
const loadedExtensionsBySession = new Map<
  string,
  Map<string, BrowserExtensionPayload>
>();
let mainWindowRef: BrowserWindow | null = null;
const extensionPopupWindowRefs = new Set<BrowserWindow>();
let lastModifierState: { ctrlOrMeta: boolean; shift: boolean } = {
  ctrlOrMeta: false,
  shift: false,
};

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

type BrowserExtensionPayload = {
  id: string;
  name: string;
  version: string;
  path: string;
};

type ExtensionLaunchSource =
  | "action-popup"
  | "browser-action-popup"
  | "page-action-popup"
  | "options-ui"
  | "options-page";

type ExtensionLaunchPayload = {
  url: string;
  source: ExtensionLaunchSource;
};

const DEFAULT_BOARD: BoardPayload = {
  nodes: [],
  viewport: { x: 0, y: 0, scale: 1 },
};

const DEFAULT_CARD_SETS: CardSetPayload[] = [];
const TRACE_PREFIX = "[download-trace]";
const TRACE_URL_PATTERN =
  /(export|download|excel|xlsx|csv|attachment|spreadsheet|report|file)/i;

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

const traceDownloadFlow = (
  eventName: string,
  details: Record<string, unknown>,
): void => {
  const timestamp = new Date().toISOString();
  const payload = JSON.stringify(details);
  console.log(`${TRACE_PREFIX} ${timestamp} ${eventName} ${payload}`);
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

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");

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

const sanitizeDownloadFileName = (fileName: string): string => {
  const withoutReservedChars = fileName.replace(/[<>:"/\\|?*]/g, "_");
  const sanitized = Array.from(withoutReservedChars, (char) =>
    char.charCodeAt(0) < 32 ? "_" : char,
  )
    .join("")
    .trim();

  return sanitized.length > 0 ? sanitized : "download";
};

const buildUniqueDownloadPath = (
  downloadsDirectory: string,
  fileName: string,
): string => {
  const parsed = path.parse(fileName);
  const baseName = parsed.name || "download";
  const extension = parsed.ext ?? "";

  let suffix = 0;
  while (true) {
    const nextName =
      suffix === 0
        ? `${baseName}${extension}`
        : `${baseName} (${suffix})${extension}`;
    const candidatePath = path.join(downloadsDirectory, nextName);

    if (!fsSync.existsSync(candidatePath)) {
      return candidatePath;
    }

    suffix += 1;
  }
};

const normalizePathKey = (value: string): string =>
  path.resolve(value).replace(/\//g, "\\").toLowerCase();

const toBrowserExtensionPayload = (
  extension: Electron.Extension,
  extensionPath: string,
): BrowserExtensionPayload => ({
  id: extension.id,
  name: extension.name,
  version: extension.version ?? "",
  path: extensionPath,
});

const getOrCreateSessionExtensionMap = (
  sessionLabel: string,
): Map<string, BrowserExtensionPayload> => {
  const existing = loadedExtensionsBySession.get(sessionLabel);
  if (existing) {
    return existing;
  }

  const created = new Map<string, BrowserExtensionPayload>();
  loadedExtensionsBySession.set(sessionLabel, created);
  return created;
};

const getAllSessionExtensions = (
  targetSession: Session,
): Electron.Extension[] => {
  try {
    const extensions = targetSession.getAllExtensions();
    return Array.isArray(extensions) ? extensions : [];
  } catch {
    return [];
  }
};

const ensureUnpackedExtensionLoaded = async (
  targetSession: Session,
  sessionLabel: string,
  requestedPath: string,
): Promise<BrowserExtensionPayload> => {
  const resolvedPath = path.resolve(requestedPath);
  const pathKey = normalizePathKey(resolvedPath);
  const sessionMap = getOrCreateSessionExtensionMap(sessionLabel);

  const alreadyTracked = sessionMap.get(pathKey);
  if (alreadyTracked) {
    return alreadyTracked;
  }

  const alreadyLoaded = getAllSessionExtensions(targetSession).find(
    (extension) => normalizePathKey(extension.path) === pathKey,
  );

  if (alreadyLoaded) {
    const payload = toBrowserExtensionPayload(alreadyLoaded, resolvedPath);
    sessionMap.set(pathKey, payload);
    return payload;
  }

  const loaded = await targetSession.loadExtension(resolvedPath, {
    allowFileAccess: true,
  });
  const payload = toBrowserExtensionPayload(loaded, resolvedPath);
  sessionMap.set(pathKey, payload);

  traceDownloadFlow("extension-loaded", {
    sessionLabel,
    id: payload.id,
    name: payload.name,
    version: payload.version,
    path: payload.path,
  });

  return payload;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const getNestedManifestString = (
  manifest: unknown,
  segments: string[],
): string | undefined => {
  let current: unknown = manifest;
  for (const segment of segments) {
    if (!isRecord(current)) {
      return undefined;
    }
    current = current[segment];
  }

  return typeof current === "string" ? current.trim() : undefined;
};

const toExtensionResourceUrl = (
  extensionId: string,
  resourcePath: string,
): string => {
  if (/^[a-z]+:\/\//i.test(resourcePath)) {
    return resourcePath;
  }

  const normalizedPath = resourcePath.replace(/^\/+/, "");
  if (!normalizedPath) {
    return `chrome-extension://${extensionId}/`;
  }

  return `chrome-extension://${extensionId}/${normalizedPath}`;
};

const resolveExtensionLaunchPayload = (
  extension: Electron.Extension,
): ExtensionLaunchPayload | null => {
  const manifest = (extension as { manifest?: unknown }).manifest;
  if (!manifest) {
    return null;
  }

  const actionPopup = getNestedManifestString(manifest, [
    "action",
    "default_popup",
  ]);
  if (isNonEmptyString(actionPopup)) {
    return {
      url: toExtensionResourceUrl(extension.id, actionPopup),
      source: "action-popup",
    };
  }

  const browserActionPopup = getNestedManifestString(manifest, [
    "browser_action",
    "default_popup",
  ]);
  if (isNonEmptyString(browserActionPopup)) {
    return {
      url: toExtensionResourceUrl(extension.id, browserActionPopup),
      source: "browser-action-popup",
    };
  }

  const pageActionPopup = getNestedManifestString(manifest, [
    "page_action",
    "default_popup",
  ]);
  if (isNonEmptyString(pageActionPopup)) {
    return {
      url: toExtensionResourceUrl(extension.id, pageActionPopup),
      source: "page-action-popup",
    };
  }

  const optionsUiPage = getNestedManifestString(manifest, ["options_ui", "page"]);
  if (isNonEmptyString(optionsUiPage)) {
    return {
      url: toExtensionResourceUrl(extension.id, optionsUiPage),
      source: "options-ui",
    };
  }

  const optionsPage = getNestedManifestString(manifest, ["options_page"]);
  if (isNonEmptyString(optionsPage)) {
    return {
      url: toExtensionResourceUrl(extension.id, optionsPage),
      source: "options-page",
    };
  }

  return null;
};

const openExtensionLaunchWindow = async (
  partition: string,
  extensionName: string,
  targetUrl: string,
): Promise<void> => {
  const parentWindow =
    BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const popupWindow = new BrowserWindow({
    width: 420,
    height: 700,
    minWidth: 320,
    minHeight: 220,
    autoHideMenuBar: true,
    show: false,
    title: `${extensionName} - Extension`,
    backgroundColor: "#0a1220",
    parent: parentWindow,
    webPreferences: {
      partition,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  popupWindow.once("ready-to-show", () => {
    if (!popupWindow.isDestroyed()) {
      popupWindow.show();
    }
  });

  const popupTitle = popupWindow.getTitle();
  popupWindow.on("closed", () => {
    extensionPopupWindowRefs.delete(popupWindow);
    traceDownloadFlow("extension-window-closed", {
      partition,
      title: popupTitle,
      targetUrl: truncate(targetUrl),
    });
  });

  extensionPopupWindowRefs.add(popupWindow);

  await popupWindow.loadURL(targetUrl);
};

const isLikelyExportUrl = (value: string): boolean => TRACE_URL_PATTERN.test(value);

const truncate = (value: string, max = 240): string =>
  value.length > max ? `${value.slice(0, max)}...` : value;

const isHttpLikeUrl = (value: string): boolean => /^https?:\/\//i.test(value);
const isTabLikeOpenDisposition = (value: string): boolean =>
  value === "foreground-tab" || value === "background-tab";

const publishModifierStateToRenderer = (
  nextState: { ctrlOrMeta: boolean; shift: boolean },
): void => {
  if (
    nextState.ctrlOrMeta === lastModifierState.ctrlOrMeta &&
    nextState.shift === lastModifierState.shift
  ) {
    return;
  }

  lastModifierState = nextState;
  if (!mainWindowRef || mainWindowRef.isDestroyed()) {
    return;
  }

  mainWindowRef.webContents.send("input:modifiers-changed", nextState);
};

const isInquireRootUrl = (value: string): boolean => {
  try {
    const parsed = new URL(value);
    return parsed.pathname === "/inquire" || parsed.pathname === "/inquire/";
  } catch {
    return false;
  }
};

const isLikelyTransientExportPopup = (
  popupUrl: string,
  referrerUrl: string,
): boolean => {
  if (!isInquireRootUrl(popupUrl)) {
    return false;
  }

  return /[?&]action=eiss\b/i.test(referrerUrl) || isLikelyExportUrl(referrerUrl);
};

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".bmp",
  ".svg",
  ".ico",
]);

const getHeaderValue = (
  headers: Record<string, string[] | undefined> | undefined,
  headerName: string,
): string | undefined => {
  if (!headers) {
    return undefined;
  }

  const targetName = headerName.toLowerCase();
  for (const [name, values] of Object.entries(headers)) {
    if (name.toLowerCase() !== targetName || !values || values.length === 0) {
      continue;
    }
    return values.join(", ");
  }

  return undefined;
};

const decodeHttpHeaderValue = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

const extractAttachmentFileName = (
  contentDisposition: string | undefined,
): string | undefined => {
  if (!contentDisposition) {
    return undefined;
  }

  // RFC 5987: filename*=UTF-8''foo.xlsx
  const utf8Match = contentDisposition.match(
    /filename\*\s*=\s*(?:UTF-8''|utf-8'')(?<value>[^;]+)/i,
  );
  if (utf8Match?.groups?.value) {
    const raw = utf8Match.groups.value.trim().replace(/^"|"$/g, "");
    return decodeHttpHeaderValue(raw);
  }

  const filenameMatch = contentDisposition.match(/filename\s*=\s*(?<value>[^;]+)/i);
  if (!filenameMatch?.groups?.value) {
    return undefined;
  }

  const raw = filenameMatch.groups.value.trim().replace(/^"|"$/g, "");
  return decodeHttpHeaderValue(raw);
};

const isAttachmentDownloadCandidate = (
  url: string,
  contentDisposition: string | undefined,
  contentType: string | undefined,
): { isCandidate: boolean; fileName: string | undefined } => {
  if (!contentDisposition || !/attachment/i.test(contentDisposition)) {
    return { isCandidate: false, fileName: undefined };
  }

  const fileName = extractAttachmentFileName(contentDisposition);
  const lowerContentType = (contentType ?? "").toLowerCase();
  if (lowerContentType.startsWith("image/")) {
    return { isCandidate: false, fileName };
  }

  const urlPath = url.split("?")[0];
  const urlExt = path.extname(urlPath).toLowerCase();
  const fileExt = fileName ? path.extname(fileName).toLowerCase() : "";
  const effectiveExt = fileExt || urlExt;

  if (effectiveExt && IMAGE_EXTENSIONS.has(effectiveExt)) {
    return { isCandidate: false, fileName };
  }

  return { isCandidate: true, fileName };
};

const maybeTriggerManualDownload = (
  details: Electron.OnHeadersReceivedListenerDetails,
  contentDisposition: string | undefined,
  contentType: string | undefined,
): void => {
  const { isCandidate, fileName } = isAttachmentDownloadCandidate(
    details.url,
    contentDisposition,
    contentType,
  );
  if (!isCandidate) {
    return;
  }

  const key = `${details.webContentsId ?? "unknown"}:${details.url}`;
  const now = Date.now();
  const lastTriggeredAt = manualDownloadCooldown.get(key) ?? 0;
  if (now - lastTriggeredAt < 10000) {
    return;
  }
  manualDownloadCooldown.set(key, now);

  // Opportunistic cleanup to keep the map bounded.
  if (manualDownloadCooldown.size > 400) {
    for (const [entryKey, at] of manualDownloadCooldown.entries()) {
      if (now - at > 60000) {
        manualDownloadCooldown.delete(entryKey);
      }
    }
  }

  setTimeout(() => {
    const sourceWebContents =
      typeof details.webContentsId === "number"
        ? electronWebContents.fromId(details.webContentsId)
        : undefined;
    const targetWebContents =
      sourceWebContents && !sourceWebContents.isDestroyed()
        ? sourceWebContents
        : BrowserWindow.getAllWindows()[0]?.webContents;

    if (!targetWebContents || targetWebContents.isDestroyed()) {
      traceDownloadFlow("manual-download-skip-no-webcontents", {
        url: truncate(details.url),
        fileName,
        webContentsId: details.webContentsId,
      });
      return;
    }

    traceDownloadFlow("manual-download-triggered", {
      url: truncate(details.url),
      fileName,
      webContentsId: details.webContentsId,
      contentType,
      contentDisposition,
    });

    try {
      targetWebContents.downloadURL(details.url);
    } catch (error) {
      traceDownloadFlow("manual-download-error", {
        url: truncate(details.url),
        fileName,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }, 0);
};

const attachWebContentsTrace = (
  webContents: WebContents,
  sourceLabel: string,
): void => {
  if (tracedWebContents.has(webContents)) {
    return;
  }
  tracedWebContents.add(webContents);

  webContents.on("did-start-navigation", (_event, url, isInPlace, isMainFrame) => {
    if (!isMainFrame && !isLikelyExportUrl(url)) {
      return;
    }

    traceDownloadFlow("did-start-navigation", {
      sourceLabel,
      webContentsId: webContents.id,
      url: truncate(url),
      isMainFrame,
      isInPlace,
    });
  });

  webContents.on(
    "did-redirect-navigation",
    (_event, url, isInPlace, isMainFrame) => {
      if (!isMainFrame && !isLikelyExportUrl(url)) {
        return;
      }

      traceDownloadFlow("did-redirect-navigation", {
        sourceLabel,
        webContentsId: webContents.id,
        url: truncate(url),
        isMainFrame,
        isInPlace,
      });
    },
  );

  webContents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedUrl, isMainFrame) => {
      if (!isMainFrame && !isLikelyExportUrl(validatedUrl)) {
        return;
      }

      traceDownloadFlow("did-fail-load", {
        sourceLabel,
        webContentsId: webContents.id,
        errorCode,
        errorDescription,
        url: truncate(validatedUrl),
        isMainFrame,
      });
    },
  );

  webContents.on("did-finish-load", () => {
    traceDownloadFlow("did-finish-load", {
      sourceLabel,
      webContentsId: webContents.id,
      url: truncate(webContents.getURL()),
    });
  });
};

const installWindowOpenHandling = (
  webContents: WebContents,
  sourceLabel: string,
): void => {
  if (windowOpenHookedWebContents.has(webContents)) {
    return;
  }
  windowOpenHookedWebContents.add(webContents);

  webContents.setWindowOpenHandler(({ url, referrer, disposition }) => {
    const openedFromAppUi = isAppControlledUrl(referrer.url);
    const normalizedDisposition = String(disposition ?? "");
    const isDownloadLikeOpen =
      normalizedDisposition === "save-to-disk" || isLikelyExportUrl(url);

    const shouldCreateBoardCard =
      !openedFromAppUi &&
      !isDownloadLikeOpen &&
      isHttpLikeUrl(url) &&
      isTabLikeOpenDisposition(normalizedDisposition);

    let action:
      | "allow"
      | "deny-open-external"
      | "deny-download-trigger"
      | "deny-create-board-card";
    if (openedFromAppUi) {
      action = "deny-open-external";
    } else if (shouldCreateBoardCard) {
      action = "deny-create-board-card";
    } else if (isDownloadLikeOpen) {
      action = "deny-download-trigger";
    } else {
      action = "allow";
    }

    traceDownloadFlow("setWindowOpenHandler", {
      sourceLabel,
      webContentsId: webContents.id,
      url: truncate(url),
      referrer: truncate(referrer.url),
      disposition: normalizedDisposition,
      openedFromAppUi,
      isDownloadLikeOpen,
      action,
    });

    if (openedFromAppUi) {
      if (isHttpLikeUrl(url)) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    }

    if (shouldCreateBoardCard) {
      if (mainWindowRef && !mainWindowRef.isDestroyed()) {
        mainWindowRef.webContents.send("board:open-link-in-card", {
          sourceWebContentsId: webContents.id,
          url,
          disposition: normalizedDisposition,
        });
      }

      return { action: "deny" };
    }

    if (isDownloadLikeOpen) {
      setTimeout(() => {
        if (webContents.isDestroyed()) {
          traceDownloadFlow("window-open-download-skip-destroyed", {
            sourceLabel,
            url: truncate(url),
          });
          return;
        }

        try {
          webContents.downloadURL(url);
          traceDownloadFlow("window-open-download-triggered", {
            sourceLabel,
            webContentsId: webContents.id,
            url: truncate(url),
            disposition: normalizedDisposition,
          });
        } catch (error) {
          traceDownloadFlow("window-open-download-error", {
            sourceLabel,
            webContentsId: webContents.id,
            url: truncate(url),
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }, 0);
      return { action: "deny" };
    }

    return { action: "allow" };
  });

  webContents.on("did-create-window", (window, details) => {
    const childLabel = `${sourceLabel}:popup`;
    const referrerUrl =
      (details as { referrer?: { url?: string } }).referrer?.url ?? "";
    const shouldHideAsTransientExport = isLikelyTransientExportPopup(
      details.url,
      referrerUrl,
    );

    traceDownloadFlow("did-create-window", {
      sourceLabel,
      parentWebContentsId: webContents.id,
      childWebContentsId: window.webContents.id,
      url: truncate(details.url),
      referrer: truncate(referrerUrl),
      frameName: details.frameName,
      disposition: details.disposition,
      shouldHideAsTransientExport,
    });

    attachWebContentsTrace(window.webContents, childLabel);
    installWindowOpenHandling(window.webContents, childLabel);

    if (shouldHideAsTransientExport) {
      const closeTransientPopup = (reason: string) => {
        setTimeout(() => {
          if (window.isDestroyed()) {
            return;
          }

          traceDownloadFlow("transient-popup-close", {
            sourceLabel: childLabel,
            childWebContentsId: window.webContents.id,
            reason,
            url: truncate(details.url),
          });
          window.close();
        }, 250);
      };

      try {
        window.hide();
      } catch {
        // Ignore; some platforms may reject hide before first paint.
      }

      window.once("ready-to-show", () => {
        try {
          window.hide();
        } catch {
          // Ignore; we can still close it after load.
        }
      });

      window.webContents.once("did-finish-load", () => {
        closeTransientPopup("did-finish-load");
      });

      window.webContents.once("did-fail-load", () => {
        closeTransientPopup("did-fail-load");
      });
    }
  });
};

const registerWebContentsLifecycleEvents = (): void => {
  if (webContentsLifecycleHooked) {
    return;
  }
  webContentsLifecycleHooked = true;

  app.on("web-contents-created", (_event, createdWebContents) => {
    const type = createdWebContents.getType();
    if (type !== "window" && type !== "webview" && type !== "browserView") {
      return;
    }

    const sourceLabel = `created:${type}`;
    traceDownloadFlow("web-contents-created", {
      sourceLabel,
      webContentsId: createdWebContents.id,
      type,
    });

    attachWebContentsTrace(createdWebContents, sourceLabel);
    installWindowOpenHandling(createdWebContents, sourceLabel);

    createdWebContents.on("before-input-event", (_event, input) => {
      const nextState = {
        ctrlOrMeta: Boolean(input.control || input.meta),
        shift: Boolean(input.shift),
      };
      publishModifierStateToRenderer(nextState);
    });

    createdWebContents.on("render-process-gone", (_event, details) => {
      traceDownloadFlow("render-process-gone", {
        sourceLabel,
        webContentsId: createdWebContents.id,
        reason: details.reason,
        exitCode: details.exitCode,
      });
    });
  });
};

const isAppControlledUrl = (value: string): boolean => {
  if (!value) {
    return false;
  }

  try {
    const parsed = new URL(value);
    return (
      parsed.protocol === "file:" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1"
    );
  } catch {
    return value.startsWith("file://");
  }
};

const createMainWindow = async (): Promise<void> => {
  if (mainWindowRef && !mainWindowRef.isDestroyed()) {
    mainWindowRef.focus();
    return;
  }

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

  attachWebContentsTrace(mainWindow.webContents, "main-window");
  installWindowOpenHandling(mainWindow.webContents, "main-window");
  mainWindowRef = mainWindow;
  mainWindow.on("closed", () => {
    traceDownloadFlow("main-window-closed", {
      webContentsId: mainWindow.webContents.id,
    });
    mainWindowRef = null;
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

  ipcMain.handle(
    "extensions:install-unpacked-for-node",
    async (_event, payload: unknown) => {
      if (!payload || typeof payload !== "object") {
        throw new Error("Invalid extension install payload");
      }

      const candidate = payload as {
        nodeId?: unknown;
        partition?: unknown;
        existingPaths?: unknown;
      };
      if (
        !isNonEmptyString(candidate.nodeId) ||
        !isNonEmptyString(candidate.partition) ||
        !isStringArray(candidate.existingPaths)
      ) {
        throw new Error("Invalid extension install payload");
      }

      const parentWindow =
        BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const picker = await dialog.showOpenDialog(parentWindow, {
        title: "Seleziona cartella estensione unpacked",
        properties: ["openDirectory"],
      });

      if (picker.canceled || picker.filePaths.length === 0) {
        return { cancelled: true };
      }

      const selectedPath = path.resolve(picker.filePaths[0]);
      try {
        const stat = fsSync.statSync(selectedPath);
        if (!stat.isDirectory()) {
          return {
            cancelled: false,
            error: "La cartella selezionata non e valida.",
          };
        }
      } catch {
        return {
          cancelled: false,
          error: "Impossibile leggere la cartella selezionata.",
        };
      }

      try {
        const targetSession = session.fromPartition(candidate.partition);
        const extension = await ensureUnpackedExtensionLoaded(
          targetSession,
          candidate.partition,
          selectedPath,
        );

        return {
          cancelled: false,
          extension,
        };
      } catch (error) {
        return {
          cancelled: false,
          error:
            error instanceof Error
              ? error.message
              : "Installazione estensione non riuscita.",
        };
      }
    },
  );

  ipcMain.handle("extensions:load-many", async (_event, payload: unknown) => {
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid extensions load payload");
    }

    const candidate = payload as {
      partition?: unknown;
      paths?: unknown;
    };
    if (!isNonEmptyString(candidate.partition) || !isStringArray(candidate.paths)) {
      throw new Error("Invalid extensions load payload");
    }

    const uniquePaths = Array.from(
      new Set(candidate.paths.map((entry) => entry.trim()).filter(Boolean)),
    );
    const targetSession = session.fromPartition(candidate.partition);

    const results: Array<{
      path: string;
      loaded: boolean;
      extension?: BrowserExtensionPayload;
      error?: string;
    }> = [];

    for (const extensionPath of uniquePaths) {
      try {
        const extension = await ensureUnpackedExtensionLoaded(
          targetSession,
          candidate.partition,
          extensionPath,
        );
        results.push({
          path: extensionPath,
          loaded: true,
          extension,
        });
      } catch (error) {
        results.push({
          path: extensionPath,
          loaded: false,
          error:
            error instanceof Error
              ? error.message
              : "Unable to load extension",
        });
      }
    }

    return results;
  });

  ipcMain.handle("extensions:launch-for-node", async (_event, payload: unknown) => {
    if (!payload || typeof payload !== "object") {
      throw new Error("Invalid extension launch payload");
    }

    const candidate = payload as {
      nodeId?: unknown;
      partition?: unknown;
      extensionPath?: unknown;
      extensionId?: unknown;
    };
    if (
      !isNonEmptyString(candidate.nodeId) ||
      !isNonEmptyString(candidate.partition) ||
      !isNonEmptyString(candidate.extensionPath)
    ) {
      throw new Error("Invalid extension launch payload");
    }

    if (candidate.extensionId !== undefined && typeof candidate.extensionId !== "string") {
      throw new Error("Invalid extension launch payload");
    }

    try {
      const targetSession = session.fromPartition(candidate.partition);
      const extensionData = await ensureUnpackedExtensionLoaded(
        targetSession,
        candidate.partition,
        candidate.extensionPath,
      );

      const loadedExtension = getAllSessionExtensions(targetSession).find(
        (entry) =>
          entry.id === extensionData.id ||
          normalizePathKey(entry.path) === normalizePathKey(extensionData.path),
      );

      if (!loadedExtension) {
        return {
          ok: false,
          error: "Estensione non disponibile nella sessione corrente.",
        };
      }

      const launchPayload = resolveExtensionLaunchPayload(loadedExtension);
      if (!launchPayload) {
        return {
          ok: false,
          error:
            "Questa estensione non espone popup o pagina opzioni apribile.",
        };
      }

      await openExtensionLaunchWindow(
        candidate.partition,
        loadedExtension.name,
        launchPayload.url,
      );

      traceDownloadFlow("extension-launch", {
        nodeId: candidate.nodeId,
        partition: candidate.partition,
        extensionId: loadedExtension.id,
        extensionName: loadedExtension.name,
        extensionPath: extensionData.path,
        launchUrl: launchPayload.url,
        source: launchPayload.source,
      });

      return {
        ok: true,
        source: launchPayload.source,
        url: launchPayload.url,
      };
    } catch (error) {
      return {
        ok: false,
        error:
          error instanceof Error ? error.message : "Avvio estensione non riuscito.",
      };
    }
  });
};

const registerSessionDownloadEvents = (
  targetSession: Session,
  sessionLabel: string,
): void => {
  if (hookedDownloadSessions.has(sessionLabel)) {
    return;
  }
  hookedDownloadSessions.add(sessionLabel);

  targetSession.on("will-download", (_event, item) => {
    const downloadsDirectory = app.getPath("downloads");
    const sanitizedFileName = sanitizeDownloadFileName(item.getFilename());
    const targetPath = buildUniqueDownloadPath(
      downloadsDirectory,
      sanitizedFileName,
    );

    traceDownloadFlow("will-download", {
      sessionLabel,
      url: truncate(item.getURL()),
      originalFileName: item.getFilename(),
      mimeType: item.getMimeType(),
      targetPath,
    });

    item.setSavePath(targetPath);

    item.on("updated", (_updateEvent, state) => {
      if (state !== "interrupted") {
        return;
      }

      traceDownloadFlow("download-updated", {
        sessionLabel,
        state,
        url: truncate(item.getURL()),
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
      });
    });

    item.once("done", (_doneEvent, state) => {
      traceDownloadFlow("download-done", {
        sessionLabel,
        state,
        url: truncate(item.getURL()),
        savePath: item.getSavePath(),
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
      });
    });
  });
};

const registerSessionRequestTracing = (
  targetSession: Session,
  sessionLabel: string,
): void => {
  if (hookedRequestTraceSessions.has(sessionLabel)) {
    return;
  }
  hookedRequestTraceSessions.add(sessionLabel);

  targetSession.webRequest.onBeforeRequest(
    { urls: ["*://*/*"] },
    (details, callback) => {
      const isFrameNavigation =
        details.resourceType === "mainFrame" ||
        details.resourceType === "subFrame";

      if (isFrameNavigation || isLikelyExportUrl(details.url)) {
        traceDownloadFlow("request-before", {
          sessionLabel,
          id: details.id,
          method: details.method,
          resourceType: details.resourceType,
          webContentsId: details.webContentsId,
          url: truncate(details.url),
        });
      }

      callback({ cancel: false });
    },
  );

  targetSession.webRequest.onHeadersReceived(
    { urls: ["*://*/*"] },
    (details, callback) => {
      const contentDisposition = getHeaderValue(
        details.responseHeaders,
        "content-disposition",
      );
      const contentType = getHeaderValue(details.responseHeaders, "content-type");
      const location = getHeaderValue(details.responseHeaders, "location");

      const hasFileHeaders =
        !!contentDisposition ||
        (typeof contentType === "string" &&
          /(excel|spreadsheet|csv|octet-stream)/i.test(contentType));
      const shouldTrace =
        hasFileHeaders ||
        !!location ||
        isLikelyExportUrl(details.url) ||
        details.resourceType === "mainFrame" ||
        details.resourceType === "subFrame";

      if (shouldTrace) {
        traceDownloadFlow("response-headers", {
          sessionLabel,
          id: details.id,
          statusLine: details.statusLine,
          resourceType: details.resourceType,
          webContentsId: details.webContentsId,
          url: truncate(details.url),
          location: location ? truncate(location) : undefined,
          contentDisposition,
          contentType,
        });
      }

      maybeTriggerManualDownload(details, contentDisposition, contentType);

      callback({
        cancel: false,
        responseHeaders: details.responseHeaders,
      });
    },
  );
};

const registerSharedSessionEvents = (): void => {
  const sharedSession = session.fromPartition(SHARED_PARTITION);
  const defaultSession = session.defaultSession;

  if (!sharedSessionCookieHooked) {
    sharedSessionCookieHooked = true;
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
  }

  registerSessionDownloadEvents(sharedSession, "shared");
  registerSessionRequestTracing(sharedSession, "shared");
  registerSessionDownloadEvents(defaultSession, "default");
  registerSessionRequestTracing(defaultSession, "default");
};

app.whenReady().then(async () => {
  registerIpcHandlers();
  registerWebContentsLifecycleEvents();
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
