import { render } from 'mermaid';

export type MermaidRequest = { source: string; theme: 'light' | 'dark' };
export type MermaidResult = { svg: string; width: number; height: number } | null;

self.addEventListener('message', async ({ data }: MessageEvent<MermaidRequest>) => {
  try {
    const { svg, width, height } = await render('diagram', data.source, {
      config: {
        theme: data.theme === 'dark' ? 'dark' : 'default',
        securityLevel: 'strict',
      },
    });
    self.postMessage({ svg, width, height } satisfies MermaidResult);
  } catch {
    self.postMessage(null);
  }
});
