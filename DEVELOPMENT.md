# Developing Paneherd

Paneherd runs several Claude Code sessions side by side. The product description for users is in [README.md](README.md).

```
packages/core     Editor-independent logic: session index, hook status, CLI discovery
packages/vscode   VS Code / Cursor extension (bundled with esbuild)
```

## Commands

| Command | |
|---|---|
| `npm install` | Install dependencies (Node 22.6+). |
| `npm run check` | Typecheck, run the core and unit tests, and build the extension, the Chrome companion and the CLI. |
| `npm run test:core` | Core unit tests (`node --test`). |
| `npm run test:e2e` | Integration tests in a real editor window (see below). |
| `npm run package` | Build `packages/vscode/dist/paneherd-<version>.vsix`. |

### Integration tests

`packages/vscode/test/run.mjs` starts an editor with a throwaway profile and runs `test/suite` inside it. Panes run `test/fake-claude`, which records every byte typed into it and fires hooks through the exact `curl` command the extension writes.

- Editor: `VSCODE_EXECUTABLE`, or the default per-user VS Code install. A VS Code install that is in the middle of an update refuses to start, so point `VSCODE_EXECUTABLE` at Cursor or another VS Code build instead.
- Real CLI check (optional): set `PANEHERD_REAL_CLAUDE=<path to claude>` and `PANEHERD_REAL_CLAUDE_CWD=<a folder already trusted in Claude Code>`. These tests send a few small prompts to the haiku model and save their transcripts in that folder's history. They cover status, the inbox, Always, the conflict guard and the stall alarm. The Always test lets Claude write a rule to `<folder>/.claude/settings.local.json` and then restores that file. It never removes the `.claude` folder: on Windows, removing a folder that running Claude sessions watch leaves it unreadable, and new sessions there hang.

License: MIT, see [LICENSE](LICENSE).
