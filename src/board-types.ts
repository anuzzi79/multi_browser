export type NodeMode = "live" | "snapshot" | "sleep";

export type BrowserExtension = {
  id: string;
  name: string;
  version: string;
  path: string;
};

export type BrowserNode = {
  id: string;
  url: string;
  requestedUrl: string;
  resumeUrl: string;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
  mode: NodeMode;
  revision: number;
  extensions: BrowserExtension[];
};

export type BoardViewport = {
  x: number;
  y: number;
  scale: number;
};

export type BoardState = {
  nodes: BrowserNode[];
  viewport: BoardViewport;
};

export const DEFAULT_BOARD_STATE: BoardState = {
  nodes: [],
  viewport: { x: 80, y: 80, scale: 1 },
};

export const DEFAULT_SHARED_PARTITION = "persist:multi-browser-shared-session";
