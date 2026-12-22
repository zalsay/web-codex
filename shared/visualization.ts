type Visualization = { path: string; title?: string };
type MessagePart = { text: string } | { visualization: Visualization };

function parseVisualization(line: string): Visualization | undefined {
  const match = /^ {0,3}visualize(\{[^\r\n]{1,4096}\})[ \t]*$/.exec(line);
  if (!match) return undefined;
  try {
    const value = JSON.parse(match[1]!);
    if (typeof value?.path !== 'string' || !value.path.startsWith('/') || !/\.html$/i.test(value.path) || /[\p{Cc}]/u.test(value.path)) return undefined;
    const title = typeof value.title === 'string' ? value.title.trim().slice(0, 120) : undefined;
    return { path: value.path, title };
  } catch {
    return undefined;
  }
}

export function splitVisualizationMessage(text: string): MessagePart[] {
  if (!text.includes('visualize')) return [{ text }];
  const parts: MessagePart[] = [];
  let pending: string[] = [];
  let fence: string | undefined;
  for (const line of text.split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = undefined;
    } else if (marker && (marker[1]![0] === '~' || !marker[2]!.includes('`'))) {
      fence = marker[1];
    } else {
      const visualization = parseVisualization(line);
      if (visualization) {
        if (pending.some((item) => item.trim())) parts.push({ text: pending.join('\n') });
        parts.push({ visualization });
        pending = [];
        continue;
      }
    }
    pending.push(line);
  }
  if (pending.some((item) => item.trim())) parts.push({ text: pending.join('\n') });
  return parts;
}
