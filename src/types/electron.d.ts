import type * as React from "react";
import type { BoardState } from "../board-types";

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
  onSharedSessionCookieChanged: (
    callback: (payload: {
      domain: string;
      cause: string;
      removed: boolean;
    }) => void,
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
