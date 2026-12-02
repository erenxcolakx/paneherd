// Editor-area grid for N panes, in the shape `vscode.setEditorLayout` takes.
// Groups are numbered left-to-right, top-to-bottom, so pane i goes to ViewColumn i + 1.

export interface EditorGroupLayout {
  orientation: 0 | 1; // 0 = horizontal (side by side), 1 = vertical (stacked)
  groups: { groups?: { size?: number }[]; size?: number }[];
}

export type ColumnsSetting = 'auto' | '1' | '2' | '3' | '4';

export function columnsFor(n: number, setting: ColumnsSetting): number {
  if (setting !== 'auto') return Math.max(1, Math.min(Number(setting), Math.max(n, 1)));
  if (n <= 1) return 1;
  if (n <= 4) return 2;
  if (n <= 9) return 3;
  return 4;
}

export function gridLayout(n: number, setting: ColumnsSetting): EditorGroupLayout {
  const count = Math.max(n, 1);
  const cols = columnsFor(count, setting);
  const rows = Math.ceil(count / cols);
  if (rows === 1) return { orientation: 0, groups: Array.from({ length: cols }, () => ({})) };
  // Rows stacked vertically; each row splits into columns. The last row may be shorter.
  const groups = Array.from({ length: rows }, (_, r) => {
    const inRow = Math.min(cols, count - r * cols);
    return inRow === 1 ? {} : { groups: Array.from({ length: inRow }, () => ({})) };
  });
  return { orientation: 1, groups };
}
