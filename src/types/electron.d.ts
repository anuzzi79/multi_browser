import type * as React from "react";
import type { BoardState, BrowserExtension, Environment } from "../board-types";

type SavedCardSet = {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  board: BoardState;
};

type BoardApi = {
  loadBoard: () => Promise<BoardState>;
  saveBoard: (payload: BoardState) => Promise<void>;
  saveBoardSync: (payload: BoardState) => void;
  getSharedPartition: () => Promise<string>;
  loadCardSets: () => Promise<SavedCardSet[]>;
  saveCardSets: (payload: SavedCardSet[]) => Promise<void>;
  installUnpackedExtensionForNode: (payload: {
    nodeId: string;
    partition: string;
    existingPaths: string[];
  }) => Promise<{
    cancelled: boolean;
    extension?: BrowserExtension;
    error?: string;
  }>;
  loadNodeExtensionsForPartition: (payload: {
    partition: string;
    paths: string[];
  }) => Promise<
    Array<{
      path: string;
      loaded: boolean;
      extension?: BrowserExtension;
      error?: string;
    }>
  >;
  launchNodeExtension: (payload: {
    nodeId: string;
    partition: string;
    extensionPath: string;
    extensionId?: string;
  }) => Promise<{
    ok: boolean;
    source?:
      | "action-popup"
      | "browser-action-popup"
      | "page-action-popup"
      | "options-ui"
      | "options-page";
    url?: string;
    error?: string;
  }>;
  onSharedSessionCookieChanged: (
    callback: (payload: {
      domain: string;
      cause: string;
      removed: boolean;
    }) => void,
  ) => () => void;
  onOpenLinkInNewCard: (
    callback: (payload: {
      sourceWebContentsId: number;
      url: string;
      disposition: string;
    }) => void,
  ) => () => void;
  onInputModifiersChanged: (
    callback: (payload: { ctrlOrMeta: boolean; shift: boolean }) => void,
  ) => () => void;
};

declare global {
  interface Window {
    boardApi?: BoardApi;
  }

  namespace JSX {
    interface IntrinsicElements {
      webview: React.DetailedHTMLProps<
        React.HTMLAttributes<HTMLElement>,
        HTMLElement
      > & {
        src?: string;
        partition?: string;
        allowpopups?: boolean | string;
        webpreferences?: string;
      };
    }
  }
}

export {};
