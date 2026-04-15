import {
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import "./App.css";
import {
  type BoardState,
  type BrowserNode,
  type BrowserExtension,
  type Environment,
  type EnvironmentColor,
  type NodeMode,
  DEFAULT_BOARD_STATE,
  DEFAULT_SHARED_PARTITION,
  ENVIRONMENT_COLORS,
} from "./board-types";

const LOCAL_STORAGE_KEY = "multi-browser-board-state-v1";
const CARD_SETS_STORAGE_KEY = "multi-browser-card-sets-v1";
const MODE_ORDER: NodeMode[] = ["live", "snapshot", "sleep"];
const ZOOM_MIN = 0.05;
const ZOOM_MAX = 6;
const FRAME_ZOOM_MAX = 3.5;
const AUTH_AUTO_WAKE_ENABLED = false;

type SavedCardSet = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  board: BoardState;
};

type NodeContextMenuState = {
  nodeId: string;
  x: number;
  y: number;
};

type CardSetItemContextMenuState = {
  setId: string;
  x: number;
  y: number;
};

type SelectionMode = "replace" | "add" | "subtract";

type InteractionState =
  | {
      type: "pan";
      startX: number;
      startY: number;
      originX: number;
      originY: number;
    }
  | {
      type: "drag-nodes";
      nodeIds: string[];
      startX: number;
      startY: number;
      originsByNodeId: Record<string, { x: number; y: number }>;
    }
  | {
      type: "resize-selection";
      nodeIds: string[];
      startX: number;
      startY: number;
      handle: "nw" | "ne" | "sw" | "se";
      initialBounds: {
        minX: number;
        minY: number;
        maxX: number;
        maxY: number;
        width: number;
        height: number;
      };
      initialNodesById: Record<
        string,
        { x: number; y: number; width: number; height: number }
      >;
    }
  | {
      type: "marquee-select";
      mode: SelectionMode;
      baseSelectionIds: string[];
      startWorldX: number;
      startWorldY: number;
      currentWorldX: number;
      currentWorldY: number;
    }
  | {
      type: "drag-environment";
      environmentId: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
      nodeOrigins: Record<string, { x: number; y: number }>;
    }
  | {
      type: "resize-environment";
      environmentId: string;
      startX: number;
      startY: number;
      handle: "nw" | "ne" | "sw" | "se";
      initialEnv: { x: number; y: number; width: number; height: number };
    };

type CopiedNodeTemplate = Pick<
  BrowserNode,
  | "url"
  | "requestedUrl"
  | "resumeUrl"
  | "width"
  | "height"
  | "mode"
  | "extensions"
  | "environmentId"
> & {
  offsetX: number;
  offsetY: number;
};

const getPartitionForEnvironment = (
  environmentId: string | null,
  sharedPartition: string,
): string =>
  environmentId ? `persist:env-${environmentId}` : sharedPartition;

const cloneDefaultBoard = (): BoardState => ({
  nodes: [],
  environments: [],
  viewport: { ...DEFAULT_BOARD_STATE.viewport },
});

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

const clamp = (value: number, min: number, max: number): number =>
  Math.min(max, Math.max(min, value));

const normalizeMode = (value: unknown): NodeMode =>
  value === "snapshot" || value === "sleep" ? value : "live";

const normalizeExtensions = (value: unknown): BrowserExtension[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  const normalized: BrowserExtension[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== "object") {
      continue;
    }

    const raw = entry as Partial<BrowserExtension>;
    if (
      typeof raw.id !== "string" ||
      typeof raw.name !== "string" ||
      typeof raw.version !== "string" ||
      typeof raw.path !== "string"
    ) {
      continue;
    }

    normalized.push({
      id: raw.id,
      name: raw.name,
      version: raw.version,
      path: raw.path,
    });
  }

  return normalized;
};

const normalizeUrl = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return "https://example.com";
  }

  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed;
  }

  return `https://${trimmed}`;
};

const getHostname = (value: string): string => {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return "";
  }
};

const getRootDomain = (hostname: string): string => {
  const parts = hostname.split(".").filter(Boolean);
  if (parts.length < 2) {
    return hostname;
  }
  return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
};

const domainMatchesHostname = (hostname: string, domain: string): boolean => {
  if (!hostname || !domain) {
    return false;
  }

  return hostname === domain || hostname.endsWith(`.${domain}`);
};

const isLikelyAuthUrl = (value: string): boolean => {
  const probe = value.toLowerCase();
  return /(login|sign-?in|auth|oauth|sso|session)/.test(probe);
};

const getRecoveryUrl = (node: BrowserNode): string =>
  node.resumeUrl || node.requestedUrl || node.url;

const isEditableTarget = (target: EventTarget | null): boolean => {
  const element = target as HTMLElement | null;
  if (!element) {
    return false;
  }

  const tagName = element.tagName;
  return (
    element.isContentEditable ||
    tagName === "INPUT" ||
    tagName === "TEXTAREA" ||
    tagName === "SELECT"
  );
};

const escapeCsvField = (value: string): string => {
  const escaped = value.replace(/"/g, "\"\"");
  return `"${escaped}"`;
};

const replaceProjectInUrl = (value: string, nextProjectId: string): string => {
  const trimmed = value.trim();
  if (!trimmed) {
    return value;
  }

  let nextUrl = trimmed.replace(/\/project\/\d+/gi, `/project/${nextProjectId}`);
  nextUrl = nextUrl.replace(/([?&](?:PID|pid)=)\d+/g, `$1${nextProjectId}`);
  nextUrl = nextUrl.replace(
    /([?&](?:projectId|project_id)=)\d+/gi,
    `$1${nextProjectId}`,
  );
  return nextUrl;
};

const normalizeBoardState = (value: unknown): BoardState => {
  if (!value || typeof value !== "object") {
    return cloneDefaultBoard();
  }

  const candidate = value as Partial<BoardState>;
  const viewport = candidate.viewport;
  const hasViewport =
    !!viewport &&
    isFiniteNumber(viewport.x) &&
    isFiniteNumber(viewport.y) &&
    isFiniteNumber(viewport.scale);

  const nodes = Array.isArray(candidate.nodes)
    ? candidate.nodes
        .map((node, index): BrowserNode | null => {
          if (!node || typeof node !== "object") {
            return null;
          }

          const raw = node as Partial<BrowserNode>;
          if (
            typeof raw.id !== "string" ||
            typeof raw.url !== "string" ||
            !isFiniteNumber(raw.x) ||
            !isFiniteNumber(raw.y) ||
            !isFiniteNumber(raw.width) ||
            !isFiniteNumber(raw.height) ||
            !isFiniteNumber(raw.zIndex)
          ) {
            return null;
          }

          return {
            id: raw.id || `node-${index}`,
            url: normalizeUrl(raw.url),
            requestedUrl:
              typeof raw.requestedUrl === "string" && raw.requestedUrl.trim()
                ? normalizeUrl(raw.requestedUrl)
                : normalizeUrl(raw.url),
            resumeUrl:
              typeof raw.resumeUrl === "string" && raw.resumeUrl.trim()
                ? normalizeUrl(raw.resumeUrl)
                : typeof raw.requestedUrl === "string" && raw.requestedUrl.trim()
                  ? normalizeUrl(raw.requestedUrl)
                  : normalizeUrl(raw.url),
            x: raw.x,
            y: raw.y,
            width: clamp(raw.width, 280, 1800),
            height: clamp(raw.height, 180, 1300),
            zIndex: raw.zIndex,
            mode: normalizeMode(raw.mode),
            revision: isFiniteNumber(raw.revision) ? raw.revision : 0,
            extensions: normalizeExtensions(raw.extensions),
            environmentId:
              typeof raw.environmentId === "string" ? raw.environmentId : null,
          };
        })
        .filter((node): node is BrowserNode => node !== null)
    : [];

  const environments = Array.isArray(
    (candidate as Record<string, unknown>).environments,
  )
    ? ((candidate as Record<string, unknown>).environments as unknown[])
        .map((env): Environment | null => {
          if (!env || typeof env !== "object") {
            return null;
          }

          const raw = env as Partial<Environment>;
          if (
            typeof raw.id !== "string" ||
            typeof raw.name !== "string" ||
            !isFiniteNumber(raw.x) ||
            !isFiniteNumber(raw.y) ||
            !isFiniteNumber(raw.width) ||
            !isFiniteNumber(raw.height) ||
            !isFiniteNumber(raw.zIndex)
          ) {
            return null;
          }

          return {
            id: raw.id,
            name: raw.name,
            color: ENVIRONMENT_COLORS.includes(raw.color as EnvironmentColor)
              ? (raw.color as EnvironmentColor)
              : "orange",
            x: raw.x,
            y: raw.y,
            width: Math.max(raw.width, 200),
            height: Math.max(raw.height, 150),
            zIndex: raw.zIndex,
          };
        })
        .filter((env): env is Environment => env !== null)
    : [];

  return {
    nodes,
    environments,
    viewport: hasViewport
      ? {
          x: viewport.x,
          y: viewport.y,
          scale: clamp(viewport.scale, ZOOM_MIN, ZOOM_MAX),
        }
      : { ...DEFAULT_BOARD_STATE.viewport },
  };
};

const normalizeCardSetList = (value: unknown): SavedCardSet[] => {
  if (!Array.isArray(value)) {
    return [];
  }

  return value
    .map((entry): SavedCardSet | null => {
      if (!entry || typeof entry !== "object") {
        return null;
      }

      const raw = entry as Partial<SavedCardSet>;
      if (
        typeof raw.id !== "string" ||
        typeof raw.name !== "string" ||
        typeof raw.createdAt !== "string" ||
        typeof raw.updatedAt !== "string"
      ) {
        return null;
      }

      return {
        id: raw.id,
        name: raw.name,
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
        board: normalizeBoardState(raw.board),
      };
    })
    .filter((entry): entry is SavedCardSet => entry !== null);
};

const nextMode = (mode: NodeMode): NodeMode => {
  const currentIndex = MODE_ORDER.indexOf(mode);
  const nextIndex = (currentIndex + 1) % MODE_ORDER.length;
  return MODE_ORDER[nextIndex];
};

const getNextZIndex = (nodes: BrowserNode[]): number =>
  nodes.reduce((max, node) => Math.max(max, node.zIndex), 0) + 1;

const hasIntersection = (
  a: { minX: number; minY: number; maxX: number; maxY: number },
  b: { minX: number; minY: number; maxX: number; maxY: number },
): boolean =>
  !(a.maxX < b.minX || a.minX > b.maxX || a.maxY < b.minY || a.minY > b.maxY);

const normalizeRect = (
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number } => {
  const minX = Math.min(startX, endX);
  const minY = Math.min(startY, endY);
  const maxX = Math.max(startX, endX);
  const maxY = Math.max(startY, endY);
  return {
    minX,
    minY,
    maxX,
    maxY,
    width: maxX - minX,
    height: maxY - minY,
  };
};

type WebviewWithUrl = HTMLElement & {
  getURL?: () => string;
  getWebContentsId?: () => number;
  canGoBack?: () => boolean;
  canGoForward?: () => boolean;
  goBack?: () => void;
  goForward?: () => void;
  reload?: () => void;
  reloadIgnoringCache?: () => void;
  openDevTools?: (options?: { mode?: string; activate?: boolean }) => void;
};

type BrowserNodeCardProps = {
  node: BrowserNode;
  isSelected: boolean;
  partition: string;
  onFocus: (nodeId: string, event: ReactPointerEvent<HTMLElement>) => void;
  onClose: (nodeId: string) => void;
  onReload: (nodeId: string) => void;
  onCycleMode: (nodeId: string) => void;
  onNavigate: (nodeId: string, url: string) => void;
  onObservedUrlChange: (nodeId: string, url: string) => void;
  onStartDrag: (
    event: ReactPointerEvent<HTMLElement>,
    node: BrowserNode,
  ) => void;
  onLaunchExtension: (nodeId: string, extension: BrowserExtension) => void;
  onRegisterWebContentsId: (nodeId: string, webContentsId: number | null) => void;
  onOpenContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    node: BrowserNode,
  ) => void;
};

