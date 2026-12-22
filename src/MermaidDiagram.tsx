import { useEffect, useState, type ReactNode } from 'react';
import type { MermaidRequest, MermaidResult } from './mermaid.worker';

export function MermaidDiagram({ source, theme, fallback }: MermaidRequest & { fallback: ReactNode }) {
  const [diagram, setDiagram] = useState<{ url: string; width: number; height: number } | null>();

  useEffect(() => {
    let worker: Worker;
    try {
      worker = new Worker(new URL('./mermaid.worker.ts', import.meta.url), { type: 'module' });
    } catch {
      setDiagram(null);
      return;
    }

    let url: string | undefined;
    const timeout = window.setTimeout(() => finish(null), 10_000);
    function finish(result: MermaidResult) {
      window.clearTimeout(timeout);
      worker.terminate();
      if (!result) {
        setDiagram(null);
        return;
      }

      // SVG images do not execute scripts or load external resources.
      url = URL.createObjectURL(new Blob([result.svg], { type: 'image/svg+xml' }));
      setDiagram({ url, width: result.width, height: result.height });
    }

    worker.onmessage = ({ data }: MessageEvent<MermaidResult>) => finish(data);
    worker.onerror = () => finish(null);
    worker.postMessage({ source, theme } satisfies MermaidRequest);
    return () => {
      window.clearTimeout(timeout);
      worker.terminate();
      if (url) URL.revokeObjectURL(url);
    };
  }, [source, theme]);

  if (diagram === null) return fallback;
  if (!diagram) return <p className="mermaid-loading" role="status">正在绘制图表…</p>;

  return <div className="mermaid-preview" role="region" aria-label="Mermaid 图表" tabIndex={0}>
    <img src={diagram.url} alt="Mermaid 图表" width={Math.ceil(diagram.width)} height={Math.ceil(diagram.height)}
      onError={() => setDiagram(null)} />
  </div>;
}
