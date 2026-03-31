# Multi Browser Board (Electron MVP)

Lavagna infinita desktop in cui ogni nodo e una tab browser live con sessione condivisa.

## Stack

- Electron
- React + TypeScript + Vite
- `webview` con partition persistente condivisa: `persist:multi-browser-shared-session`

## Comandi

```bash
npm install
npm run dev
```

Script utili:

- `npm run build` - build renderer + main process
- `npm run typecheck` - controllo TypeScript app + electron
- `npm run lint` - lint ESLint

## MVP incluso

- Canvas infinito con pan/zoom
- Creazione nodo browser da URL
- Move, resize, focus, close nodo
- Modalita nodo: `live`, `snapshot`, `sleep`
- Sessione condivisa tra nodi tramite `webview partition`
- Persistenza board locale (via IPC su file in `app.getPath('userData')`)

## Note

- Zoom: `Ctrl`/`Cmd` + rotella
- Pan: trascina sullo sfondo o usa la rotella
- In dev la main window apre DevTools automaticamente
