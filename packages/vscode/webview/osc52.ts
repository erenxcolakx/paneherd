/**
 * The text a program asks to put on the clipboard with OSC 52 (`ESC ] 52 ; c ; <base64> BEL`), or
 * null when there is nothing to write. Claude Code's fullscreen view copies this way (on Windows,
 * its other way is a PowerShell command it gives 2 seconds), as do tmux and programs over SSH,
 * and VS Code's own terminal takes it. `data` is what follows `52;`. A `?` in place of the text
 * asks to read the clipboard, which a pane does not answer.
 */
export function osc52Text(data: string): string | null {
  const at = data.indexOf(';');
  if (at < 0) return null;
  // Which clipboard: `c`, or none named. `p` and `s` alone are X11's selections.
  const target = data.slice(0, at);
  if (target && !target.includes('c')) return null;
  try {
    const bytes = Uint8Array.from(atob(data.slice(at + 1)), (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes) || null;
  } catch {
    return null; // `?`, or not base64
  }
}
