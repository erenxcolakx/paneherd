# Paneherd for the terminal

Run several Claude Code sessions in tmux (or any terminals) and see them all in one place:

- **Who needs you.** Each session shows as working, finished, or waiting for your permission, in `paneherd status` and in the tmux status line.
- **Your limits.** The 5-hour and weekly usage of your Claude plan, with reset times, right in the status line.
- **One inbox for permission prompts.** `paneherd inbox` lists the prompts every session is waiting on. Press `t` to jump to that session's tmux pane. You answer them right there.

It is the terminal edition of [Paneherd](https://paneherd.com), the VS Code extension. No editor needed.

## Install

```sh
npm i -g paneherd
paneherd install --tmux     # or just `paneherd install` without tmux
```

`install` adds Paneherd's hooks to Claude Code's user settings (`~/.claude/settings.json`). It keeps your own hooks and saves a backup of the file the first time. With `--tmux` it also adds a short block to `~/.tmux.conf`:

- your `status-right` gets the Paneherd part appended (nothing of yours is replaced),
- `prefix + P` opens the inbox in a popup (tmux 3.2 or newer),
- tmux starts the Paneherd daemon.

Start `claude` as you always do. Sessions that were already open pick the hooks up when they restart.

## Use

```
paneherd status        sessions, who needs you, limits
paneherd inbox         the permission prompts of every session
```

The tmux status line looks like `▲1 ask ✓2 done ●3 5h 42% wk 18%`.

In the inbox: `↑/↓` select · `a` allow · `A` always allow (the rule Claude offers) · `d` deny · `t` or `Enter` go to the pane · `q` quit. For a plan, `a` approves it and `d` sends it back with a note.

Claude's own dialog stays on screen while a prompt waits in the inbox. You can answer it in either place, and the first answer wins.

## Limits

Claude Code reports your plan's limits to its status line after each reply. If you have no status line of your own, `install` sets `paneherd statusline`, which saves those numbers and shows a compact line. If you already use a status line, it stays as it is. In that case, either pipe Claude's input through `paneherd statusline` in your script, or run:

```sh
paneherd config live-usage on
```

Every 5 minutes this asks Anthropic for your limits with the sign-in Claude Code keeps on your machine. It is the same request Claude Code's `/usage` makes.

## Free

Everything is free: session status, who needs you, the limits, answering prompts from the inbox and the limit forecast. No key or account. (Until version 0.1.1 the inbox answers and the forecast needed a paid key; keys are no longer needed.)

## Open source

MIT license. Source and issues: [github.com/erenxcolakx/paneherd](https://github.com/erenxcolakx/paneherd).

## Privacy

Everything runs on your machine. The daemon listens only on 127.0.0.1 and answers only requests that carry the token it keeps in `~/.paneherd/cli/` (readable only by you). Paneherd sends nothing anywhere, except the opt-in live usage request to api.anthropic.com described above.

## Uninstall

```sh
paneherd uninstall
npm rm -g paneherd
```

`uninstall` removes exactly what `install` added: the hooks, the status line if Paneherd set it, and the tmux block. Run it before `npm rm`. If you remove the package first, the hooks will show an error in each session. That doesn't block Claude, but run `npm i -g paneherd && paneherd uninstall` to clean up.

## Notes

- Requires Node.js 20+ and Claude Code. Works on Linux, macOS and Windows. The tmux parts need tmux.
- In a Paneherd pane inside VS Code the extension already reports, so the CLI's hooks stay quiet there.
- On Windows, `install` has the hooks run node on the installed file instead of npm's `paneherd` wrapper, which saves about 0.4 s on every event. If you installed 0.1.0, run `paneherd install` once more after updating.
- `paneherd stop` stops the daemon. `paneherd daemon --ensure` starts it, and `status` and `inbox` start it when needed.
