import {
  type FormEvent,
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

type SavedCardSet = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  board: BoardState;
};

type InteractionState =
  | {
      type: "pan";
      startX: number;
      startY: number;
      originX: number;
      originY: number;
    }
  | {
      type: "drag";
      nodeId: string;
      startX: number;
      startY: number;
      originX: number;
      originY: number;
    }
  | {
      type: "resize";
      nodeId: string;
      startX: number;
      startY: number;
      originWidth: number;
      originHeight: number;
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
  isActive: boolean;
  sharedPartition: string;
  onFocus: (nodeId: string) => void;
  onClose: (nodeId: string) => void;
  onReload: (nodeId: string) => void;
  onCycleMode: (nodeId: string) => void;
  onNavigate: (nodeId: string, url: string) => void;
  onObservedUrlChange: (nodeId: string, url: string) => void;
  onStartDrag: (
    event: ReactPointerEvent<HTMLElement>,
    node: BrowserNode,
  ) => void;
  onStartResize: (
    event: ReactPointerEvent<HTMLDivElement>,
    node: BrowserNode,
  ) => void;
};

function BrowserNodeCard({
  node,
  isActive,
  sharedPartition,
  onFocus,
  onClose,
  onReload,
  onCycleMode,
  onNavigate,
  onObservedUrlChange,
  onStartDrag,
  onStartResize,
}: BrowserNodeCardProps) {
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
      className={`browser-node ${isActive ? "active" : ""}`}
      style={{
        width: `${node.width}px`,
        height: `${node.height}px`,
        transform: `translate(${node.x}px, ${node.y}px)`,
        zIndex: node.zIndex,
      }}
      onPointerDown={() => onFocus(node.id)}
    >
      <div
        className="node-toolbar"
        onPointerDown={(event) => onStartDrag(event, node)}
      >
        <span className="drag-label">Drag</span>
        <span className="node-title">{title}</span>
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
              webviewRef.current = element as WebviewWithUrl | null;
            }}
            data-node-id={node.id}
            src={node.url}
            partition={sharedPartition}
            className="node-webview"
          />
        ) : (
          <div className={`mode-placeholder ${node.mode}`}>
            <strong>{node.mode.toUpperCase()}</strong>
            <p>{title}</p>
          </div>
        )}
      </div>

      <div
        className="resize-handle"
        onPointerDown={(event) => onStartResize(event, node)}
        aria-hidden="true"
      />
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
  const [activeNodeId, setActiveNodeId] = useState<string | null>(null);
  const [isHydrated, setIsHydrated] = useState(false);
  const [isCardSetsHydrated, setIsCardSetsHydrated] = useState(false);
  const [isPointerInteractionActive, setIsPointerInteractionActive] =
    useState(false);
  const [isZoomGestureActive, setIsZoomGestureActive] = useState(false);

  const boardElementRef = useRef<HTMLDivElement | null>(null);
  const cardSetMenuRef = useRef<HTMLDivElement | null>(null);
  const boardStateRef = useRef(board);
  const interactionRef = useRef<InteractionState | null>(null);
  const saveTimeoutRef = useRef<number | null>(null);
  const authRetryStateRef = useRef<
    Map<string, { lastAttemptAt: number; attempts: number }>
  >(new Map());
  const copiedNodeRef = useRef<
    Pick<
      BrowserNode,
      "url" | "requestedUrl" | "resumeUrl" | "width" | "height" | "mode"
    > | null
  >(null);

  useEffect(() => {
    boardStateRef.current = board;
  }, [board]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const isCopyPasteCombo = event.ctrlKey || event.metaKey;
      if (!isCopyPasteCombo || isEditableTarget(event.target)) {
        return;
      }

      const key = event.key.toLowerCase();
      if (key === "c") {
        if (!activeNodeId) {
          return;
        }

        const node = boardStateRef.current.nodes.find(
          (candidate) => candidate.id === activeNodeId,
        );
        if (!node) {
          return;
        }

        copiedNodeRef.current = {
          url: node.url,
          requestedUrl: node.requestedUrl,
          resumeUrl: node.resumeUrl,
          width: node.width,
          height: node.height,
          mode: node.mode,
        };
        event.preventDefault();
        return;
      }

      if (key === "v") {
        const copied = copiedNodeRef.current;
        if (!copied) {
          return;
        }

        event.preventDefault();
        let newNodeId = "";
        setBoard((previous) => {
          const sourceNode = activeNodeId
            ? previous.nodes.find((node) => node.id === activeNodeId)
            : undefined;

          const scale = previous.viewport.scale;
          const fallbackX = (180 - previous.viewport.x) / scale;
          const fallbackY = (180 - previous.viewport.y) / scale;

          newNodeId = crypto.randomUUID();
          const nextNode: BrowserNode = {
            id: newNodeId,
            url: copied.url,
            requestedUrl: copied.requestedUrl,
            resumeUrl: copied.resumeUrl,
            x: (sourceNode?.x ?? fallbackX) + 44,
            y: (sourceNode?.y ?? fallbackY) + 44,
            width: copied.width,
            height: copied.height,
            zIndex: getNextZIndex(previous.nodes),
            mode: copied.mode,
            revision: 0,
          };

          return {
            ...previous,
            nodes: [...previous.nodes, nextNode],
          };
        });

        if (newNodeId) {
          setActiveNodeId(newNodeId);
        }
      }
    };

    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [activeNodeId]);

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
    const onGlobalPointerDown = (event: PointerEvent) => {
      const isUniversalDragButton = event.button === 0 || event.button === 1;
      if (!isUniversalDragButton || !event.ctrlKey || !event.shiftKey) {
        return;
      }

      const boardRect = boardElementRef.current?.getBoundingClientRect();
      if (!boardRect) {
        return;
      }

      const isInsideBoard =
        event.clientX >= boardRect.left &&
        event.clientX <= boardRect.right &&
        event.clientY >= boardRect.top &&
        event.clientY <= boardRect.bottom;

      if (!isInsideBoard) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      setIsPointerInteractionActive(true);
      setActiveNodeId(null);
      interactionRef.current = {
        type: "pan",
        startX: event.clientX,
        startY: event.clientY,
        originX: boardStateRef.current.viewport.x,
        originY: boardStateRef.current.viewport.y,
      };
    };

    const onAuxClick = (event: MouseEvent) => {
      if (event.button === 1 && event.ctrlKey && event.shiftKey) {
        event.preventDefault();
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      const interaction = interactionRef.current;
      if (!interaction) {
        return;
      }

      const scale = boardStateRef.current.viewport.scale;
      const dx = event.clientX - interaction.startX;
      const dy = event.clientY - interaction.startY;

      if (interaction.type === "pan") {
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

      if (interaction.type === "drag") {
        setBoard((previous) => ({
          ...previous,
          nodes: previous.nodes.map((node) =>
            node.id === interaction.nodeId
              ? {
                  ...node,
                  x: interaction.originX + dx / scale,
                  y: interaction.originY + dy / scale,
                }
              : node,
          ),
        }));
        return;
      }

      setBoard((previous) => ({
        ...previous,
        nodes: previous.nodes.map((node) =>
          node.id === interaction.nodeId
            ? {
                ...node,
                width: clamp(interaction.originWidth + dx / scale, 280, 1800),
                height: clamp(
                  interaction.originHeight + dy / scale,
                  180,
                  1300,
                ),
              }
            : node,
        ),
      }));
    };

    const onPointerUp = () => {
      interactionRef.current = null;
      setIsPointerInteractionActive(false);
    };

    window.addEventListener("pointerdown", onGlobalPointerDown, true);
    window.addEventListener("auxclick", onAuxClick, true);
    window.addEventListener("pointermove", onPointerMove);
    window.addEventListener("pointerup", onPointerUp);

    return () => {
      window.removeEventListener("pointerdown", onGlobalPointerDown, true);
      window.removeEventListener("auxclick", onAuxClick, true);
      window.removeEventListener("pointermove", onPointerMove);
      window.removeEventListener("pointerup", onPointerUp);
    };
  }, []);

  const focusNode = (nodeId: string) => {
    setActiveNodeId(nodeId);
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
    setIsPointerInteractionActive(true);
    focusNode(node.id);
    interactionRef.current = {
      type: "drag",
      nodeId: node.id,
      startX: event.clientX,
      startY: event.clientY,
      originX: node.x,
      originY: node.y,
    };
  };

  const startResizeNode = (
    event: ReactPointerEvent<HTMLDivElement>,
    node: BrowserNode,
  ) => {
    if (event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    setIsPointerInteractionActive(true);
    focusNode(node.id);
    interactionRef.current = {
      type: "resize",
      nodeId: node.id,
      startX: event.clientX,
      startY: event.clientY,
      originWidth: node.width,
      originHeight: node.height,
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
  };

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
    const sourceHost = getHostname(nextUrl);
    const sourceRoot = getRootDomain(sourceHost);
    const now = Date.now();

    setBoard((previous) => {
      let changed = false;
      const nodes = previous.nodes.map((node) => {
        // 1) Always sync the observed node itself.
        if (node.id === nodeId) {
          const shouldUpdateRequestedUrl =
            !isAuthPage && node.requestedUrl !== nextUrl;
          const shouldUpdateCurrentUrl = node.url !== nextUrl;

          if (!shouldUpdateRequestedUrl && !shouldUpdateCurrentUrl) {
            return node;
          }

          changed = true;
          if (!isAuthPage) {
            authRetryStateRef.current.delete(nodeId);
          }

          return {
            ...node,
            url: nextUrl,
            requestedUrl: shouldUpdateRequestedUrl ? nextUrl : node.requestedUrl,
          };
        }

        // 2) If this node has just exited auth, proactively wake peers on same root domain.
        if (isAuthPage) {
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
    setActiveNodeId(null);
    setBoard(nextBoard);
    setIsCardSetMenuOpen(false);
  };

  const createNode = (event: FormEvent) => {
    event.preventDefault();
    const nextUrl = normalizeUrl(newNodeUrl);

    setBoard((previous) => {
      const id = crypto.randomUUID();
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
      };

      setActiveNodeId(id);

      return {
        ...previous,
        nodes: [...previous.nodes, nextNode],
      };
    });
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
    setActiveNodeId(null);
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
    if (event.button !== 0 || event.target !== event.currentTarget) {
      return;
    }
    setIsPointerInteractionActive(true);
    setActiveNodeId(null);
    interactionRef.current = {
      type: "pan",
      startX: event.clientX,
      startY: event.clientY,
      originX: boardStateRef.current.viewport.x,
      originY: boardStateRef.current.viewport.y,
    };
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

  const liveNodes = board.nodes.filter((node) => node.mode === "live").length;

  return (
    <main
      className={`workspace ${isPointerInteractionActive ? "is-interacting" : ""} ${isZoomGestureActive ? "is-zoom-gesture" : ""}`}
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
          <span>zoom: Ctrl+Shift+Wheel</span>
          <span>{board.nodes.length} nodes</span>
          <span>{liveNodes} live</span>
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
              isActive={activeNodeId === node.id}
              sharedPartition={sharedPartition}
              onFocus={focusNode}
              onClose={closeNode}
              onReload={reloadNode}
              onCycleMode={cycleNodeMode}
              onNavigate={navigateNode}
              onObservedUrlChange={observeNodeUrlChange}
              onStartDrag={startDragNode}
              onStartResize={startResizeNode}
            />
          ))}
        </div>
      </section>
    </main>
  );
}

export default App;
