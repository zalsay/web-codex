function legacyCopy(value: string): boolean {
  if (typeof document === 'undefined' || !document.body || typeof document.execCommand !== 'function') return false;

  const doc = document;
  const view = doc.defaultView;
  const activeElement = doc.activeElement as HTMLElement | null;
  const selection = view?.getSelection() || null;
  const savedRanges = selection ? Array.from({ length: selection.rangeCount }, (_, index) => selection.getRangeAt(index).cloneRange()) : [];
  let controlSelection: { start: number; end: number; direction: 'forward' | 'backward' | 'none' } | null = null;
  if (activeElement && (activeElement.tagName === 'INPUT' || activeElement.tagName === 'TEXTAREA')) {
    try {
      const control = activeElement as HTMLInputElement | HTMLTextAreaElement;
      if (control.selectionStart !== null && control.selectionEnd !== null) {
        controlSelection = { start: control.selectionStart, end: control.selectionEnd, direction: control.selectionDirection || 'none' };
      }
    } catch {
      // Some input types do not expose a text selection.
    }
  }

  const scrollX = view?.scrollX || 0;
  const scrollY = view?.scrollY || 0;
  let textarea: HTMLTextAreaElement | null = null;
  let copied = false;
  try {
    textarea = doc.createElement('textarea');
    textarea.value = value;
    textarea.readOnly = true;
    textarea.inputMode = 'none';
    textarea.tabIndex = -1;
    textarea.setAttribute('aria-hidden', 'true');
    Object.assign(textarea.style, {
      position: 'fixed',
      top: '0',
      left: '-10000px',
      width: '1px',
      height: '1px',
      padding: '0',
      border: '0',
      opacity: '0',
      pointerEvents: 'none',
    });
    doc.body.appendChild(textarea);
    textarea.focus({ preventScroll: true });
    textarea.select();
    textarea.setSelectionRange(0, value.length);
    copied = doc.execCommand('copy') === true;
  } catch {
    copied = false;
  } finally {
    try {
      textarea?.remove();
    } finally {
      try {
        if (activeElement?.isConnected) activeElement.focus({ preventScroll: true });
        else if (doc.activeElement === textarea) doc.body.focus({ preventScroll: true });
      } catch {
        // Restoring focus is best-effort; it must not turn a successful copy into a failure.
      }
      try {
        if (controlSelection && activeElement?.isConnected) {
          (activeElement as HTMLInputElement | HTMLTextAreaElement).setSelectionRange(
            controlSelection.start,
            controlSelection.end,
            controlSelection.direction,
          );
        }
      } catch {
        // The original input may have changed type while the copy was in progress.
      }
      try {
        if (selection) {
          selection.removeAllRanges();
          for (const range of savedRanges) selection.addRange(range);
        }
      } catch {
        // A detached selection range cannot be restored.
      }
      if (view && (view.scrollX !== scrollX || view.scrollY !== scrollY)) {
        try { view.scrollTo(scrollX, scrollY); } catch { /* Ignore unavailable scroll restoration. */ }
      }
    }
  }
  return copied;
}

export async function copyTextToClipboard(value: string): Promise<boolean> {
  try {
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined;
    if (clipboard && typeof clipboard.writeText === 'function') {
      try {
        await clipboard.writeText(value);
        return true;
      } catch {
        // Insecure contexts and denied permissions may expose, but reject, the modern API.
      }
    }
  } catch {
    // Clipboard access itself can throw in restricted contexts.
  }
  return legacyCopy(value);
}
