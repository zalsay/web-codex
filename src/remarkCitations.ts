type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
  data?: { hProperties: Record<string, string> };
};

const CITATION = /cite(turn\d+[A-Za-z]+\d+(?:turn\d+[A-Za-z]+\d+)*)/g;
const VERBATIM = new Set(['code', 'inlineCode', 'link', 'linkReference', 'image', 'imageReference']);

export function remarkCitations() {
  return (tree: MarkdownNode) => {
    function visit(node: MarkdownNode): void {
      if (!node.children || VERBATIM.has(node.type)) return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== 'text' || !child.value) {
          visit(child);
          return [child];
        }
        const parts: MarkdownNode[] = [];
        let position = 0;
        for (const match of child.value.matchAll(CITATION)) {
          if (match.index > position) parts.push({ type: 'text', value: child.value.slice(position, match.index) });
          parts.push({
            type: 'link',
            url: '#',
            children: [{ type: 'text', value: '来源' }],
            data: { hProperties: { 'data-citation-refs': match[1]! } },
          });
          position = match.index + match[0].length;
        }
        if (!parts.length) return [child];
        if (position < child.value.length) parts.push({ type: 'text', value: child.value.slice(position) });
        return parts;
      });
    }
    visit(tree);
  };
}
