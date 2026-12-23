import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { appPath } from './appPath';

type Props = { threadId: string; active: boolean; theme: 'light' | 'dark' };

export default function WorkspaceTerminal({ threadId, active, theme }: Props) {
  const container = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const resizeRef = useRef<(() => void) | null>(null);
  const [error, setError] = useState('');
  const [running, setRunning] = useState(true);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    if (!container.current) return;
    let disposed = false;
    let id: string | undefined;
    let source: EventSource | undefined;
    let writes = Promise.resolve();
    let initialSize = { cols: 80, rows: 24 };
    setError('');
    setRunning(true);

    const terminal = new Terminal({
      cursorBlink: true, fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', fontSize: 13,
      scrollback: 5000, convertEol: false,
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(container.current);
    terminalRef.current = terminal;

    const send = (action: string, body: object) => {
      writes = writes.then(async () => {
        if (disposed || !id) return;
        const response = await fetch(appPath(`/api/terminals/${encodeURIComponent(id)}/${action}`), {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        if (!response.ok) throw new Error('终端连接中断，请重新打开。');
      }).catch((reason) => {
        if (!disposed) setError(reason instanceof Error ? reason.message : '终端连接中断。');
      });
    };

    const resize = () => {
      if (disposed || !container.current?.clientWidth || !container.current.clientHeight) return;
      fit.fit();
      initialSize = { cols: terminal.cols, rows: terminal.rows };
      if (id) send('resize', initialSize);
    };
    resizeRef.current = resize;
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(container.current);
    terminal.onData((text) => {
      const characters = Array.from(text);
      for (let offset = 0; offset < characters.length; offset += 4096) {
        send('input', { text: characters.slice(offset, offset + 4096).join('') });
      }
    });

    void (async () => {
      try {
        const response = await fetch(appPath('/api/terminals'), {
          method: 'POST', credentials: 'same-origin',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ threadId, ...initialSize }),
        });
        const data = await response.json();
        if (!response.ok || typeof data.id !== 'string') throw new Error(data.error || '终端启动失败。');
        if (disposed) {
          void fetch(appPath(`/api/terminals/${encodeURIComponent(data.id)}`), { method: 'DELETE', credentials: 'same-origin' });
          return;
        }
        id = data.id;
        source = new EventSource(appPath(`/api/terminals/${encodeURIComponent(id!)}/events`));
        source.onmessage = (event) => {
          try {
            const text = JSON.parse(event.data);
            if (typeof text === 'string') terminal.write(text);
          } catch { setError('无法读取终端输出。'); }
        };
        source.addEventListener('gap', () => terminal.write('\r\n[连接中断期间的部分输出已过期]\r\n'));
        source.addEventListener('exit', () => {
          source?.close();
          setRunning(false);
        });
        source.onerror = () => {
          if (source?.readyState === EventSource.CLOSED && !disposed) setError('终端连接已关闭。');
        };
        resize();
        if (container.current?.clientWidth) terminal.focus();
      } catch (reason) {
        if (!disposed) {
          setRunning(false);
          setError(reason instanceof Error ? reason.message : '终端启动失败。');
        }
      }
    })();

    return () => {
      disposed = true;
      observer.disconnect();
      source?.close();
      if (id) void fetch(appPath(`/api/terminals/${encodeURIComponent(id)}`), { method: 'DELETE', credentials: 'same-origin', keepalive: true });
      resizeRef.current = null;
      terminalRef.current = null;
      terminal.dispose();
    };
  }, [threadId, generation]);

  useEffect(() => {
    if (!terminalRef.current) return;
    terminalRef.current.options.theme = theme === 'dark'
      ? { background: '#171819', foreground: '#e7e8e5', cursor: '#e7e8e5' }
      : { background: '#ffffff', foreground: '#252725', cursor: '#252725' };
  }, [theme, generation]);

  useEffect(() => {
    if (!active) return;
    resizeRef.current?.();
    terminalRef.current?.focus();
  }, [active]);

  return <div className="workspace-terminal">
    {error && <div className="workspace-terminal-notice" role="alert">{error}</div>}
    {!running && <div className="workspace-terminal-notice">终端已退出。<button type="button" onClick={() => setGeneration((value) => value + 1)}>重新打开</button></div>}
    <div ref={container} className="workspace-terminal-screen" aria-label="终端" />
  </div>;
}
