import stringWidth from 'string-width';

/** Space-padded columns measured in display cells, including wide names and emoji.
 * Callers supply one already sanitized line per cell. */
export function table(
  rows: readonly (readonly string[])[],
  { rule = false, right = [] }: { rule?: boolean; right?: readonly number[] } = {},
): string[] {
  const widths: number[] = [];
  const sizes = rows.map((row) => row.map((cell, i) => {
    const size = stringWidth(cell);
    widths[i] = Math.max(widths[i] ?? 0, size);
    return size;
  }));
  const lines = rows.map((row, r) => row.map((cell, c) => {
    const space = ' '.repeat(widths[c]! - sizes[r]![c]!);
    return right.includes(c) ? space + cell : cell + space;
  }).join('  ').trimEnd());
  if (rule && lines.length > 0) lines.splice(1, 0, widths.map((w) => '-'.repeat(w)).join('  '));
  return lines;
}
