# Paneherd Companion (Chrome)

A Manifest V3 extension that connects to the Paneherd editor extension over
127.0.0.1: a toolbar badge with the number of panes that need you, a popup with
every window's panes and permission prompts, and (Pro) notifications with
Allow and Deny.

- `src/background.ts`: the service worker. One WebSocket per editor window, found
  by trying ports 47470–47479; pings keep it alive, an alarm wakes it every 30 s.
- `src/popup.ts`: pairing, then the windows' prompts and panes.
- `src/open.ts`: the tab *Show* opens to hand `vscode://paneherd.paneherd/focus?pane=…`
  to the OS; it closes itself.
- The protocol, parsing and what to notify about live in
  `packages/core/src/companion.ts`; the editor's server is
  `packages/vscode/src/companionServer.ts`.

```sh
npm run build:chrome     # dist/extension, loadable with "Load unpacked"
npm run package:chrome   # dist/paneherd-companion-<version>.zip for the Web Store
npm run test:chrome      # real Chrome (headless, throwaway profile) against the real server
```

`PANEHERD_SHOTS=<folder> npm run test:chrome` also saves the popup screenshots
and the Web Store images. The version comes from `package.json`.

Store listing text and the answers for the Web Store's privacy form are in
[STORE.md](STORE.md).