function BrowserNodeCard({
  node,
  isSelected,
  partition,
  onFocus,
  onClose,
  onReload,
  onCycleMode,
  onNavigate,
  onObservedUrlChange,
  onStartDrag,
  onLaunchExtension,
  onRegisterWebContentsId,
  onOpenContextMenu,
}: BrowserNodeCardProps) {
  const allowPopupsAtCreation = "true" as unknown as boolean;
  const [urlInput, setUrlInput] = useState(node.url);
  const [isWebviewReady, setIsWebviewReady] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const webviewRef = useRef<WebviewWithUrl | null>(null);
  const isWebviewReadyRef = useRef(false);

  useEffect(() => {
    if (node.mode !== "live") {
      return;
    }

    const webview = webviewRef.current;

    if (!webview) {
      return;
    }

    const syncNavigationButtons = () => {
      if (!isWebviewReadyRef.current) {
        setCanGoBack(false);
        setCanGoForward(false);
        return;
      }

      let nextCanGoBack = false;
      let nextCanGoForward = false;
      try {
        nextCanGoBack =
          typeof webview.canGoBack === "function" ? webview.canGoBack() : false;
        nextCanGoForward =
          typeof webview.canGoForward === "function"
            ? webview.canGoForward()
            : false;
      } catch {
        nextCanGoBack = false;
        nextCanGoForward = false;
      }

      setCanGoBack(nextCanGoBack);
      setCanGoForward(nextCanGoForward);
    };

    const onDomReady = () => {
      isWebviewReadyRef.current = true;
      setIsWebviewReady(true);
      try {
        const nextWebContentsId =
          typeof webview.getWebContentsId === "function"
            ? webview.getWebContentsId()
            : null;
        if (typeof nextWebContentsId === "number") {
          onRegisterWebContentsId(node.id, nextWebContentsId);
        }
      } catch {
        onRegisterWebContentsId(node.id, null);
      }
      syncNavigationButtons();
    };

    const syncUrl = (event: Event) => {
      const typedEvent = event as Event & { url?: string; isMainFrame?: boolean };
      if (typedEvent.isMainFrame === false) {
        syncNavigationButtons();
        return;
      }

      const eventUrl = typedEvent.url;
      const nextUrl = (
        typeof eventUrl === "string"
          ? eventUrl
          : typeof webview.getURL === "function"
            ? webview.getURL()
            : ""
      ).trim();

      if (!nextUrl) {
        return;
      }

      setUrlInput(nextUrl);
      onObservedUrlChange(node.id, nextUrl);
      syncNavigationButtons();
    };

    const navigationEvents = ["did-navigate", "did-navigate-in-page", "did-stop-loading"];

    webview.addEventListener("dom-ready", onDomReady as EventListener);
    for (const eventName of navigationEvents) {
      webview.addEventListener(eventName, syncUrl as EventListener);
    }

    return () => {
      isWebviewReadyRef.current = false;
      setIsWebviewReady(false);
      setCanGoBack(false);
      setCanGoForward(false);
      onRegisterWebContentsId(node.id, null);
      webview.removeEventListener("dom-ready", onDomReady as EventListener);
      for (const eventName of navigationEvents) {
        webview.removeEventListener(eventName, syncUrl as EventListener);
      }
    };
  }, [node.id, node.mode, node.revision, onObservedUrlChange, onRegisterWebContentsId]);

  const title = useMemo(() => {
    try {
      return new URL(node.url).hostname;
    } catch {
      return node.url;
    }
  }, [node.url]);

  const submitNavigation = (event: FormEvent) => {
    event.preventDefault();
    onNavigate(node.id, urlInput);
  };

  const goBack = () => {
    if (!isWebviewReady) {
      return;
    }
    const webview = webviewRef.current;
    if (webview && typeof webview.canGoBack === "function" && webview.canGoBack()) {
      webview.goBack?.();
    }
  };

  const goForward = () => {
    if (!isWebviewReady) {
      return;
    }
    const webview = webviewRef.current;
    if (
      webview &&
      typeof webview.canGoForward === "function" &&
      webview.canGoForward()
    ) {
      webview.goForward?.();
    }
  };

  const refreshPage = () => {
    if (!isWebviewReady) {
      onReload(node.id);
      return;
    }

    const webview = webviewRef.current;
    if (!webview) {
      onReload(node.id);
      return;
    }

    if (typeof webview.reload === "function") {
      webview.reload();
      return;
    }

    if (typeof webview.reloadIgnoringCache === "function") {
      webview.reloadIgnoringCache();
      return;
    }

    onReload(node.id);
  };

  const openCardDevTools = () => {
    if (node.mode !== "live") {
      return;
    }

    const webview = webviewRef.current;
    if (!webview || typeof webview.openDevTools !== "function") {
      return;
    }

    webview.openDevTools({ mode: "detach", activate: true });
  };

  return (
    <article
      className={`browser-node ${isSelected ? "active" : ""}`}
      style={{
        width: `${node.width}px`,
        height: `${node.height}px`,
        transform: `translate(${node.x}px, ${node.y}px)`,
        zIndex: node.zIndex,
      }}
      onPointerDown={(event) => {
        if (event.button !== 0) {
          return;
        }

        if (event.ctrlKey && event.shiftKey) {
          return;
        }

        onFocus(node.id, event);
      }}
    >
      <div
        className="node-toolbar"
        onPointerDown={(event) => onStartDrag(event, node)}
        onContextMenu={(event) => onOpenContextMenu(event, node)}
      >
        <span className="drag-label">Drag</span>
        <span className="node-title">{title}</span>
        <div className="node-extension-strip">
          {node.extensions.length === 0 ? (
            <span className="node-extension-empty">No ext</span>
          ) : (
            node.extensions.map((extension) => (
              <button
                type="button"
                key={`${node.id}:${extension.path}`}
                className="node-extension-chip"
                title={`Apri ${extension.name} ${extension.version}`}
                onPointerDown={(event) => event.stopPropagation()}
                onClick={() => onLaunchExtension(node.id, extension)}
              >
                {extension.name}
              </button>
            ))
          )}
        </div>
        <div className="node-actions">
          <button
            type="button"
            className="ghost-btn"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onCycleMode(node.id)}
            title={`Switch mode (current: ${node.mode})`}
          >
            {node.mode}
          </button>
          <button
            type="button"
            className="ghost-btn"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onReload(node.id)}
            title="Reload view"
          >
            Reload
          </button>
          <button
            type="button"
            className="ghost-btn"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={openCardDevTools}
            disabled={node.mode !== "live"}
            title="Open card DevTools"
          >
            DevTools
          </button>
          <button
            type="button"
            className="ghost-btn danger"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => onClose(node.id)}
            title="Close node"
          >
            Close
          </button>
        </div>
      </div>

      <form className="url-form" onSubmit={submitNavigation}>
        <div className="nav-controls">
          <button
            type="button"
            className="ghost-btn nav-btn"
            onClick={goBack}
            disabled={node.mode !== "live" || !isWebviewReady || !canGoBack}
            title="Back"
          >
            ◀
          </button>
          <button
            type="button"
            className="ghost-btn nav-btn"
            onClick={goForward}
            disabled={node.mode !== "live" || !isWebviewReady || !canGoForward}
            title="Forward"
          >
            ▶
          </button>
          <button
            type="button"
            className="ghost-btn nav-btn"
            onClick={refreshPage}
            disabled={node.mode !== "live"}
            title="Refresh"
          >
            ↻
          </button>
        </div>
        <input
          value={urlInput}
          onChange={(event) => setUrlInput(event.target.value)}
          className="url-input"
          aria-label="Node URL"
        />
        <button type="submit" className="solid-btn">
          Go
        </button>
      </form>

      <div className="node-body">
        {node.mode === "live" ? (
          <webview
            key={`${node.id}-${node.revision}`}
            ref={(element) => {
              const webview = element as WebviewWithUrl | null;
              webviewRef.current = webview;

              if (webview) {
                webview.setAttribute("allowpopups", "true");
              }
            }}
            data-node-id={node.id}
            src={node.requestedUrl || node.url}
            partition={partition}
            allowpopups={allowPopupsAtCreation}
            webpreferences="nativeWindowOpen=yes"
            className="node-webview"
          />
        ) : (
          <div className={`mode-placeholder ${node.mode}`}>
            <strong>{node.mode.toUpperCase()}</strong>
            <p>{title}</p>
          </div>
        )}
      </div>
    </article>
  );
}

