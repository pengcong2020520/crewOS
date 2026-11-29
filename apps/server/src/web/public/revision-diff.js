// Bounded line diff for verified text snapshots. Large files remain downloadable as revisions.
export function diffLines(before, after) {
  if (before.length + after.length > 250_000) return { kind: 'too_large', lines: [] };
  const oldLines = before === '' ? [] : before.split('\n');
  const newLines = after === '' ? [] : after.split('\n');
  if (oldLines.length > 800 || newLines.length > 800) return { kind: 'too_large', lines: [] };
  const width = newLines.length + 1;
  const values = new Uint16Array((oldLines.length + 1) * width);
  for (let old = oldLines.length - 1; old >= 0; old--) {
    for (let next = newLines.length - 1; next >= 0; next--) {
      const index = old * width + next;
      values[index] = oldLines[old] === newLines[next]
        ? 1 + values[(old + 1) * width + next + 1]
        : Math.max(values[(old + 1) * width + next], values[old * width + next + 1]);
    }
  }
  const lines = [];
  let old = 0;
  let next = 0;
  while (old < oldLines.length || next < newLines.length) {
    if (old < oldLines.length && next < newLines.length && oldLines[old] === newLines[next]) {
      lines.push({ type: 'equal', text: oldLines[old] }); old++; next++;
    } else if (old < oldLines.length && (next === newLines.length ||
      values[(old + 1) * width + next] >= values[old * width + next + 1])) {
      lines.push({ type: 'removed', text: oldLines[old++] });
    } else lines.push({ type: 'added', text: newLines[next++] });
  }
  return { kind: 'ok', lines };
}
