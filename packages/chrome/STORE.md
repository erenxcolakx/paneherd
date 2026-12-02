# Chrome Web Store listing

Everything the Developer Dashboard asks for, ready to paste. Upload
`dist/paneherd-companion-<version>.zip` (`npm run package:chrome`).

## Store listing

**Name** (from the manifest): Paneherd Companion

**Summary** (from the manifest, 124 characters): A badge, notifications and permission answers in Chrome for Claude Code panes in the Paneherd VS Code extension. Local only.

**Category**: Developer Tools

**Language**: English (the extension also ships Turkish)

**Description**:

> Paneherd runs several Claude Code sessions side by side in VS Code or Cursor. Paneherd Companion shows you, from Chrome, when one of them needs you.
>
> - The toolbar badge counts the panes waiting for you: a finished turn, a question, a permission prompt.
> - The popup lists every editor window's panes with their status. Click one to jump to it in the editor.
> - With Paneherd Pro: a notification when a pane needs you while you are looking elsewhere, and permission prompts you can answer from Chrome with Allow, Always or Deny.
>
> Local only. The extension talks only to the Paneherd extension in your editor, over 127.0.0.1 on your own computer, after you pair it with a one-time code. It sends nothing to any server, and it does not read your tabs or the pages you visit.
>
> Setup: install Paneherd 0.5 or later in VS Code or Cursor, run "Paneherd: Connect the Chrome Companion…" and enter the code it shows in the extension's popup.
>
> Paneherd is an independent product and is not affiliated with or endorsed by Anthropic. Claude and Claude Code are trademarks of Anthropic, PBC.

**Homepage URL**: https://paneherd.com

**Support URL**: https://github.com/erenxcolakx/paneherd/issues

**Images** (`PANEHERD_SHOTS=<folder> npm run test:chrome` writes them):

- Store icon: `static/icons/icon128.png` (128×128)
- Screenshot: `store-screenshot.png` (1280×800)
- Small promo tile: `store-promo.png` (440×280)

## Privacy practices

**Single purpose**: Show the status of Claude Code sessions running in the Paneherd editor extension on this computer, notify the user when one needs them, and let them answer its permission prompts.

**Permission justifications**:

- `storage`: keeps the pairing token (local storage) and the last status it received (session storage, cleared when Chrome closes), so a restarted service worker does not notify twice.
- `notifications`: tells the user when a session needs them, with Allow and Deny buttons for permission prompts.
- `alarms`: wakes the service worker every 30 seconds to find editor windows that opened since.

No host permissions. The WebSocket goes to 127.0.0.1 only.

**Remote code**: No, I am not using remote code.

**Data usage**: collects none of the listed data types. Certify all three statements (not sold, not used for unrelated purposes, not used for creditworthiness).

**Privacy policy URL**: https://paneherd.com/privacy#chrome-companion
