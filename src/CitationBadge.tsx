import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import { appPath } from './appPath';

type Sources = { urls: string[]; truncated: boolean };

export default function CitationBadge({ refs, threadId, turnId, messageId }: {
  refs: string; threadId: string; turnId?: string; messageId: string;
}) {
  const [open, setOpen] = useState(false);
  const [sources, setSources] = useState<Sources | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const wrapper = useRef<HTMLSpanElement>(null);
  const popup = useRef<HTMLSpanElement>(null);
  const [position, setPosition] = useState<CSSProperties>({});

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const button = wrapper.current?.querySelector('button');
      if (!button) return;
      const rect = button.getBoundingClientRect();
      const width = Math.min(340, window.innerWidth - 24);
      const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
      const above = window.innerHeight - rect.bottom < 200 && rect.top > window.innerHeight - rect.bottom;
      const available = above ? rect.top - 20 : window.innerHeight - rect.bottom - 20;
      setPosition({ left, width, maxHeight: Math.max(60, Math.min(320, available)),
        ...(above ? { bottom: window.innerHeight - rect.top + 8 } : { top: rect.bottom + 8 }) });
    };
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => { window.removeEventListener('resize', place); window.removeEventListener('scroll', place, true); };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!wrapper.current?.contains(target) && !popup.current?.contains(target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        setOpen(false);
        wrapper.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  useEffect(() => {
    if (!open || sources || !turnId) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    const query = new URLSearchParams({ messageId });
    const path = `/api/threads/${encodeURIComponent(threadId)}/turns/${encodeURIComponent(turnId)}/sources?${query}`;
    void fetch(appPath(path), { credentials: 'same-origin', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('无法读取本轮访问的网页。');
        const data = await response.json() as Sources;
        if (!Array.isArray(data.urls)) throw new Error('来源数据格式无效。');
        setSources(data);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '无法读取来源。');
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [open, threadId, turnId, messageId, sources]);

  return <span className="citation" ref={wrapper}>
    <button type="button" className="citation-trigger" aria-expanded={open} aria-label="查看引用来源" onClick={() => setOpen((value) => !value)}>来源</button>
    {open && createPortal(<span ref={popup} className="citation-popup" style={position} role="group" aria-label="引用来源">
      <strong>引用来源</strong>
      <span className="citation-note">原始记录没有保存引用编号与网址的对应关系。</span>
      {loading && <span className="citation-note">正在读取本轮检索或访问的网页…</span>}
      {error && <span className="citation-note">{error}</span>}
      {sources && sources.urls.length > 0 && <>
        <span className="citation-note">本轮检索或访问的网页</span>
        <span className="citation-links">{sources.urls.map((url) => <a key={url} href={url} target="_blank" rel="noreferrer" title={url}>{url}</a>)}</span>
        {sources.truncated && <span className="citation-note">仅显示部分网页。</span>}
      </>}
      {sources && sources.urls.length === 0 && <span className="citation-note">本轮没有保存可用网页。</span>}
      {!turnId && <span className="citation-note">这条消息没有保存轮次信息。</span>}
      <span className="citation-id" title={refs}>引用编号 {refs.split('').join('、')}</span>
    </span>, document.body)}
  </span>;
}
