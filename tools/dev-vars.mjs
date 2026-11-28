export function mergeEnvFile(source, replacements) {
  const pending = new Map(Object.entries(replacements).map(([key, value]) => [key, String(value)]));
  const lines = String(source ?? '').replace(/\r\n/g, '\n').split('\n');
  const merged = lines.map(line => {
    const match = /^([A-Z][A-Z0-9_]*)=/.exec(line);
    if (!match || !pending.has(match[1])) return line;
    const value = pending.get(match[1]);
    pending.delete(match[1]);
    return `${match[1]}=${value}`;
  });
  while (merged.length && merged.at(-1) === '') merged.pop();
  for (const [key, value] of pending) merged.push(`${key}=${value}`);
  return merged.join('\n') + '\n';
}