function App() {
  const [board, setBoard] = useState<BoardState>(cloneDefaultBoard);
  const [cardSets, setCardSets] = useState<SavedCardSet[]>([]);
  const [sharedPartition, setSharedPartition] = useState(
    DEFAULT_SHARED_PARTITION,
  );
  const [newNodeUrl, setNewNodeUrl] = useState("https://example.com");
  const [cardSetNameInput, setCardSetNameInput] = useState("");
  const [activeCardSetId, setActiveCardSetId] = useState<string | null>(null);
  const [isCardSetMenuOpen, setIsCardSetMenuOpen] = useState(false);
  const [isDevToolsMenuOpen, setIsDevToolsMenuOpen] = useState(false);
  const [isChangeProjectToolOpen, setIsChangeProjectToolOpen] = useState(false);
  const [changeProjectInput, setChangeProjectInput] = useState("");
  const [cardSetItemContextMenu, setCardSetItemContextMenu] =
    useState<CardSetItemContextMenuState | null>(null);
  const [nodeContextMenu, setNodeContextMenu] = useState<NodeContextMenuState | null>(
    null,
  );
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [selectedNodeIds, setSelectedNodeIds] = useState<string[]>([]);
  const [isHydrated, setIsHydrated] = useState(false);
  const [isCardSetsHydrated, setIsCardSetsHydrated] = useState(false);
  const [isPointerInteractionActive, setIsPointerInteractionActive] =
    useState(false);
  const [isZoomGestureActive, setIsZoomGestureActive] = useState(false);
  const [interactionKind, setInteractionKind] = useState<
    "idle" | "pan" | "marquee" | "drag" | "resize"
  >("idle");
  const [marqueeRect, setMarqueeRect] = useState<{
    minX: number;
    minY: number;
    width: number;
    height: number;
  } | null>(null);
  const [isBatchUrlEditorOpen, setIsBatchUrlEditorOpen] = useState(false);
  const [batchUrlFind, setBatchUrlFind] = useState("");
  const [batchUrlReplace, setBatchUrlReplace] = useState("");

  const boardElementRef = useRef<HTMLDivElement | null>(null);
  const cardSetMenuRef = useRef<HTMLDivElement | null>(null);
  const devToolsMenuRef = useRef<HTMLDivElement | null>(null);
  const cardSetItemContextMenuRef = useRef<HTMLDivElement | null>(null);
  const nodeContextMenuRef = useRef<HTMLDivElement | null>(null);
  const boardStateRef = useRef(board);
  const activeCardSetIdRef = useRef<string | null>(null);
  const autoSaveCurrentCardSetRef = useRef<(() => string | null) | null>(null);
  const cardSetsRef = useRef(cardSets);
  const interactionRef = useRef<InteractionState | null>(null);
  const pointerMoveFrameRef = useRef<number | null>(null);
  const pendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(
    null,
  );
  const saveTimeoutRef = useRef<number | null>(null);
  const loadedExtensionsKeyRef = useRef("");
  const authRetryStateRef = useRef<
    Map<string, { lastAttemptAt: number; attempts: number }>
  >(new Map());
  const copiedNodesRef = useRef<CopiedNodeTemplate[] | null>(null);
  const nodeIdByWebContentsIdRef = useRef<Map<number, string>>(new Map());


  useEffect(() => {
    boardStateRef.current = board;
  }, [board]);

  useEffect(() => {
    cardSetsRef.current = cardSets;
  }, [cardSets]);

  useEffect(() => {
    activeCardSetIdRef.current = activeCardSetId;
  }, [activeCardSetId]);

  const getLiveUrlsByNodeId = useCallback((): Map<string, string> => {
    const boardElement = boardElementRef.current;
    if (!boardElement) {
      return new Map();
    }

    const urlsByNodeId = new Map<string, string>();
    const webviewElements = boardElement.querySelectorAll("webview[data-node-id]");
    for (const element of webviewElements) {
      const nodeId = element.getAttribute("data-node-id");
      if (!nodeId) {
        continue;
      }

      const webview = element as WebviewWithUrl;
      const currentUrl =
        typeof webview.getURL === "function" ? webview.getURL().trim() : "";
      if (currentUrl) {
        urlsByNodeId.set(nodeId, currentUrl);
      }
    }

    return urlsByNodeId;
  }, []);

  const normalizeSelectionIds = useCallback(
    (ids: string[], nodes: BrowserNode[]): string[] => {
      const existing = new Set(nodes.map((node) => node.id));
      const deduped: string[] = [];
      for (const id of ids) {
        if (!existing.has(id) || deduped.includes(id)) {
          continue;
        }
        deduped.push(id);
      }
      return deduped;
    },
    [],
  );

  const commitSelection = useCallback(
    (nextIds: string[]) => {
      const deduped = [...new Set(nextIds)];
      setSelectedNodeIds(deduped);
      setActiveNodeId(deduped.length > 0 ? deduped[deduped.length - 1] : null);
      return deduped;
    },
    [],
  );

  // Undo history
  const undoHistoryRef = useRef<{ nodes: BrowserNode[]; environments: Environment[] }[]>([]);

  const recordHistoryPoint = useCallback(() => {
    const currentState = boardStateRef.current;
    const history = undoHistoryRef.current;
    
    const last = history[history.length - 1];
    if (last && JSON.stringify(last.nodes) === JSON.stringify(currentState.nodes) && JSON.stringify(last.environments) === JSON.stringify(currentState.environments)) {
      return;
    }

    history.push({
      nodes: JSON.parse(JSON.stringify(currentState.nodes)),
      environments: JSON.parse(JSON.stringify(currentState.environments))
    });

    if (history.length > 50) {
      history.shift();
    }
  }, []);

  const performUndo = useCallback(() => {
    const history = undoHistoryRef.current;
    if (history.length === 0) return;

    const lastSnapshot = history.pop();
    if (!lastSnapshot) return;

    setBoard((previous) => {
      const restoredBoard = {
        ...previous,
        nodes: lastSnapshot.nodes,
        environments: lastSnapshot.environments
      };
      boardStateRef.current = restoredBoard;
      return restoredBoard;
    });

    commitSelection([]);
  }, [commitSelection]);


  const registerNodeWebContentsId = useCallback(
    (nodeId: string, webContentsId: number | null) => {
      const map = nodeIdByWebContentsIdRef.current;
      for (const [existingWebContentsId, mappedNodeId] of map.entries()) {
        if (mappedNodeId === nodeId) {
          map.delete(existingWebContentsId);
        }
      }

      if (typeof webContentsId === "number" && Number.isFinite(webContentsId)) {
        map.set(webContentsId, nodeId);
      }
    },
    [],
  );

  useEffect(() => {
    if (!window.boardApi?.onOpenLinkInNewCard) {
      return;
    }

    const unsubscribe = window.boardApi.onOpenLinkInNewCard((payload) => {
      if (!payload || typeof payload.url !== "string" || !payload.url.trim()) {
        return;
      }

      const sourceNodeId =
        typeof payload.sourceWebContentsId === "number"
          ? nodeIdByWebContentsIdRef.current.get(payload.sourceWebContentsId)
          : undefined;

      let createdNodeId: string | null = null;
      const targetUrl = normalizeUrl(payload.url);
      setBoard((previous) => {
        const sourceNode = sourceNodeId
          ? previous.nodes.find((node) => node.id === sourceNodeId)
          : undefined;
        const scale = previous.viewport.scale;
        const fallbackX = (180 - previous.viewport.x) / scale;
        const fallbackY = (180 - previous.viewport.y) / scale;

        const createdNode: BrowserNode = {
          id: crypto.randomUUID(),
          url: targetUrl,
          requestedUrl: targetUrl,
          resumeUrl: targetUrl,
          x: (sourceNode?.x ?? fallbackX) + 44,
          y: (sourceNode?.y ?? fallbackY) + 44,
          width: sourceNode?.width ?? 560,
          height: sourceNode?.height ?? 360,
          zIndex: getNextZIndex(previous.nodes),
          mode: "live",
          revision: 0,
          extensions: [],
          environmentId: sourceNode?.environmentId ?? null,
        };
        createdNodeId = createdNode.id;

        return {
          ...previous,
          nodes: [...previous.nodes, createdNode],
        };
      });

      if (createdNodeId) {
        commitSelection([createdNodeId]);
      }
    });

    return () => {
      unsubscribe();
    };
  }, [commitSelection]);

  const updateSelectionWithMode = useCallback(
    (baseIds: string[], hitIds: string[], mode: SelectionMode): string[] => {
      const base = new Set(baseIds);
      const hits = new Set(hitIds);

      if (mode === "replace") {
        return [...hits];
      }

      if (mode === "add") {
        const merged = [...base];
        for (const id of hits) {
          if (!base.has(id)) {
            merged.push(id);
          }
        }
        return merged;
      }

      return [...base].filter((id) => !hits.has(id));
    },
    [],
  );

  useEffect(() => {
    setSelectedNodeIds((previous) =>
      normalizeSelectionIds(previous, board.nodes),
    );
  }, [board.nodes, normalizeSelectionIds]);

  useEffect(() => {
    const existingNodeIds = new Set(board.nodes.map((node) => node.id));
    const map = nodeIdByWebContentsIdRef.current;
    for (const [webContentsId, nodeId] of map.entries()) {
      if (!existingNodeIds.has(nodeId)) {
        map.delete(webContentsId);
      }
    }
  }, [board.nodes]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        (event.key === "Delete" || event.key === "Backspace") &&
        !isEditableTarget(event.target)
      ) {
        const idsToDelete =
          selectedNodeIds.length > 0
            ? selectedNodeIds
            : activeNodeId
              ? [activeNodeId]
              : [];

        if (idsToDelete.length === 0) {
          return;
        }

        event.preventDefault();
        recordHistoryPoint();
        const toDelete = new Set(idsToDelete);
        authRetryStateRef.current.forEach((_value, key) => {
          if (toDelete.has(key)) {
            authRetryStateRef.current.delete(key);
          }
        });
        setBoard((previous) => ({
          ...previous,
          nodes: previous.nodes.filter((node) => !toDelete.has(node.id)),
        }));
        commitSelection([]);
        return;
      }

      const isCopyPasteCombo = event.ctrlKey || event.metaKey;
      if (!isCopyPasteCombo || isEditableTarget(event.target)) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "s") {
        if (selectedNodeIds.length === 0 && activeCardSetIdRef.current) {
          event.preventDefault();
          const overwrittenName = autoSaveCurrentCardSetRef.current?.();
          if (overwrittenName) {
            window.alert(
              `Il Card-Set "${overwrittenName}" e' stato sovrascritto.`,
            );
          }
        }
        return;
      }

      if (key === "c") {
        const idsToCopy =
          selectedNodeIds.length > 0
            ? selectedNodeIds
            : activeNodeId
              ? [activeNodeId]
              : [];

        if (idsToCopy.length === 0) {
          return;
        }

        const nodesToCopy = boardStateRef.current.nodes.filter((candidate) =>
          idsToCopy.includes(candidate.id),
        );
        if (nodesToCopy.length === 0) {
          return;
        }

        const minX = Math.min(...nodesToCopy.map((node) => node.x));
        const minY = Math.min(...nodesToCopy.map((node) => node.y));
        const liveUrlsByNodeId = getLiveUrlsByNodeId();

        copiedNodesRef.current = nodesToCopy
          .sort((a, b) => a.zIndex - b.zIndex)
          .map((node) => ({
            url: liveUrlsByNodeId.get(node.id) ?? node.url,
            requestedUrl: liveUrlsByNodeId.get(node.id) ?? node.requestedUrl,
            resumeUrl: liveUrlsByNodeId.get(node.id) ?? node.resumeUrl,
            width: node.width,
            height: node.height,
            mode: node.mode,
            extensions: node.extensions.map((extension) => ({ ...extension })),
            environmentId: node.environmentId,
            offsetX: node.x - minX,
            offsetY: node.y - minY,
          }));

        event.preventDefault();
        return;
      }

      if (key === "v") {
        const copied = copiedNodesRef.current;
        if (!copied || copied.length === 0) {
          return;
        }

        event.preventDefault();
        recordHistoryPoint();
        
        const newNodeIds: string[] = [];
        setBoard((previous) => {
          const sourceNode =
            selectedNodeIds.length > 0
              ? previous.nodes.find(
                  (node) => node.id === selectedNodeIds[selectedNodeIds.length - 1],
                )
              : activeNodeId
            ? previous.nodes.find((node) => node.id === activeNodeId)
            : undefined;

          const scale = previous.viewport.scale;
          const fallbackX = (180 - previous.viewport.x) / scale;
          const fallbackY = (180 - previous.viewport.y) / scale;

          const anchorX = sourceNode?.x ?? fallbackX;
          const anchorY = sourceNode?.y ?? fallbackY;
          const baseZIndex = getNextZIndex(previous.nodes);

          const nextNodes = copied.map((template, index) => {
            const id = crypto.randomUUID();
            newNodeIds.push(id);
            return {
              id,
              url: template.url,
              requestedUrl: template.requestedUrl,
              resumeUrl: template.resumeUrl,
              x: anchorX + template.offsetX + 44,
              y: anchorY + template.offsetY + 44,
              width: template.width,
              height: template.height,
              zIndex: baseZIndex + index,
              mode: template.mode,
              revision: 0,
              extensions: template.extensions.map((extension) => ({ ...extension })),
              environmentId: template.environmentId,
            } satisfies BrowserNode;
          });

          return {
            ...previous,
            nodes: [...previous.nodes, ...nextNodes],
          };
        });

        if (newNodeIds.length > 0) {
          commitSelection(newNodeIds);
        }
      }
      
      if (key === "z") {
        event.preventDefault();
        performUndo();
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeNodeId, commitSelection, getLiveUrlsByNodeId, selectedNodeIds, recordHistoryPoint, performUndo]);

  const snapshotBoardWithCurrentWebviewUrls = useCallback(
    (state: BoardState, captureAsResume: boolean) => {
      const boardElement = boardElementRef.current;
      if (!boardElement) {
        return state;
      }

      const webviewElements = boardElement.querySelectorAll("webview[data-node-id]");
      if (webviewElements.length === 0) {
        return state;
      }

      const urlsByNodeId = new Map<string, string>();
      for (const element of webviewElements) {
        const nodeId = element.getAttribute("data-node-id");
        if (!nodeId) {
          continue;
        }

        const webview = element as WebviewWithUrl;
        const currentUrl =
          typeof webview.getURL === "function" ? webview.getURL().trim() : "";
        if (currentUrl) {
          urlsByNodeId.set(nodeId, currentUrl);
        }
      }

      if (urlsByNodeId.size === 0) {
        return state;
      }

      let changed = false;
      const nodes = state.nodes.map((node) => {
        const currentUrl = urlsByNodeId.get(node.id);
        if (!currentUrl) {
          return node;
        }

        const shouldUpdateCurrent = currentUrl !== node.url;
        const shouldUpdateRequested = captureAsResume && currentUrl !== node.requestedUrl;
        const shouldUpdateResume = captureAsResume && currentUrl !== node.resumeUrl;

        if (!shouldUpdateCurrent && !shouldUpdateRequested && !shouldUpdateResume) {
          return node;
        }

        changed = true;
        return {
          ...node,
          url: shouldUpdateCurrent ? currentUrl : node.url,
          requestedUrl: shouldUpdateRequested ? currentUrl : node.requestedUrl,
          resumeUrl: shouldUpdateResume ? currentUrl : node.resumeUrl,
        };
      });

      return changed ? { ...state, nodes } : state;
    },
    [],
  );

  const persistBoard = useCallback(async (state: BoardState) => {
    if (window.boardApi) {
      await window.boardApi.saveBoard(state);
      return;
    }

    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(state));
  }, []);

  const persistCardSets = useCallback(async (sets: SavedCardSet[]) => {
    if (window.boardApi?.saveCardSets) {
      await window.boardApi.saveCardSets(sets);
      return;
    }

    localStorage.setItem(CARD_SETS_STORAGE_KEY, JSON.stringify(sets));
  }, []);

  useEffect(() => {
    let cancelled = false;

    const hydrateBoard = async () => {
      try {
        if (window.boardApi) {
          const [storedBoard, partition, storedCardSets] = await Promise.all([
            window.boardApi.loadBoard(),
            window.boardApi.getSharedPartition(),
            window.boardApi.loadCardSets?.() ?? Promise.resolve([]),
          ]);

          if (cancelled) {
            return;
          }

          setBoard(normalizeBoardState(storedBoard));
          setSharedPartition(
            typeof partition === "string" && partition
              ? partition
              : DEFAULT_SHARED_PARTITION,
          );
          setCardSets(normalizeCardSetList(storedCardSets));
          setIsHydrated(true);
          setIsCardSetsHydrated(true);
          return;
        }

        const rawBoard = localStorage.getItem(LOCAL_STORAGE_KEY);
        const rawCardSets = localStorage.getItem(CARD_SETS_STORAGE_KEY);
        if (cancelled) {
          return;
        }

        setBoard(normalizeBoardState(rawBoard ? JSON.parse(rawBoard) : null));
        setCardSets(
          normalizeCardSetList(rawCardSets ? JSON.parse(rawCardSets) : null),
        );
      } catch (error) {
        console.error("Unable to hydrate board state", error);
        if (!cancelled) {
          setBoard(cloneDefaultBoard());
          setCardSets([]);
        }
      } finally {
        if (!cancelled) {
          setIsHydrated(true);
          setIsCardSetsHydrated(true);
        }
      }
    };

    void hydrateBoard();

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!isHydrated) {
      return;
    }

    if (saveTimeoutRef.current !== null) {
      window.clearTimeout(saveTimeoutRef.current);
    }

    saveTimeoutRef.current = window.setTimeout(() => {
      void persistBoard(board);
    }, 260);

    return () => {
      if (saveTimeoutRef.current !== null) {
        window.clearTimeout(saveTimeoutRef.current);
      }
    };
  }, [board, isHydrated, persistBoard]);

  useEffect(() => {
    if (!isCardSetsHydrated) {
      return;
    }

    const timer = window.setTimeout(() => {
      void persistCardSets(cardSets);
    }, 180);

    return () => {
      window.clearTimeout(timer);
    };
  }, [cardSets, isCardSetsHydrated, persistCardSets]);

  const extensionPaths = useMemo(
    () =>
      Array.from(
        new Set(
          board.nodes
            .flatMap((node) => node.extensions.map((extension) => extension.path))
            .map((entry) => entry.trim())
            .filter((entry) => entry.length > 0),
        ),
      ).sort(),
    [board.nodes],
  );

  const extensionPathsKey = useMemo(
    () => extensionPaths.join("||"),
    [extensionPaths],
  );

  useEffect(() => {
    if (!isHydrated || !window.boardApi?.loadNodeExtensionsForPartition) {
      return;
    }

    if (extensionPaths.length === 0) {
      loadedExtensionsKeyRef.current = "";
      return;
    }

    if (loadedExtensionsKeyRef.current === extensionPathsKey) {
      return;
    }
    loadedExtensionsKeyRef.current = extensionPathsKey;

    void window.boardApi.loadNodeExtensionsForPartition({
      partition: sharedPartition,
      paths: extensionPaths,
    });
  }, [extensionPaths, extensionPathsKey, isHydrated, sharedPartition]);

  useEffect(() => {
    if (!window.boardApi?.onSharedSessionCookieChanged) {
      return;
    }

    const unsubscribe = window.boardApi.onSharedSessionCookieChanged(
      ({ domain, removed }) => {
        if (removed) {
          return;
        }

        const normalizedDomain = domain.trim().toLowerCase();
        if (!normalizedDomain) {
          return;
        }

        if (!AUTH_AUTO_WAKE_ENABLED) {
          return;
        }

        const now = Date.now();
        setBoard((previous) => {
          const domainNodes = previous.nodes.filter((node) =>
            domainMatchesHostname(
              getHostname(getRecoveryUrl(node)),
              normalizedDomain,
            ),
          );

          // Retry auth-locked cards only when at least one peer card on the same
          // domain has already left the auth page.
          const hasAuthenticatedPeer = domainNodes.some(
            (node) => !isLikelyAuthUrl(node.url),
          );

          if (!hasAuthenticatedPeer) {
            return previous;
          }

          let retried = false;
          const nodes = previous.nodes.map((node) => {
            const targetUrl = getRecoveryUrl(node);
            const targetHost = getHostname(targetUrl);

            if (!domainMatchesHostname(targetHost, normalizedDomain)) {
              return node;
            }

            if (!isLikelyAuthUrl(node.url)) {
              return node;
            }

            if (node.url === targetUrl) {
              return node;
            }

            const currentRetryState =
              authRetryStateRef.current.get(node.id) ?? {
                lastAttemptAt: 0,
                attempts: 0,
              };

            if (currentRetryState.attempts >= 3) {
              return node;
            }

            if (now - currentRetryState.lastAttemptAt < 5000) {
              return node;
            }

            authRetryStateRef.current.set(node.id, {
              lastAttemptAt: now,
              attempts: currentRetryState.attempts + 1,
            });
            retried = true;
            return {
              ...node,
              url: targetUrl,
              mode: "live" as const,
              revision: node.revision + 1,
            };
          });

          return retried ? { ...previous, nodes } : previous;
        });
      },
    );

    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    const flushBoardOnClose = () => {
      const snapshot = snapshotBoardWithCurrentWebviewUrls(
        boardStateRef.current,
        true,
      );
      boardStateRef.current = snapshot;

      try {
        if (window.boardApi) {
          window.boardApi.saveBoardSync(snapshot);
          return;
        }

        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(snapshot));
      } catch (error) {
        console.error("Unable to flush board state on close", error);
      }
    };

    window.addEventListener("beforeunload", flushBoardOnClose);
    return () => {
      window.removeEventListener("beforeunload", flushBoardOnClose);
    };
  }, [snapshotBoardWithCurrentWebviewUrls]);

  useEffect(() => {
    const updateZoomGestureState = (event: KeyboardEvent) => {
      setIsZoomGestureActive(event.ctrlKey && event.shiftKey);
    };

    const resetZoomGestureState = () => {
      setIsZoomGestureActive(false);
    };

    window.addEventListener("keydown", updateZoomGestureState, true);
    window.addEventListener("keyup", updateZoomGestureState, true);
    window.addEventListener("blur", resetZoomGestureState);

    return () => {
      window.removeEventListener("keydown", updateZoomGestureState, true);
      window.removeEventListener("keyup", updateZoomGestureState, true);
      window.removeEventListener("blur", resetZoomGestureState);
    };
  }, []);

  useEffect(() => {
    if (!window.boardApi?.onInputModifiersChanged) {
      return;
    }

    const unsubscribe = window.boardApi.onInputModifiersChanged((payload) => {
      setIsZoomGestureActive(Boolean(payload.ctrlOrMeta && payload.shift));
    });

    return () => {
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!isCardSetMenuOpen) {
      setCardSetItemContextMenu(null);
      return;
    }

    const onWindowPointerDown = (event: PointerEvent) => {
      const menuElement = cardSetMenuRef.current;
      const path = event.composedPath();
      if (!menuElement || path.includes(menuElement)) {
        return;
      }
      setIsCardSetMenuOpen(false);
    };

    window.addEventListener("pointerdown", onWindowPointerDown);
    return () => {
      window.removeEventListener("pointerdown", onWindowPointerDown);
    };
  }, [isCardSetMenuOpen]);

  useEffect(() => {
    if (!isDevToolsMenuOpen) {
      setIsChangeProjectToolOpen(false);
      setChangeProjectInput("");
      return;
    }

    const closeMenu = () => {
      setIsDevToolsMenuOpen(false);
    };

    const onWindowPointerDown = (event: PointerEvent) => {
      const menuElement = devToolsMenuRef.current;
      const path = event.composedPath();
      if (!menuElement || path.includes(menuElement)) {
        return;
      }
      closeMenu();
    };

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeMenu();
      }
    };

    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [isDevToolsMenuOpen]);

  useEffect(() => {
    if (!cardSetItemContextMenu) {
      return;
    }

    const closeMenu = () => {
      setCardSetItemContextMenu(null);
    };

    const onWindowPointerDown = (event: PointerEvent) => {
      const menuElement = cardSetItemContextMenuRef.current;
      const path = event.composedPath();
      if (!menuElement || path.includes(menuElement)) {
        return;
      }
      closeMenu();
    };

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeMenu();
      }
    };

    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [cardSetItemContextMenu]);

  useEffect(() => {
    if (!nodeContextMenu) {
      return;
    }

    const closeMenu = () => {
      setNodeContextMenu(null);
    };

    const onWindowPointerDown = (event: PointerEvent) => {
      const menuElement = nodeContextMenuRef.current;
      const path = event.composedPath();
      if (!menuElement || path.includes(menuElement)) {
        return;
      }
      closeMenu();
    };

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        closeMenu();
      }
    };

    window.addEventListener("pointerdown", onWindowPointerDown, true);
    window.addEventListener("keydown", onWindowKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onWindowPointerDown, true);
      window.removeEventListener("keydown", onWindowKeyDown, true);
    };
  }, [nodeContextMenu]);

  const getWorldPointFromClient = useCallback((clientX: number, clientY: number) => {
    const boardRect = boardElementRef.current?.getBoundingClientRect();
    if (!boardRect) {
      return null;
    }

    const scale = boardStateRef.current.viewport.scale;
    return {
      x: (clientX - boardRect.left - boardStateRef.current.viewport.x) / scale,
      y: (clientY - boardRect.top - boardStateRef.current.viewport.y) / scale,
    };
  }, []);

  const getSelectionBoundsForIds = useCallback(
    (nodes: BrowserNode[], ids: string[]) => {
      const selected = nodes.filter((node) => ids.includes(node.id));
      if (selected.length === 0) {
        return null;
      }

      const minX = Math.min(...selected.map((node) => node.x));
      const minY = Math.min(...selected.map((node) => node.y));
      const maxX = Math.max(...selected.map((node) => node.x + node.width));
      const maxY = Math.max(...selected.map((node) => node.y + node.height));
      return {
        minX,
        minY,
        maxX,
        maxY,
        width: maxX - minX,
        height: maxY - minY,
      };
    },
    [],
  );

  const selectionBounds = useMemo(
    () => getSelectionBoundsForIds(board.nodes, selectedNodeIds),
    [board.nodes, getSelectionBoundsForIds, selectedNodeIds],
  );

  useEffect(() => {
    const handlePointerMove = (clientX: number, clientY: number) => {
      const interaction = interactionRef.current;
      if (!interaction) {
        return;
      }

      if (interaction.type === "pan") {
        const dx = clientX - interaction.startX;
        const dy = clientY - interaction.startY;
        setBoard((previous) => ({
          ...previous,
          viewport: {
            ...previous.viewport,
            x: interaction.originX + dx,
            y: interaction.originY + dy,
          },
        }));
        return;
      }

      if (interaction.type === "drag-nodes") {
        const scale = boardStateRef.current.viewport.scale;
        const dx = clientX - interaction.startX;
        const dy = clientY - interaction.startY;
        setBoard((previous) => ({
          ...previous,
          nodes: previous.nodes.map((node) =>
            interaction.nodeIds.includes(node.id)
              ? {
                  ...node,
                  x: (interaction.originsByNodeId[node.id]?.x ?? node.x) + dx / scale,
                  y: (interaction.originsByNodeId[node.id]?.y ?? node.y) + dy / scale,
                }
              : node,
          ),
        }));
        return;
      }

      if (interaction.type === "marquee-select") {
        const point = getWorldPointFromClient(clientX, clientY);
        if (!point) {
          return;
        }

        interaction.currentWorldX = point.x;
        interaction.currentWorldY = point.y;
        setInteractionKind("marquee");
        const previewRect = normalizeRect(
          interaction.startWorldX,
          interaction.startWorldY,
          interaction.currentWorldX,
          interaction.currentWorldY,
        );
        setMarqueeRect({
          minX: previewRect.minX,
          minY: previewRect.minY,
          width: previewRect.width,
          height: previewRect.height,
        });
        return;
      }

      if (interaction.type === "drag-environment") {
        const scale = boardStateRef.current.viewport.scale;
        const dx = (clientX - interaction.startX) / scale;
        const dy = (clientY - interaction.startY) / scale;
        setBoard((previous) => ({
          ...previous,
          environments: previous.environments.map((env) =>
            env.id === interaction.environmentId
              ? { ...env, x: interaction.originX + dx, y: interaction.originY + dy }
              : env,
          ),
          nodes: previous.nodes.map((node) => {
            const origin = interaction.nodeOrigins[node.id];
            if (!origin) {
              return node;
            }
            return { ...node, x: origin.x + dx, y: origin.y + dy };
          }),
        }));
        return;
      }

      if (interaction.type === "resize-environment") {
        const scale = boardStateRef.current.viewport.scale;
        const dx = (clientX - interaction.startX) / scale;
        const dy = (clientY - interaction.startY) / scale;
        const ie = interaction.initialEnv;

        let nextX = ie.x;
        let nextY = ie.y;
        let nextW = ie.width;
        let nextH = ie.height;

        if (interaction.handle.includes("e")) {
          nextW = Math.max(200, ie.width + dx);
        } else {
          nextW = Math.max(200, ie.width - dx);
          nextX = ie.x + ie.width - nextW;
        }

        if (interaction.handle.includes("s")) {
          nextH = Math.max(150, ie.height + dy);
        } else {
          nextH = Math.max(150, ie.height - dy);
          nextY = ie.y + ie.height - nextH;
        }

        setBoard((previous) => ({
          ...previous,
          environments: previous.environments.map((env) =>
            env.id === interaction.environmentId
              ? { ...env, x: nextX, y: nextY, width: nextW, height: nextH }
              : env,
          ),
        }));
        return;
      }

      const scale = boardStateRef.current.viewport.scale;
      const dx = clientX - interaction.startX;
      const dy = clientY - interaction.startY;
      const worldDx = dx / scale;
      const worldDy = dy / scale;
      let nextMinX = interaction.initialBounds.minX;
      let nextMaxX = interaction.initialBounds.maxX;
      let nextMinY = interaction.initialBounds.minY;
      let nextMaxY = interaction.initialBounds.maxY;

      if (interaction.handle.includes("w")) {
        nextMinX = interaction.initialBounds.minX + worldDx;
      } else {
        nextMaxX = interaction.initialBounds.maxX + worldDx;
      }

      if (interaction.handle.includes("n")) {
        nextMinY = interaction.initialBounds.minY + worldDy;
      } else {
        nextMaxY = interaction.initialBounds.maxY + worldDy;
      }

      const minGroupWidth = 120;
      const minGroupHeight = 90;
      if (nextMaxX - nextMinX < minGroupWidth) {
        if (interaction.handle.includes("w")) {
          nextMinX = nextMaxX - minGroupWidth;
        } else {
          nextMaxX = nextMinX + minGroupWidth;
        }
      }
      if (nextMaxY - nextMinY < minGroupHeight) {
        if (interaction.handle.includes("n")) {
          nextMinY = nextMaxY - minGroupHeight;
        } else {
          nextMaxY = nextMinY + minGroupHeight;
        }
      }

      const nextWidth = Math.max(1, nextMaxX - nextMinX);
      const nextHeight = Math.max(1, nextMaxY - nextMinY);
      const scaleX = nextWidth / Math.max(1, interaction.initialBounds.width);
      const scaleY = nextHeight / Math.max(1, interaction.initialBounds.height);

      setBoard((previous) => ({
        ...previous,
        nodes: previous.nodes.map((node) => {
          if (!interaction.nodeIds.includes(node.id)) {
            return node;
          }

          const snapshot = interaction.initialNodesById[node.id];
          if (!snapshot) {
            return node;
          }

          const relX = snapshot.x - interaction.initialBounds.minX;
          const relY = snapshot.y - interaction.initialBounds.minY;
          return {
            ...node,
            x: nextMinX + relX * scaleX,
            y: nextMinY + relY * scaleY,
            width: clamp(snapshot.width * scaleX, 280, 1800),
            height: clamp(snapshot.height * scaleY, 180, 1300),
          };
        }),
      }));
    };

    const onPointerMove = (event: PointerEvent) => {
      pendingPointerRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
      };

      if (pointerMoveFrameRef.current !== null) {
        return;
      }

      pointerMoveFrameRef.current = window.requestAnimationFrame(() => {
        pointerMoveFrameRef.current = null;
        const pending = pendingPointerRef.current;
        if (!pending) {
          return;
        }
        pendingPointerRef.current = null;
        handlePointerMove(pending.clientX, pending.clientY);
      });
    };

    const onPointerUp = () => {
      if (pointerMoveFrameRef.current !== null) {
        window.cancelAnimationFrame(pointerMoveFrameRef.current);
        pointerMoveFrameRef.current = null;
      }

      const pending = pendingPointerRef.current;
      if (pending) {
        pendingPointerRef.current = null;
        handlePointerMove(pending.clientX, pending.clientY);
      }

      const interaction = interactionRef.current;
      if (interaction?.type === "marquee-select") {
        const rect = normalizeRect(
          interaction.startWorldX,
          interaction.startWorldY,
          interaction.currentWorldX,
          interaction.currentWorldY,
        );

        const hitIds = boardStateRef.current.nodes
          .filter((node) =>
            hasIntersection(
              rect,
              {
                minX: node.x,
                minY: node.y,
                maxX: node.x + node.width,
                maxY: node.y + node.height,
              },
            ),
          )
          .map((node) => node.id);

        const merged = updateSelectionWithMode(
          interaction.baseSelectionIds,
          hitIds,
          interaction.mode,
        );
        commitSelection(merged);
      }

      interactionRef.current = null;
      setIsPointerInteractionActive(false);
      setInteractionKind("idle");
      setMarqueeRect(null);
    };

    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);

    return () => {
      if (pointerMoveFrameRef.current !== null) {
        window.cancelAnimationFrame(pointerMoveFrameRef.current);
        pointerMoveFrameRef.current = null;
      }
      pendingPointerRef.current = null;
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, [commitSelection, getWorldPointFromClient, updateSelectionWithMode]);

  const focusNode = (nodeId: string, event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) {
      return;
    }

    commitSelection([nodeId]);
    setBoard((previous) => {
      const nextZIndex = getNextZIndex(previous.nodes);
      return {
        ...previous,
        nodes: previous.nodes.map((node) =>
          node.id === nodeId ? { ...node, zIndex: nextZIndex } : node,
        ),
      };
    });
  };

  const startDragNode = (
    event: ReactPointerEvent<HTMLElement>,
    node: BrowserNode,
  ) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.ctrlKey && event.shiftKey) {
      return;
    }

    recordHistoryPoint();

    const dragNodeIds = selectedNodeIds.includes(node.id)
      ? selectedNodeIds
      : [node.id];
    commitSelection(dragNodeIds);

    const originsByNodeId: Record<string, { x: number; y: number }> = {};
    for (const candidate of boardStateRef.current.nodes) {
      if (dragNodeIds.includes(candidate.id)) {
        originsByNodeId[candidate.id] = { x: candidate.x, y: candidate.y };
      }
    }

    setInteractionKind("drag");
    setIsPointerInteractionActive(true);
    interactionRef.current = {
      type: "drag-nodes",
      nodeIds: dragNodeIds,
      startX: event.clientX,
      startY: event.clientY,
      originsByNodeId,
    };

    setBoard((previous) => {
      const orderedSelected = previous.nodes
        .filter((candidate) => dragNodeIds.includes(candidate.id))
        .sort((a, b) => a.zIndex - b.zIndex);
      if (orderedSelected.length === 0) {
        return previous;
      }

      const baseZIndex = getNextZIndex(previous.nodes);
      const zIndexById = new Map<string, number>();
      for (const [index, selectedNode] of orderedSelected.entries()) {
        zIndexById.set(selectedNode.id, baseZIndex + index);
      }

      return {
        ...previous,
        nodes: previous.nodes.map((candidate) => {
          const nextZIndex = zIndexById.get(candidate.id);
          return typeof nextZIndex === "number"
            ? { ...candidate, zIndex: nextZIndex }
            : candidate;
        }),
      };
    });
  };

  const startResizeSelectionFromHandle = (
    event: ReactPointerEvent<HTMLDivElement>,
    handle: "nw" | "ne" | "sw" | "se",
  ) => {
    if (event.button !== 0 || selectedNodeIds.length === 0 || !selectionBounds) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    recordHistoryPoint();

    const initialNodesById: Record<
      string,
      { x: number; y: number; width: number; height: number }
    > = {};
    for (const candidate of boardStateRef.current.nodes) {
      if (selectedNodeIds.includes(candidate.id)) {
        initialNodesById[candidate.id] = {
          x: candidate.x,
          y: candidate.y,
          width: candidate.width,
          height: candidate.height,
        };
      }
    }

    setInteractionKind("resize");
    setIsPointerInteractionActive(true);
    interactionRef.current = {
      type: "resize-selection",
      nodeIds: selectedNodeIds,
      startX: event.clientX,
      startY: event.clientY,
      handle,
      initialBounds: selectionBounds,
      initialNodesById,
    };
  };

  const closeNode = (nodeId: string) => {
    recordHistoryPoint();
    authRetryStateRef.current.delete(nodeId);
    setBoard((previous) => ({
      ...previous,
      nodes: previous.nodes.filter((node) => node.id !== nodeId),
    }));
    if (activeNodeId === nodeId) {
      setActiveNodeId(null);
    }
    setSelectedNodeIds((previous) => previous.filter((id) => id !== nodeId));
  };

  const openNodeContextMenu = (
    event: ReactMouseEvent<HTMLElement>,
    node: BrowserNode,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    commitSelection([node.id]);
    setNodeContextMenu({
      nodeId: node.id,
      x: event.clientX,
      y: event.clientY,
    });
  };

  const installExtensionOnNode = useCallback(
    async (nodeId: string) => {
      setNodeContextMenu(null);

      const targetNode = boardStateRef.current.nodes.find((node) => node.id === nodeId);
      if (!targetNode || !window.boardApi?.installUnpackedExtensionForNode) {
        return;
      }

      const nodePartition = getPartitionForEnvironment(targetNode.environmentId, sharedPartition);
      try {
        const result = await window.boardApi.installUnpackedExtensionForNode({
          nodeId,
          partition: nodePartition,
          existingPaths: targetNode.extensions.map((extension) => extension.path),
        });

        if (result.cancelled) {
          return;
        }

        if (result.error) {
          console.error("Unpacked extension install failed", result.error);
          return;
        }

        if (!result.extension) {
          return;
        }

        const installed = result.extension;
        setBoard((previous) => ({
          ...previous,
          nodes: previous.nodes.map((node) => {
            if (node.id !== nodeId) {
              return node;
            }

            const alreadyPresent = node.extensions.some(
              (extension) => extension.path === installed.path,
            );
            if (alreadyPresent) {
              return node;
            }

            return {
              ...node,
              extensions: [...node.extensions, installed],
            };
          }),
        }));
      } catch (error) {
        console.error("Unable to install unpacked extension", error);
      }
    },
    [sharedPartition],
  );

  const launchExtensionOnNode = useCallback(
    async (nodeId: string, extension: BrowserExtension) => {
      if (!window.boardApi?.launchNodeExtension) {
        window.alert(
          "Launcher estensione non disponibile in questa sessione. Riavvia Multi Browser (npm run dev).",
        );
        return;
      }

      const targetNode = boardStateRef.current.nodes.find((node) => node.id === nodeId);
      const nodePartition = getPartitionForEnvironment(targetNode?.environmentId ?? null, sharedPartition);
      try {
        const result = await window.boardApi.launchNodeExtension({
          nodeId,
          partition: nodePartition,
          extensionPath: extension.path,
          extensionId: extension.id,
        });

        if (!result.ok) {
          window.alert(result.error ?? "Impossibile aprire l'estensione.");
        }
      } catch (error) {
        console.error("Unable to launch extension", error);
        window.alert("Impossibile aprire l'estensione.");
      }
    },
    [sharedPartition],
  );

  const reloadNode = (nodeId: string) => {
    setBoard((previous) => ({
      ...previous,
      nodes: previous.nodes.map((node) =>
        node.id === nodeId ? { ...node, revision: node.revision + 1 } : node,
      ),
    }));
  };

  const cycleNodeMode = (nodeId: string) => {
    setBoard((previous) => ({
      ...previous,
      nodes: previous.nodes.map((node) =>
        node.id === nodeId ? { ...node, mode: nextMode(node.mode) } : node,
      ),
    }));
  };

  const navigateNode = (nodeId: string, url: string) => {
    const nextUrl = normalizeUrl(url);
    authRetryStateRef.current.delete(nodeId);
    setBoard((previous) => ({
      ...previous,
      nodes: previous.nodes.map((node) =>
        node.id === nodeId
          ? {
              ...node,
              url: nextUrl,
              requestedUrl: nextUrl,
              resumeUrl: nextUrl,
              mode: "live",
              revision: node.revision + 1,
            }
          : node,
      ),
    }));
  };

  const observeNodeUrlChange = useCallback((nodeId: string, url: string) => {
    const nextUrl = url.trim();
    if (!nextUrl) {
      return;
    }

    const isAuthPage = isLikelyAuthUrl(nextUrl);
    const shouldAutoWakePeers = AUTH_AUTO_WAKE_ENABLED && !isAuthPage;
    const sourceHost = shouldAutoWakePeers ? getHostname(nextUrl) : "";
    const sourceRoot = shouldAutoWakePeers ? getRootDomain(sourceHost) : "";
    const now = shouldAutoWakePeers ? Date.now() : 0;

    setBoard((previous) => {
      let changed = false;
      const nodes = previous.nodes.map((node) => {
        // 1) Always sync the observed node itself.
        if (node.id === nodeId) {
          const shouldUpdateCurrentUrl = node.url !== nextUrl;
          const shouldUpdateResumeUrl = !isAuthPage && node.resumeUrl !== nextUrl;

          if (!shouldUpdateCurrentUrl && !shouldUpdateResumeUrl) {
            return node;
          }

          changed = true;
          if (!isAuthPage) {
            authRetryStateRef.current.delete(nodeId);
          }

          return {
            ...node,
            url: nextUrl,
            resumeUrl: shouldUpdateResumeUrl ? nextUrl : node.resumeUrl,
          };
        }

        // 2) If this node has just exited auth, proactively wake peers on same root domain.
        if (!shouldAutoWakePeers) {
          return node;
        }

        const peerTargetUrl = getRecoveryUrl(node);
        const peerHost = getHostname(peerTargetUrl);
        const peerRoot = getRootDomain(peerHost);
        const sameRootDomain =
          sourceRoot.length > 0 &&
          peerRoot.length > 0 &&
          sourceRoot === peerRoot;

        if (!sameRootDomain) {
          return node;
        }

        if (!isLikelyAuthUrl(node.url)) {
          return node;
        }

        if (node.url === peerTargetUrl) {
          return node;
        }

        const retryState = authRetryStateRef.current.get(node.id) ?? {
          lastAttemptAt: 0,
          attempts: 0,
        };
        if (retryState.attempts >= 3) {
          return node;
        }
        if (now - retryState.lastAttemptAt < 2500) {
          return node;
        }

        authRetryStateRef.current.set(node.id, {
          lastAttemptAt: now,
          attempts: retryState.attempts + 1,
        });
        changed = true;
        return {
          ...node,
          url: peerTargetUrl,
          mode: "live" as const,
          revision: node.revision + 1,
        };
      });

      return changed ? { ...previous, nodes } : previous;
    });
  }, []);

  const saveCurrentCardSet = () => {
    const name = cardSetNameInput.trim();
    if (!name) {
      return;
    }

    const snapshot = snapshotBoardWithCurrentWebviewUrls(
      boardStateRef.current,
      true,
    );
    const now = new Date().toISOString();
    const existing = cardSets.find(
      (entry) => entry.name.toLowerCase() === name.toLowerCase(),
    );

    if (existing) {
      setCardSets((previous) =>
        previous.map((entry) =>
          entry.id === existing.id
            ? {
                ...entry,
                name,
                updatedAt: now,
                board: snapshot,
              }
            : entry,
        ),
      );
      setActiveCardSetId(existing.id);
    } else {
      const createdId = crypto.randomUUID();
      setCardSets((previous) => [
        {
          id: createdId,
          name,
          createdAt: now,
          updatedAt: now,
          board: snapshot,
        },
        ...previous,
      ]);
      setActiveCardSetId(createdId);
    }

    setCardSetNameInput("");
    setIsCardSetMenuOpen(false);
  };

  const autoSaveCurrentCardSet = useCallback((): string | null => {
    const currentSetId = activeCardSetIdRef.current;
    if (!currentSetId) {
      return null;
    }

    const currentSet = cardSetsRef.current.find((entry) => entry.id === currentSetId);
    if (!currentSet) {
      return null;
    }

    const snapshot = snapshotBoardWithCurrentWebviewUrls(
      boardStateRef.current,
      true,
    );
    const now = new Date().toISOString();

    setCardSets((previous) =>
      previous.map((entry) =>
        entry.id === currentSetId
          ? {
              ...entry,
              updatedAt: now,
              board: snapshot,
            }
          : entry,
      ),
    );
    return currentSet.name;
  }, [snapshotBoardWithCurrentWebviewUrls]);

  useEffect(() => {
    autoSaveCurrentCardSetRef.current = autoSaveCurrentCardSet;
    return () => {
      if (autoSaveCurrentCardSetRef.current === autoSaveCurrentCardSet) {
        autoSaveCurrentCardSetRef.current = null;
      }
    };
  }, [autoSaveCurrentCardSet]);

  const openCardSetItemContextMenu = (
    event: ReactMouseEvent<HTMLElement>,
    setId: string,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    setCardSetItemContextMenu({
      setId,
      x: event.clientX,
      y: event.clientY,
    });
  };

  const overwriteCardSetById = useCallback(
    (setId: string) => {
      const targetSet = cardSetsRef.current.find((entry) => entry.id === setId);
      if (!targetSet) {
        setCardSetItemContextMenu(null);
        return;
      }

      const snapshot = snapshotBoardWithCurrentWebviewUrls(
        boardStateRef.current,
        true,
      );
      const now = new Date().toISOString();

      setCardSets((previous) =>
        previous.map((entry) =>
          entry.id === setId
            ? {
                ...entry,
                updatedAt: now,
                board: snapshot,
              }
            : entry,
        ),
      );
      setActiveCardSetId(setId);
      setCardSetNameInput(targetSet.name);
      setCardSetItemContextMenu(null);
      window.alert(`Il Card-Set "${targetSet.name}" e' stato sovrascritto.`);
    },
    [snapshotBoardWithCurrentWebviewUrls],
  );

  const deleteCardSetById = useCallback(
    (setId: string) => {
      const targetSet = cardSetsRef.current.find((entry) => entry.id === setId);
      if (!targetSet) {
        setCardSetItemContextMenu(null);
        return;
      }

      setCardSets((previous) => previous.filter((entry) => entry.id !== setId));
      if (activeCardSetIdRef.current === setId) {
        setActiveCardSetId(null);
      }

      if (cardSetNameInput.trim().toLowerCase() === targetSet.name.toLowerCase()) {
        setCardSetNameInput("");
      }

      setCardSetItemContextMenu(null);
    },
    [cardSetNameInput],
  );

  const loadCardSet = (setId: string) => {
    const selected = cardSets.find((entry) => entry.id === setId);
    if (!selected) {
      return;
    }

    const nextBoard = normalizeBoardState(selected.board);
    boardStateRef.current = nextBoard;
    authRetryStateRef.current.clear();
    commitSelection([]);
    setBoard(nextBoard);
    setCardSetNameInput(selected.name);
    setActiveCardSetId(selected.id);
    setIsCardSetMenuOpen(false);
  };

  const createNode = (event: FormEvent) => {
    event.preventDefault();
    recordHistoryPoint();
    const nextUrl = normalizeUrl(newNodeUrl);
    const id = crypto.randomUUID();

    setBoard((previous) => {
      const scale = previous.viewport.scale;
      const worldX = (140 - previous.viewport.x) / scale;
      const worldY = (130 - previous.viewport.y) / scale;
      const nextNode: BrowserNode = {
        id,
        url: nextUrl,
        requestedUrl: nextUrl,
        resumeUrl: nextUrl,
        x: worldX,
        y: worldY,
        width: 560,
        height: 360,
        zIndex: getNextZIndex(previous.nodes),
        mode: "live",
        revision: 0,
        extensions: [],
        environmentId: null,
      };

      return {
        ...previous,
        nodes: [...previous.nodes, nextNode],
      };
    });

    setSelectedNodeIds([id]);
    setActiveNodeId(id);
  };

  const frameAllNodes = () => {
    setBoard((previous) => {
      if (previous.nodes.length === 0) {
        return {
          ...previous,
          viewport: { ...DEFAULT_BOARD_STATE.viewport },
        };
      }

      const minX = Math.min(...previous.nodes.map((node) => node.x));
      const minY = Math.min(...previous.nodes.map((node) => node.y));
      const maxX = Math.max(...previous.nodes.map((node) => node.x + node.width));
      const maxY = Math.max(...previous.nodes.map((node) => node.y + node.height));

      const boardRect = boardElementRef.current?.getBoundingClientRect();
      const availableWidth = (boardRect?.width ?? 1400) - 120;
      const availableHeight = (boardRect?.height ?? 900) - 160;

      const worldWidth = Math.max(maxX - minX, 1);
      const worldHeight = Math.max(maxY - minY, 1);
      const scale = clamp(
        Math.min(availableWidth / worldWidth, availableHeight / worldHeight),
        ZOOM_MIN,
        FRAME_ZOOM_MAX,
      );

      return {
        ...previous,
        viewport: {
          x: 60 - minX * scale,
          y: 84 - minY * scale,
          scale,
        },
      };
    });
  };

  const createNewBrowserSet = () => {
    const nextBoard = cloneDefaultBoard();
    boardStateRef.current = nextBoard;
    authRetryStateRef.current.clear();
    commitSelection([]);
    setActiveCardSetId(null);
    setIsCardSetMenuOpen(false);
    setBoard(nextBoard);
  };

  const refreshAllNodes = () => {
    authRetryStateRef.current.clear();
    setBoard((previous) => ({
      ...previous,
      nodes: previous.nodes.map((node) => ({
        ...node,
        revision: node.revision + 1,
      })),
    }));
  };

  const createEnvironment = () => {
    recordHistoryPoint();
    const id = crypto.randomUUID();
    setBoard((previous) => {
      const scale = previous.viewport.scale;
      const worldX = (200 - previous.viewport.x) / scale;
      const worldY = (200 - previous.viewport.y) / scale;
      const maxEnvZ = previous.environments.reduce(
        (max, env) => Math.max(max, env.zIndex),
        0,
      );
      const newEnv: Environment = {
        id,
        name: `Environment ${previous.environments.length + 1}`,
        color: ENVIRONMENT_COLORS[previous.environments.length % ENVIRONMENT_COLORS.length],
        x: worldX,
        y: worldY,
        width: 700,
        height: 500,
        zIndex: maxEnvZ + 1,
      };
      return {
        ...previous,
        environments: [...previous.environments, newEnv],
      };
    });
  };

  const deleteEnvironment = (envId: string) => {
    recordHistoryPoint();
    setBoard((previous) => ({
      ...previous,
      environments: previous.environments.filter((env) => env.id !== envId),
      nodes: previous.nodes.filter((node) => node.environmentId !== envId),
    }));
  };

  const renameEnvironment = (envId: string) => {
    const env = boardStateRef.current.environments.find((e) => e.id === envId);
    if (!env) {
      return;
    }
    const nextName = window.prompt("Nome environment:", env.name);
    if (nextName === null || !nextName.trim()) {
      return;
    }
    recordHistoryPoint();
    setBoard((previous) => ({
      ...previous,
      environments: previous.environments.map((e) =>
        e.id === envId ? { ...e, name: nextName.trim() } : e,
      ),
    }));
  };

  const cycleEnvironmentColor = (envId: string) => {
    setBoard((previous) => ({
      ...previous,
      environments: previous.environments.map((env) => {
        if (env.id !== envId) {
          return env;
        }
        const currentIndex = ENVIRONMENT_COLORS.indexOf(env.color);
        const nextColor =
          ENVIRONMENT_COLORS[(currentIndex + 1) % ENVIRONMENT_COLORS.length];
        return { ...env, color: nextColor };
      }),
    }));
  };

  const startDragEnvironment = (
    event: ReactPointerEvent<HTMLElement>,
    env: Environment,
  ) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    recordHistoryPoint();

    const nodeOrigins: Record<string, { x: number; y: number }> = {};
    for (const node of boardStateRef.current.nodes) {
      if (node.environmentId === env.id) {
        nodeOrigins[node.id] = { x: node.x, y: node.y };
      }
    }

    setInteractionKind("drag");
    setIsPointerInteractionActive(true);
    interactionRef.current = {
      type: "drag-environment",
      environmentId: env.id,
      startX: event.clientX,
      startY: event.clientY,
      originX: env.x,
      originY: env.y,
      nodeOrigins,
    };
  };

  const startResizeEnvironment = (
    event: ReactPointerEvent<HTMLElement>,
    env: Environment,
    handle: "nw" | "ne" | "sw" | "se",
  ) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();

    recordHistoryPoint();

    setInteractionKind("resize");
    setIsPointerInteractionActive(true);
    interactionRef.current = {
      type: "resize-environment",
      environmentId: env.id,
      startX: event.clientX,
      startY: event.clientY,
      handle,
      initialEnv: {
        x: env.x,
        y: env.y,
        width: env.width,
        height: env.height,
      },
    };
  };

  const addCardToEnvironment = (envId: string) => {
    const env = boardStateRef.current.environments.find((e) => e.id === envId);
    if (!env) {
      return;
    }

    recordHistoryPoint();

    const nextUrl = normalizeUrl(newNodeUrl);
    const id = crypto.randomUUID();

    setBoard((previous) => {
      const targetEnv = previous.environments.find((e) => e.id === envId);
      if (!targetEnv) {
        return previous;
      }

      const nextNode: BrowserNode = {
        id,
        url: nextUrl,
        requestedUrl: nextUrl,
        resumeUrl: nextUrl,
        x: targetEnv.x + 20,
        y: targetEnv.y + 50,
        width: Math.min(560, targetEnv.width - 40),
        height: Math.min(360, targetEnv.height - 70),
        zIndex: getNextZIndex(previous.nodes),
        mode: "live",
        revision: 0,
        extensions: [],
        environmentId: envId,
      };

      return {
        ...previous,
        nodes: [...previous.nodes, nextNode],
      };
    });

    setSelectedNodeIds([id]);
    setActiveNodeId(id);
  };

  const sortedEnvironments = useMemo(
    () => [...board.environments].sort((a, b) => a.zIndex - b.zIndex),
    [board.environments],
  );

  const exportCurrentBrowserSetUrlsCsv = useCallback(() => {
    const snapshot = snapshotBoardWithCurrentWebviewUrls(
      boardStateRef.current,
      false,
    );

    if (snapshot.nodes.length === 0) {
      window.alert("Nessuna browser card aperta da esportare.");
      return;
    }

    const lines = ["node_id,url,mode"];
    for (const node of snapshot.nodes) {
      const nextUrl = (node.url || "").trim();
      if (!nextUrl) {
        continue;
      }
      lines.push(
        `${escapeCsvField(node.id)},${escapeCsvField(nextUrl)},${escapeCsvField(node.mode)}`,
      );
    }

    if (lines.length === 1) {
      window.alert("Nessun URL valido da esportare.");
      return;
    }

    const csvContent = lines.join("\r\n");
    const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
    const link = document.createElement("a");
    const objectUrl = URL.createObjectURL(blob);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    link.href = objectUrl;
    link.download = `browser-set-urls-${stamp}.csv`;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(objectUrl);

    setIsDevToolsMenuOpen(false);
  }, [snapshotBoardWithCurrentWebviewUrls]);

  const applyChangeProject = useCallback((applyToSelectedOnly: boolean) => {
    const nextProjectId = changeProjectInput.trim();
    if (!/^\d+$/.test(nextProjectId)) {
      window.alert("Inserisci un numero progetto valido.");
      return;
    }

    const snapshot = snapshotBoardWithCurrentWebviewUrls(
      boardStateRef.current,
      true,
    );

    recordHistoryPoint();

    const idsToUpdate = applyToSelectedOnly ? new Set(selectedNodeIds) : new Set(snapshot.nodes.map(n => n.id));

    let touchedCards = 0;
    const nextNodes = snapshot.nodes.map((node) => {
      if (!idsToUpdate.has(node.id)) {
        return node;
      }
      
      const nextUrl = replaceProjectInUrl(node.url, nextProjectId);
      const nextRequestedUrl = replaceProjectInUrl(node.requestedUrl, nextProjectId);
      const nextResumeUrl = replaceProjectInUrl(node.resumeUrl, nextProjectId);
      const hasChange =
        nextUrl !== node.url ||
        nextRequestedUrl !== node.requestedUrl ||
        nextResumeUrl !== node.resumeUrl;

      if (!hasChange) {
        return node;
      }

      touchedCards += 1;
      return {
        ...node,
        url: nextUrl,
        requestedUrl: nextRequestedUrl,
        resumeUrl: nextResumeUrl,
        revision: node.revision + 1,
      };
    });

    if (touchedCards === 0) {
      window.alert("Nessuna URL contiene un project id da sostituire.");
      return;
    }

    const nextBoard: BoardState = {
      ...snapshot,
      nodes: nextNodes,
    };
    boardStateRef.current = nextBoard;
    setBoard(nextBoard);
    setIsDevToolsMenuOpen(false);
    setIsChangeProjectToolOpen(false);
    setChangeProjectInput("");
    window.alert(
      `Change project completato: ${touchedCards} card aggiornate al progetto ${nextProjectId}.`,
    );
  }, [changeProjectInput, snapshotBoardWithCurrentWebviewUrls, selectedNodeIds, recordHistoryPoint]);

  const getSelectedNodeUrls = useCallback((): { nodeId: string; url: string }[] => {
    const liveUrls = getLiveUrlsByNodeId();
    const currentNodes = boardStateRef.current.nodes;
    return selectedNodeIds
      .map((id) => {
        const node = currentNodes.find((n) => n.id === id);
        if (!node) return null;
        const liveUrl = liveUrls.get(id);
        return { nodeId: id, url: liveUrl || node.url };
      })
      .filter((entry): entry is { nodeId: string; url: string } => entry !== null);
  }, [getLiveUrlsByNodeId, selectedNodeIds]);

  const findCommonSubstrings = useCallback((urls: string[]): string[] => {
    if (urls.length < 2) return [];

    // Find all substrings of the first URL that appear in ALL other URLs
    const first = urls[0];
    const candidates = new Map<string, number>();

    // Generate substrings of reasonable length (min 4 chars to be useful)
    for (let len = 4; len <= first.length; len++) {
      for (let start = 0; start <= first.length - len; start++) {
        const sub = first.substring(start, start + len);
        if (urls.every((u) => u.includes(sub))) {
          candidates.set(sub, len);
        }
      }
    }

    if (candidates.size === 0) return [];

    // Keep only maximal (non-contained) substrings
    const all = [...candidates.keys()].sort((a, b) => b.length - a.length);
    const maximal: string[] = [];
    for (const sub of all) {
      if (!maximal.some((m) => m.includes(sub))) {
        maximal.push(sub);
      }
    }

    // Return top results, sorted by length desc
    return maximal.slice(0, 12);
  }, []);

  const openBatchUrlEditor = useCallback(() => {
    setBatchUrlFind("");
    setBatchUrlReplace("");
    setIsBatchUrlEditorOpen(true);
  }, []);

  const closeBatchUrlEditor = useCallback(() => {
    setIsBatchUrlEditorOpen(false);
    setBatchUrlFind("");
    setBatchUrlReplace("");
  }, []);

  const applyBatchUrlReplace = useCallback(() => {
    const findText = batchUrlFind;
    if (!findText) return;

    recordHistoryPoint();

    const liveUrls = getLiveUrlsByNodeId();
    const idsToUpdate = new Set(selectedNodeIds);

    let touchedCount = 0;
    setBoard((previous) => {
      const nextNodes = previous.nodes.map((node) => {
        if (!idsToUpdate.has(node.id)) return node;
        const currentUrl = liveUrls.get(node.id) || node.url;
        if (!currentUrl.includes(findText)) return node;

        const nextUrl = currentUrl.replaceAll(findText, batchUrlReplace);
        touchedCount += 1;
        return {
          ...node,
          url: nextUrl,
          requestedUrl: nextUrl,
          resumeUrl: nextUrl,
          revision: node.revision + 1,
        };
      });

      return { ...previous, nodes: nextNodes };
    });

    if (touchedCount > 0) {
      closeBatchUrlEditor();
    }
  }, [batchUrlFind, batchUrlReplace, closeBatchUrlEditor, getLiveUrlsByNodeId, selectedNodeIds, recordHistoryPoint]);

  const onBoardPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    const targetElement =
      event.target instanceof HTMLElement ? event.target : null;
    const isInsideBrowserCard = Boolean(
      targetElement?.closest(".browser-node"),
    );
    const isInsideEnvironment = Boolean(
      targetElement?.closest(".environment-rect"),
    );

    if (event.button === 1) {
      if ((isInsideBrowserCard || isInsideEnvironment) && !(event.ctrlKey && event.shiftKey)) {
        return;
      }

      event.preventDefault();
      setInteractionKind("pan");
      setIsPointerInteractionActive(true);
      interactionRef.current = {
        type: "pan",
        startX: event.clientX,
        startY: event.clientY,
        originX: boardStateRef.current.viewport.x,
        originY: boardStateRef.current.viewport.y,
      };
      return;
    }

    if (event.button !== 0) {
      return;
    }

    if ((isInsideBrowserCard || isInsideEnvironment) && !(event.ctrlKey && event.shiftKey)) {
      return;
    }

    event.preventDefault();

    const worldPoint = getWorldPointFromClient(event.clientX, event.clientY);
    if (!worldPoint) {
      return;
    }

    let mode: SelectionMode = "replace";
    const isCtrlOrMeta = event.ctrlKey || event.metaKey;
    if (!event.ctrlKey && !event.metaKey && event.shiftKey) {
      mode = "add";
    } else if (isCtrlOrMeta && !event.shiftKey) {
      mode = "subtract";
    }

    setInteractionKind("marquee");
    setIsPointerInteractionActive(true);
    interactionRef.current = {
      type: "marquee-select",
      mode,
      baseSelectionIds: selectedNodeIds,
      startWorldX: worldPoint.x,
      startWorldY: worldPoint.y,
      currentWorldX: worldPoint.x,
      currentWorldY: worldPoint.y,
    };
    setMarqueeRect({
      minX: worldPoint.x,
      minY: worldPoint.y,
      width: 0,
      height: 0,
    });
  };

  const onBoardWheel = useCallback((event: WheelEvent) => {
    event.preventDefault();

    const boardRect = boardElementRef.current?.getBoundingClientRect();
    if (!boardRect) {
      return;
    }

    const cursorX = event.clientX - boardRect.left;
    const cursorY = event.clientY - boardRect.top;

    setBoard((previous) => {
      // Ctrl+Shift+Alt+Wheel → horizontal scroll (wheel up = left, wheel down = right)
      if (event.ctrlKey && event.shiftKey && event.altKey) {
        return {
          ...previous,
          viewport: {
            ...previous.viewport,
            x: previous.viewport.x - event.deltaY,
          },
        };
      }

      // Ctrl+Shift+Wheel → zoom in/out
      if (event.ctrlKey && event.shiftKey) {
        const zoomFactor = event.deltaY < 0 ? 1.1 : 0.9;
        const nextScale = clamp(
          previous.viewport.scale * zoomFactor,
          ZOOM_MIN,
          ZOOM_MAX,
        );
        const worldX = (cursorX - previous.viewport.x) / previous.viewport.scale;
        const worldY = (cursorY - previous.viewport.y) / previous.viewport.scale;

        return {
          ...previous,
          viewport: {
            x: cursorX - worldX * nextScale,
            y: cursorY - worldY * nextScale,
            scale: nextScale,
          },
        };
      }

      return {
        ...previous,
        viewport: {
          ...previous.viewport,
          x: previous.viewport.x - event.deltaX,
          y: previous.viewport.y - event.deltaY,
        },
      };
    });
  }, []);

  useEffect(() => {
    const boardElement = boardElementRef.current;
    if (!boardElement) {
      return;
    }

    const handleWheel = (event: WheelEvent) => {
      onBoardWheel(event);
    };

    boardElement.addEventListener("wheel", handleWheel, { passive: false });
    return () => {
      boardElement.removeEventListener("wheel", handleWheel);
    };
  }, [onBoardWheel]);

  const sortedNodes = useMemo(
    () => [...board.nodes].sort((a, b) => a.zIndex - b.zIndex),
    [board.nodes],
  );
  const selectedNodeIdSet = useMemo(
    () => new Set(selectedNodeIds),
    [selectedNodeIds],
  );

  const liveNodes = board.nodes.filter((node) => node.mode === "live").length;

  return (
    <main
      className={`workspace ${isPointerInteractionActive ? "is-interacting" : ""} ${isZoomGestureActive ? "is-zoom-gesture" : ""} ${interactionKind === "pan" ? "is-panning" : ""}`}
    >
      <header className="topbar">
        <div className="brand">
          <strong>Multi Browser Board</strong>
          <span>Infinite board + shared session tabs</span>
        </div>

        <form onSubmit={createNode} className="create-form">
          <input
            className="create-input"
            value={newNodeUrl}
            onChange={(event) => setNewNodeUrl(event.target.value)}
            placeholder="https://news.ycombinator.com"
            aria-label="New node URL"
          />
          <button type="submit" className="solid-btn">
            Add tab node
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={frameAllNodes}
            title="Fit all nodes in view"
          >
            Frame all
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={createNewBrowserSet}
            title="Clear board and start a new browser set"
          >
            New Browsers Set (+)
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={refreshAllNodes}
            disabled={board.nodes.length === 0}
            title="Refresh all browser cards"
          >
            Refresh all
          </button>
          <button
            type="button"
            className="ghost-btn"
            onClick={createEnvironment}
            title="Create a new environment (isolated browser profile)"
          >
            New Environment
          </button>
        </form>

        <div
          ref={cardSetMenuRef}
          className="card-set-menu-wrap"
        >
          <button
            type="button"
            className="ghost-btn card-set-trigger"
            onClick={() => {
              setIsCardSetMenuOpen((open) => !open);
              setIsDevToolsMenuOpen(false);
            }}
            title="Card-set menu"
          >
            Card-Set
          </button>

          {isCardSetMenuOpen ? (
            <div className="card-set-menu">
              <h3 className="card-set-title">Card-set</h3>

              <div className="card-set-section">
                <span className="card-set-label">Salva</span>
                <div className="card-set-save-row">
                  <input
                    className="card-set-input"
                    placeholder="Nome configurazione"
                    value={cardSetNameInput}
                    onChange={(event) => setCardSetNameInput(event.target.value)}
                  />
                  <button
                    type="button"
                    className="solid-btn"
                    onClick={saveCurrentCardSet}
                    disabled={!cardSetNameInput.trim()}
                  >
                    Salva
                  </button>
                </div>
              </div>

              <div className="card-set-section">
                <span className="card-set-label">Carica</span>
                <div className="card-set-load-list">
                  {cardSets.length === 0 ? (
                    <p className="card-set-empty">Nessun card-set salvato</p>
                  ) : (
                    cardSets.map((entry) => (
                      <button
                        key={entry.id}
                        type="button"
                        className={`card-set-load-item ${entry.id === activeCardSetId ? "is-active" : ""}`}
                        onClick={() => loadCardSet(entry.id)}
                        onContextMenu={(event) =>
                          openCardSetItemContextMenu(event, entry.id)
                        }
                      >
                        <div className="card-set-load-item-head">
                          <span>{entry.name}</span>
                          {entry.id === activeCardSetId ? (
                            <span className="card-set-active-pill">In uso</span>
                          ) : null}
                        </div>
                        <small>
                          {new Date(entry.updatedAt).toLocaleString()}
                        </small>
                      </button>
                    ))
                  )}
                </div>
              </div>
              {cardSetItemContextMenu ? (
                <div
                  ref={cardSetItemContextMenuRef}
                  className="card-set-item-context-menu"
                  style={{
                    left: `${cardSetItemContextMenu.x}px`,
                    top: `${cardSetItemContextMenu.y}px`,
                  }}
                >
                  <button
                    type="button"
                    className="card-set-item-context-action danger"
                    onClick={() => deleteCardSetById(cardSetItemContextMenu.setId)}
                  >
                    Elimina
                  </button>
                  <button
                    type="button"
                    className="card-set-item-context-action"
                    onClick={() => overwriteCardSetById(cardSetItemContextMenu.setId)}
                  >
                    Sovrascrivi
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div
          ref={devToolsMenuRef}
          className="dev-tools-menu-wrap"
        >
          <button
            type="button"
            className="ghost-btn dev-tools-trigger"
            onClick={() => {
              setIsDevToolsMenuOpen((open) => !open);
              setIsCardSetMenuOpen(false);
              setCardSetItemContextMenu(null);
            }}
            title="Development tools"
          >
            Development tools
          </button>

          {isDevToolsMenuOpen ? (
            <div className="dev-tools-menu">
              <h3 className="dev-tools-title">Development tools</h3>

              <div className="dev-tools-section">
                <span className="dev-tools-label">Data extraction</span>
                <button
                  type="button"
                  className="ghost-btn dev-tools-action"
                  onClick={exportCurrentBrowserSetUrlsCsv}
                  disabled={board.nodes.length === 0}
                >
                  Export URL CSV
                </button>
              </div>

              <div className="dev-tools-section">
                <span className="dev-tools-label">Project tools</span>
                <button
                  type="button"
                  className="ghost-btn dev-tools-action"
                  onClick={() => setIsChangeProjectToolOpen((open) => !open)}
                  disabled={board.nodes.length === 0}
                >
                  change project
                </button>
                {isChangeProjectToolOpen ? (
                  <div className="dev-tools-inline-row" style={{ gridTemplateColumns: "1fr", gap: "8px" }}>
                    <input
                      className="dev-tools-input"
                      placeholder="Nuovo numero progetto"
                      value={changeProjectInput}
                      onChange={(event) => setChangeProjectInput(event.target.value)}
                    />
                    <div style={{ display: "flex", gap: "6px" }}>
                      <button
                        type="button"
                        className="solid-btn dev-tools-apply"
                        onClick={() => applyChangeProject(false)}
                        disabled={!changeProjectInput.trim()}
                        style={{ flex: 1, padding: "0 6px", fontSize: "11px" }}
                      >
                        A tutte
                      </button>
                      <button
                        type="button"
                        className="solid-btn dev-tools-apply"
                        onClick={() => applyChangeProject(true)}
                        disabled={!changeProjectInput.trim() || selectedNodeIds.length === 0}
                        style={{ flex: 1, padding: "0 6px", fontSize: "11px" }}
                        title="Applica solo alle card selezionate"
                      >
                        A selezionate
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              <div className="dev-tools-section">
                <span className="dev-tools-label">Upcoming tools</span>
                <p className="dev-tools-empty">
                  Placeholder section for future development tools.
                </p>
              </div>
            </div>
          ) : null}
        </div>

        <div className="status">
          <span>{board.environments.length} env</span>
          <span>{board.nodes.length} nodes</span>
          <span>{liveNodes} live</span>
          <span style={{ display: "flex", gap: "6px", alignItems: "center" }}>
            {selectedNodeIds.length} selected
            {selectedNodeIds.length > 1 && (
              <button
                type="button"
                className="ghost-btn"
                style={{ minHeight: "20px", padding: "0 6px", fontSize: "10px" }}
                onClick={openBatchUrlEditor}
              >
                Batch Edit URLs
              </button>
            )}
          </span>
          <span>
            zoom {Math.round(board.viewport.scale * 100)}
            %
          </span>
        </div>
      </header>

      <section
        ref={boardElementRef}
        className="board"
        onPointerDown={onBoardPointerDown}
      >
        <div
          className="world"
          style={{
            transform: `translate(${board.viewport.x}px, ${board.viewport.y}px) scale(${board.viewport.scale})`,
          }}
        >
          {sortedEnvironments.map((env) => (
            <div
              key={env.id}
              className={`environment-rect color-${env.color}`}
              style={{
                transform: `translate(${env.x}px, ${env.y}px)`,
                width: `${env.width}px`,
                height: `${env.height}px`,
                zIndex: env.zIndex,
              }}
            >
              <div
                className="env-toolbar"
                onPointerDown={(e) => startDragEnvironment(e, env)}
              >
                <span className="env-name">{env.name}</span>
                <div className="env-actions">
                  <button
                    type="button"
                    className="env-color-btn"
                    title="Cambia colore"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => cycleEnvironmentColor(env.id)}
                  >
                    {env.color === "orange" ? "\u{1F7E0}" : env.color === "azure" ? "\u{1F535}" : "\u{1F7E1}"}
                  </button>
                  <button
                    type="button"
                    className="ghost-btn"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => renameEnvironment(env.id)}
                    title="Rinomina"
                  >
                    Rename
                  </button>
                  <button
                    type="button"
                    className="ghost-btn danger"
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => deleteEnvironment(env.id)}
                    title="Elimina environment e tutte le sue card"
                  >
                    Delete
                  </button>
                </div>
              </div>
              <button
                type="button"
                className="env-add-card-btn"
                title="Aggiungi card a questo environment"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => addCardToEnvironment(env.id)}
              >
                + Add tab
              </button>
              <div
                className="env-resize-handle env-nw"
                onPointerDown={(e) => startResizeEnvironment(e, env, "nw")}
              />
              <div
                className="env-resize-handle env-ne"
                onPointerDown={(e) => startResizeEnvironment(e, env, "ne")}
              />
              <div
                className="env-resize-handle env-sw"
                onPointerDown={(e) => startResizeEnvironment(e, env, "sw")}
              />
              <div
                className="env-resize-handle env-se"
                onPointerDown={(e) => startResizeEnvironment(e, env, "se")}
              />
            </div>
          ))}
          {sortedNodes.map((node) => (
            <BrowserNodeCard
              key={node.id}
              node={node}
              isSelected={selectedNodeIdSet.has(node.id)}
              partition={getPartitionForEnvironment(node.environmentId, sharedPartition)}
              onFocus={focusNode}
              onClose={closeNode}
              onReload={reloadNode}
              onCycleMode={cycleNodeMode}
              onNavigate={navigateNode}
              onObservedUrlChange={observeNodeUrlChange}
              onStartDrag={startDragNode}
              onLaunchExtension={launchExtensionOnNode}
              onRegisterWebContentsId={registerNodeWebContentsId}
              onOpenContextMenu={openNodeContextMenu}
            />
          ))}
          {marqueeRect ? (
            <div
              className="selection-marquee"
              style={{
                transform: `translate(${marqueeRect.minX}px, ${marqueeRect.minY}px)`,
                width: `${marqueeRect.width}px`,
                height: `${marqueeRect.height}px`,
              }}
            />
          ) : null}
          {selectionBounds ? (
            <div
              className="selection-outline"
              style={{
                transform: `translate(${selectionBounds.minX}px, ${selectionBounds.minY}px)`,
                width: `${selectionBounds.width}px`,
                height: `${selectionBounds.height}px`,
              }}
            >
              <div
                className="selection-handle nw"
                onPointerDown={(event) => startResizeSelectionFromHandle(event, "nw")}
              />
              <div
                className="selection-handle ne"
                onPointerDown={(event) => startResizeSelectionFromHandle(event, "ne")}
              />
              <div
                className="selection-handle sw"
                onPointerDown={(event) => startResizeSelectionFromHandle(event, "sw")}
              />
              <div
                className="selection-handle se"
                onPointerDown={(event) => startResizeSelectionFromHandle(event, "se")}
              />
            </div>
          ) : null}
        </div>
      </section>
      {nodeContextMenu ? (
        <div
          ref={nodeContextMenuRef}
          className="node-context-menu"
          style={{
            left: `${nodeContextMenu.x}px`,
            top: `${nodeContextMenu.y}px`,
          }}
        >
          <button
            type="button"
            className="node-context-menu-item"
            onClick={() => {
              void installExtensionOnNode(nodeContextMenu.nodeId);
            }}
          >
            Inserisci Estensione
          </button>
        </div>
      ) : null}
      {isBatchUrlEditorOpen ? (
        <div className="batch-modal-overlay" onPointerDown={closeBatchUrlEditor}>
          <div className="batch-modal-content" onPointerDown={(e) => e.stopPropagation()}>
            <h3 className="batch-modal-title">Batch Replace URLs</h3>
            <p className="batch-modal-desc">
              Trovati segmenti comuni nelle {selectedNodeIds.length} card selezionate. Scegli un segmento da sostituire.
            </p>

            <div className="batch-modal-suggestions">
              {findCommonSubstrings(getSelectedNodeUrls().map((u) => u.url)).map((sub) => (
                <button
                  key={sub}
                  className="ghost-btn suggestion-chip"
                  onClick={() => setBatchUrlFind(sub)}
                  title={sub}
                >
                  {sub.length > 30 ? sub.substring(0, 30) + "..." : sub}
                </button>
              ))}
            </div>

            <div className="batch-modal-form">
              <label className="batch-modal-label">
                Testo da cercare e sostituire:
                <input
                  className="url-input"
                  value={batchUrlFind}
                  onChange={(e) => setBatchUrlFind(e.target.value)}
                  placeholder="Es. https://qa."
                />
              </label>
              
              <label className="batch-modal-label">
                Sostituisci con (nuovo testo):
                <input
                  className="url-input"
                  value={batchUrlReplace}
                  onChange={(e) => setBatchUrlReplace(e.target.value)}
                  placeholder="Es. https://enterprise."
                />
              </label>

              <div className="batch-modal-actions">
                <button type="button" className="ghost-btn" onClick={closeBatchUrlEditor}>
                  Annulla
                </button>
                <button
                  type="button"
                  className="solid-btn"
                  disabled={!batchUrlFind}
                  onClick={applyBatchUrlReplace}
                >
                  Applica Sostituzione
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : null}
    </main>
  );
}

export default App;
