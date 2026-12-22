import { ChatCircleDots, CircleNotch, Trash } from '@phosphor-icons/react';
import React, { useEffect, useRef } from 'react';
import type { ThreadSummary } from '../shared/protocol';

const ACTION_WIDTH = 72;
const OPEN_THRESHOLD = 42;

type Props = {
  thread: ThreadSummary;
  running?: boolean;
  selected: boolean;
  open: boolean;
  narrowLayout: boolean;
  deleting: boolean;
  error?: string;
  onOpenChange: (id: string | null) => void;
  onSelect: (id: string) => void;
  onDelete: (thread: ThreadSummary, trigger: HTMLButtonElement) => void;
  formatDate: (timestamp: number) => string;
};

type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  startOffset: number;
  axis: 'horizontal' | 'vertical' | null;
  movedHorizontally: boolean;
};

/** A mobile history row. Pointer movement only updates this row's transform. */
export default function SwipeableThreadRow({
  thread, running = false, selected, open, narrowLayout, deleting, error, onOpenChange, onSelect, onDelete, formatDate,
}: Props) {
  const title = thread.title || '新对话';
  const completed = !running && thread.lastTurnStatus === 'completed';
  const rowRef = useRef<HTMLDivElement>(null);
  const actionRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const suppressClickRef = useRef(false);
  const suppressTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
  }, []);

  function setOffset(offset: number) {
    const bounded = Math.max(0, Math.min(ACTION_WIDTH, offset));
    rowRef.current?.style.setProperty('--thread-offset', `${bounded}px`);
    if (actionRef.current) actionRef.current.style.opacity = String(bounded / ACTION_WIDTH);
  }

  function suppressNextClick() {
    suppressClickRef.current = true;
    if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
    suppressTimerRef.current = window.setTimeout(() => { suppressClickRef.current = false; suppressTimerRef.current = null; }, 350);
  }

  useEffect(() => { setOffset(open ? ACTION_WIDTH : 0); }, [open]);

  function startGesture(event: React.PointerEvent<HTMLButtonElement>) {
    if (!narrowLayout || (event.pointerType !== 'touch' && event.pointerType !== 'pen') || !event.isPrimary || deleting) return;
    if (gestureRef.current) {
      gestureRef.current = null;
      suppressNextClick();
      rowRef.current?.classList.remove('is-dragging');
      setOffset(open ? ACTION_WIDTH : 0);
      return;
    }
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffset: open ? ACTION_WIDTH : 0,
      axis: null,
      movedHorizontally: false,
    };
  }

  function moveGesture(event: React.PointerEvent<HTMLButtonElement>) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (!gesture.axis && Math.max(Math.abs(dx), Math.abs(dy)) >= 8) {
      gesture.axis = Math.abs(dx) > Math.abs(dy) ? 'horizontal' : 'vertical';
      if (gesture.axis === 'horizontal') rowRef.current?.classList.add('is-dragging');
    }
    if (gesture.axis === 'vertical') {
      return;
    }
    if (gesture.axis !== 'horizontal') return;
    gesture.movedHorizontally = true;
    event.preventDefault();
    setOffset(gesture.startOffset + dx);
  }

  function finishGesture(event: React.PointerEvent<HTMLButtonElement>, cancelled = false) {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    gestureRef.current = null;
    if (cancelled) {
      rowRef.current?.classList.remove('is-dragging');
      if (gesture.movedHorizontally || gesture.axis === 'vertical') suppressNextClick();
      setOffset(gesture.startOffset);
      return;
    }
    rowRef.current?.classList.remove('is-dragging');
    if (gesture.axis === 'vertical' && Math.abs(event.clientY - gesture.startY) >= 8) {
      suppressNextClick();
      setOffset(gesture.startOffset);
      return;
    }
    if (gesture.movedHorizontally) {
      const offset = Math.max(0, Math.min(ACTION_WIDTH, gesture.startOffset + event.clientX - gesture.startX));
      const shouldOpen = offset >= OPEN_THRESHOLD;
      suppressNextClick();
      onOpenChange(shouldOpen ? thread.id : null);
      setOffset(shouldOpen ? ACTION_WIDTH : 0);
    } else setOffset(gesture.startOffset);
  }

  function handleRowKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (!narrowLayout) return;
    if (event.key === 'ArrowRight' || event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault();
      onOpenChange(thread.id);
      window.setTimeout(() => deleteRef.current?.focus(), 0);
    } else if (event.key === 'ArrowLeft' && open) {
      event.preventDefault();
      onOpenChange(null);
    }
  }

  return (
    <>
    <div
      ref={rowRef}
      className={`thread-row ${open ? 'is-open' : ''} ${deleting ? 'is-deleting' : ''}`}
      data-thread-id={thread.id}
      style={{ '--thread-offset': open ? `${ACTION_WIDTH}px` : '0px' } as React.CSSProperties}
    >
      <button
        ref={(element) => { actionRef.current = element; deleteRef.current = element; }}
        className="thread-delete-action"
        type="button"
        aria-label={`删除会话 ${thread.title || '新对话'}`}
        aria-hidden={!open}
        tabIndex={open ? 0 : -1}
        disabled={!open || deleting}
        onClick={(event) => onDelete(thread, event.currentTarget)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowLeft' && open) {
            event.preventDefault();
            onOpenChange(null);
            rowRef.current?.querySelector<HTMLButtonElement>('.thread-item')?.focus();
          }
        }}
      >
        {deleting ? <CircleNotch size={17} className="spin" aria-hidden="true" /> : <Trash size={17} aria-hidden="true" />}
        <span>{deleting ? '删除中' : '删除'}</span>
      </button>
      <button
        type="button"
        className={`thread-item ${selected ? 'selected' : ''}`}
        onPointerDown={startGesture}
        onPointerMove={moveGesture}
        onPointerUp={(event) => finishGesture(event)}
        onPointerCancel={(event) => finishGesture(event, true)}
        onClick={(event) => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            if (suppressTimerRef.current !== null) window.clearTimeout(suppressTimerRef.current);
            suppressTimerRef.current = null;
            event.preventDefault();
            event.stopPropagation();
            return;
          }
          if (open) onOpenChange(null);
          onSelect(thread.id);
        }}
        onKeyDown={handleRowKeyDown}
        aria-current={selected ? 'page' : undefined}
        aria-keyshortcuts={narrowLayout ? 'ArrowRight Delete Backspace' : undefined}
        aria-label={`${title}${running ? '，本轮进行中' : completed ? '，本轮已完成' : ''}${narrowLayout ? '，按 Delete 或右方向键显示删除操作' : ''}`}
        title={`${title}${running ? ' · 本轮进行中' : completed ? ' · 本轮已完成' : ''}`}
        style={{ touchAction: narrowLayout ? 'pan-y pinch-zoom' : undefined }}
      >
        <ChatCircleDots size={17} />
        <span className="thread-title"><span className="thread-title-row">{running ? <span className="thread-running-dot" aria-hidden="true" /> : completed ? <span className="thread-completion-dot" aria-hidden="true" /> : null}<span className="thread-title-main">{title}</span></span><small>{thread.preview || thread.cwd}</small></span>
        <time>{formatDate(thread.updatedAt)}</time>
      </button>
      <button
        className="thread-desktop-delete"
        type="button"
        aria-label={`删除会话 ${thread.title || '新对话'}`}
        title={`删除会话 ${thread.title || '新对话'}`}
        aria-hidden={narrowLayout}
        tabIndex={narrowLayout ? -1 : 0}
        disabled={narrowLayout || deleting}
        onClick={(event) => onDelete(thread, event.currentTarget)}
      >
        {deleting ? <CircleNotch size={15} className="spin" aria-hidden="true" /> : <Trash size={15} aria-hidden="true" />}
      </button>
    </div>
    {error && <p className="thread-delete-error" role="alert">无法删除“{thread.title || '新对话'}”：{error}</p>}
    </>
  );
}
