function excerpt(lines, start, end) {
  const visible = lines.slice(start, Math.min(end, start + 12)).map((line) => line.slice(0, 200));
  if (end - start > visible.length) visible.push('…');
  return visible.join('\n');
}

export function describeChanges(previous, current, names) {
  return names.map((name) => {
    const before = previous[name]?.split('\n') ?? [];
    const after = current[name]?.split('\n') ?? [];
    let start = 0;
    let oldEnd = before.length;
    let newEnd = after.length;
    while (start < oldEnd && start < newEnd && before[start] === after[start]) start += 1;
    while (oldEnd > start && newEnd > start && before[oldEnd - 1] === after[newEnd - 1]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    return { name, line: start + 1, before: excerpt(before, start, oldEnd), after: excerpt(after, start, newEnd) };
  });
}
