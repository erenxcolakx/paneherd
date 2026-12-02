// Product identity in one place, so renaming or opening sales touches one file.

/** Where "Upgrade" sends people; null until the store page exists. */
export const PURCHASE_URL: string | null = 'https://paneherd.com/#pricing';

/**
 * Which Upgrade the user clicked. It rides along as ?from= and the site hands it
 * to the checkout, so sales can be told apart in Paddle without any telemetry.
 * The site accepts [a-z-], up to 24 characters.
 */
export type PurchaseSource = 'trial-end' | 'trial-used' | 'pane-limit' | 'task-queue' | 'pro-feature' | 'sidebar';

/** The purchase page with its source; the query goes before the #pricing hash. */
export function purchaseUrl(base: string, from: PurchaseSource): string {
  const url = new URL(base);
  url.searchParams.set('from', from);
  return url.toString();
}

/** The Marketplace page's reviews, where "Rate" goes in VS Code. */
export const REVIEW_URL = 'https://marketplace.visualstudio.com/items?itemName=paneherd.paneherd&ssr=false#review-details';

/** Open VSX's reviews, where "Rate" goes in Cursor, Windsurf, VSCodium and the other forks, which install from there. */
export const OPEN_VSX_REVIEW_URL = 'https://open-vsx.org/extension/paneherd/paneherd/reviews';

/** The reviews of the registry this editor installed Paneherd from, by `vscode.env.uriScheme`. */
export function reviewUrl(uriScheme: string): string {
  return uriScheme === 'vscode' || uriScheme === 'vscode-insiders' ? REVIEW_URL : OPEN_VSX_REVIEW_URL;
}

/** The Chrome companion's Web Store page; null until it is published. */
export const COMPANION_URL: string | null = null;

export const CLAUDE_CODE_INSTALL_URL = 'https://code.claude.com/docs';

/** The Claude Code editor extension ships its own CLI binary; used as a last resort. */
export const CLAUDE_CODE_EXTENSION_ID = 'anthropic.claude-code';

export const CODEX_INSTALL_URL = 'https://developers.openai.com/codex/cli';

/** The OpenAI editor extension ships its own Codex binary; used as a last resort. */
export const CODEX_EXTENSION_ID = 'openai.chatgpt';

export const COPILOT_INSTALL_URL = 'https://docs.github.com/copilot/how-tos/copilot-cli';

export const GEMINI_INSTALL_URL = 'https://geminicli.com/docs/get-started/installation/';

export const ANTIGRAVITY_INSTALL_URL = 'https://antigravity.google/docs/getting-started/';

export const CURSOR_INSTALL_URL = 'https://cursor.com/docs/cli/installation';
export const OPENCODE_INSTALL_URL = 'https://opencode.ai/docs/';
export const QWEN_INSTALL_URL = 'https://github.com/QwenLM/qwen-code';
export const DROID_INSTALL_URL = 'https://docs.factory.ai/cli/getting-started/quickstart';
