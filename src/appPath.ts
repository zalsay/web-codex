/** Return the directory that serves the app ("" at /, "/codex" at /codex/). */
export function appBasePath(baseUri = document.baseURI): string {
  return new URL('.', baseUri).pathname.replace(/\/+$/, '');
}

export function isPortalAppPath(baseUri = document.baseURI): boolean {
  const base = appBasePath(baseUri);
  return base === '/codex' || base === '/u22-codex';
}

/** Resolve an app-owned root path without escaping a reverse-proxy subpath. */
export function appPath(path: string, baseUri = document.baseURI): string {
  if (!path.startsWith('/') || path.startsWith('//')) return path;
  return `${appBasePath(baseUri)}${path}` || '/';
}
