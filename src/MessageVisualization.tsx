import { useEffect, useRef, useState } from 'react';

export function MessageVisualization({ src, title }: { src: string; title: string }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState<number>();

  useEffect(() => {
    function resize(event: MessageEvent) {
      if (event.origin !== 'null' || event.source !== frame.current?.contentWindow || event.data?.type !== 'codex-visualization-height') return;
      const next = event.data.height;
      if (typeof next === 'number' && Number.isFinite(next)) setHeight(Math.max(100, Math.min(1800, next + 2)));
    }
    window.addEventListener('message', resize);
    return () => window.removeEventListener('message', resize);
  }, []);

  return <iframe ref={frame} className="message-visualization" src={src} title={title}
    style={height === undefined ? undefined : { height }} sandbox="allow-scripts" loading="lazy" referrerPolicy="no-referrer" />;
}
