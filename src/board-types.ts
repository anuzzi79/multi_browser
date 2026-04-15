export type NodeMode = "live" | "snapshot" | "sleep";

export type EnvironmentColor = "orange" | "azure" | "yellow";

export type BrowserExtension = {
  id: string;
  name: string;
  version: string;
  path: string;
};

export type Environment = {
  id: string;
  name: string;
  color: EnvironmentColor;
  x: number;
  y: number;
  width: number;
  height: number;
  zIndex: number;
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
  environmentId: string | null;
};

export type BoardViewport = {
  x: number;
  y: number;
  scale: number;
};

export type BoardState = {
  nodes: BrowserNode[];
  environments: Environment[];
  viewport: BoardViewport;
};

export const DEFAULT_BOARD_STATE: BoardState = {
  nodes: [],
  environments: [],
  viewport: { x: 80, y: 80, scale: 1 },
};

export const DEFAULT_SHARED_PARTITION = "persist:multi-browser-shared-session";

export const ENVIRONMENT_COLORS: EnvironmentColor[] = ["orange", "azure", "yellow"];
