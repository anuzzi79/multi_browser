import {
  type FormEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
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
  type NodeMode,
  DEFAULT_BOARD_STATE,
  DEFAULT_SHARED_PARTITION,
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
> & {
  offsetX: number;
  offsetY: number;
};

const cloneDefaultBoard = (): BoardState => ({
  nodes: [],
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
          };
        })
        .filter((node): node is BrowserNode => node !== null)
    : [];

  return {
    nodes,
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
  sharedPartition: string;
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
  onOpenContextMenu: (
    event: ReactMouseEvent<HTMLElement>,
    node: BrowserNode,
  ) => void;
};

function BrowserNodeCard({
  node,
  isSelected,
  sharedPartition,
  onFocus,
  onClose,
  onReload,
  onCycleMode,
  onNavigate,
  onObservedUrlChange,
  onStartDrag,
  onLaunchExtension,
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
      webview.removeEventListener("dom-ready", onDomReady as EventListener);
      for (const eventName of navigationEvents) {
        webview.removeEventListener(eventName, syncUrl as EventListener);
      }
    };
  }, [node.id, node.mode, node.revision, onObservedUrlChange]);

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

    if (typeof webview.reloadIgnoringCache === "function") {
      webview.reloadIgnoringCache();
      return;
    }

    if (typeof webview.reload === "function") {
      webview.reload();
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
            partition={sharedPartition}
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
  const [isCardSetMenuOpen, setIsCardSetMenuOpen] = useState(false);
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

  const boardElementRef = useRef<HTMLDivElement | null>(null);
  const cardSetMenuRef = useRef<HTMLDivElement | null>(null);
  const nodeContextMenuRef = useRef<HTMLDivElement | null>(null);
  const boardStateRef = useRef(board);
  const interactionRef = useRef<InteractionState | null>(null);
  const saveTimeoutRef = useRef<number | null>(null);
  const loadedExtensionsKeyRef = useRef("");
  const authRetryStateRef = useRef<
    Map<string, { lastAttemptAt: number; attempts: number }>
  >(new Map());
  const copiedNodesRef = useRef<CopiedNodeTemplate[] | null>(null);

  useEffect(() => {
    boardStateRef.current = board;
  }, [board]);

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
      const normalized = normalizeSelectionIds(nextIds, boardStateRef.current.nodes);
      setSelectedNodeIds(normalized);
      setActiveNodeId(normalized.length > 0 ? normalized[normalized.length - 1] : null);
      return normalized;
    },
    [normalizeSelectionIds],
  );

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

        copiedNodesRef.current = nodesToCopy
          .sort((a, b) => a.zIndex - b.zIndex)
          .map((node) => ({
            url: node.url,
            requestedUrl: node.requestedUrl,
            resumeUrl: node.resumeUrl,
            width: node.width,
            height: node.height,
            mode: node.mode,
            extensions: node.extensions.map((extension) => ({ ...extension })),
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
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeNodeId, commitSelection, selectedNodeIds]);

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
    const snapshot = snapshotBoardWithCurrentWebviewUrls(state, false);

    if (window.boardApi) {
      await window.boardApi.saveBoard(snapshot);
      return;
    }

    localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(snapshot));
  }, [snapshotBoardWithCurrentWebviewUrls]);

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
    if (!isCardSetMenuOpen) {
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
    const onPointerMove = (event: PointerEvent) => {
      const interaction = interactionRef.current;
      if (!interaction) {
        return;
      }

      if (interaction.type === "pan") {
        const dx = event.clientX - interaction.startX;
        const dy = event.clientY - interaction.startY;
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
        const dx = event.clientX - interaction.startX;
        const dy = event.clientY - interaction.startY;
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
        const point = getWorldPointFromClient(event.clientX, event.clientY);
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

      const scale = boardStateRef.current.viewport.scale;
      const dx = event.clientX - interaction.startX;
      const dy = event.clientY - interaction.startY;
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

    const onPointerUp = () => {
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

      try {
        const result = await window.boardApi.installUnpackedExtensionForNode({
          nodeId,
          partition: sharedPartition,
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

      try {
        const result = await window.boardApi.launchNodeExtension({
          nodeId,
          partition: sharedPartition,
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

    setCardSets((previous) => {
      const existing = previous.find(
        (entry) => entry.name.toLowerCase() === name.toLowerCase(),
      );

      if (existing) {
        return previous.map((entry) =>
          entry.id === existing.id
            ? {
                ...entry,
                name,
                updatedAt: now,
                board: snapshot,
              }
            : entry,
        );
      }

      return [
        {
          id: crypto.randomUUID(),
          name,
          createdAt: now,
          updatedAt: now,
          board: snapshot,
        },
        ...previous,
      ];
    });

    setCardSetNameInput("");
    setIsCardSetMenuOpen(false);
  };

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
    setIsCardSetMenuOpen(false);
  };

  const createNode = (event: FormEvent) => {
    event.preventDefault();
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

  const onBoardPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) {
      return;
    }

    if (event.button === 1) {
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

  const onBoardWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();

    const boardRect = boardElementRef.current?.getBoundingClientRect();
    if (!boardRect) {
      return;
    }

    const cursorX = event.clientX - boardRect.left;
    const cursorY = event.clientY - boardRect.top;

    setBoard((previous) => {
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
  };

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
        </form>

        <div
          ref={cardSetMenuRef}
          className="card-set-menu-wrap"
        >
          <button
            type="button"
            className="ghost-btn card-set-trigger"
            onClick={() => setIsCardSetMenuOpen((open) => !open)}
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
                        className="card-set-load-item"
                        onClick={() => loadCardSet(entry.id)}
                      >
                        <span>{entry.name}</span>
                        <small>
                          {new Date(entry.updatedAt).toLocaleString()}
                        </small>
                      </button>
                    ))
                  )}
                </div>
              </div>
            </div>
          ) : null}
        </div>

        <div className="status">
          <span>select: Left drag</span>
          <span>pan: Middle (board) / Ctrl+Shift+Middle (card)</span>
          <span>zoom: Ctrl+Shift+Wheel</span>
          <span>{board.nodes.length} nodes</span>
          <span>{liveNodes} live</span>
          <span>{selectedNodeIds.length} selected</span>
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
        onWheel={onBoardWheel}
      >
        <div
          className="world"
          style={{
            transform: `translate(${board.viewport.x}px, ${board.viewport.y}px) scale(${board.viewport.scale})`,
          }}
        >
          {sortedNodes.map((node) => (
            <BrowserNodeCard
              key={node.id}
              node={node}
              isSelected={selectedNodeIdSet.has(node.id)}
              sharedPartition={sharedPartition}
              onFocus={focusNode}
              onClose={closeNode}
              onReload={reloadNode}
              onCycleMode={cycleNodeMode}
              onNavigate={navigateNode}
              onObservedUrlChange={observeNodeUrlChange}
              onStartDrag={startDragNode}
              onLaunchExtension={launchExtensionOnNode}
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
    </main>
  );
}

export default App;
