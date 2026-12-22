import { Check, ComputerTower, FolderSimple, MagnifyingGlass, Plus, CircleNotch, X } from '@phosphor-icons/react';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { Project, ProjectList as SharedProjectList } from '../shared/protocol';

export type ProjectEntry = Project;
export type ProjectList = SharedProjectList;
type ApiInit = { method?: string; body?: unknown; signal?: AbortSignal };

type Props = {
  value: string;
  onChange: (path: string) => void;
  transport: 'ssh' | 'local';
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpening: () => void;
  onPendingChange: (pending: boolean) => void;
  scopeKey: string;
  disabled?: boolean;
  api: <T,>(url: string, init?: ApiInit) => Promise<T>;
};

function displayName(project: ProjectEntry) {
  return project.name || project.path.split('/').filter(Boolean).at(-1) || project.path;
}

function pathName(path: string) {
  return path.split('/').filter(Boolean).at(-1) || path;
}

export default function ProjectPicker({ value, onChange, transport, open, onOpenChange, onOpening, onPendingChange, scopeKey, disabled = false, api }: Props) {
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const requestRef = useRef(0);
  const selectionRef = useRef(0);
  const lastValueRef = useRef(value);
  const createAttemptRef = useRef(0);
  const mountedRef = useRef(false);
  const creatingRef = useRef(false);
  const [projects, setProjects] = useState<ProjectList | null>(null);
  const [loading, setLoading] = useState(false);
  const [reloadVersion, setReloadVersion] = useState(0);
  const [loadError, setLoadError] = useState('');
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const [creating, setCreating] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [createError, setCreateError] = useState('');
  const pendingChangeRef = useRef(onPendingChange);
  pendingChangeRef.current = onPendingChange;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
      selectionRef.current += 1;
      createAttemptRef.current += 1;
      if (creatingRef.current) pendingChangeRef.current(false);
      creatingRef.current = false;
    };
  }, []);

  const selectedPath = value || projects?.defaultPath || '';
  const selectedProject = projects?.projects.find((project) => project.path === selectedPath);
  const selectedLabel = selectedProject ? displayName(selectedProject) : selectedPath ? pathName(selectedPath) : '选择项目';
  const filteredProjects = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle) return projects?.projects || [];
    return (projects?.projects || []).filter((project) => `${project.name}\n${project.path}`.toLocaleLowerCase().includes(needle));
  }, [projects, query]);

  useEffect(() => {
    if (lastValueRef.current === value) return;
    lastValueRef.current = value;
    selectionRef.current += 1;
  }, [value]);

  const previousScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (previousScopeRef.current === scopeKey) return;
    previousScopeRef.current = scopeKey;
    requestRef.current += 1;
    selectionRef.current += 1;
    createAttemptRef.current += 1;
    setProjects(null);
    setLoading(false);
    setLoadError('');
    setQuery('');
    setCreating(false);
    setCreateSubmitting(false);
    creatingRef.current = false;
    onPendingChange(false);
    setProjectName('');
    setCreateError('');
    onOpenChange(false);
  }, [scopeKey, onOpenChange, onPendingChange]);

  useEffect(() => {
    if (!open || transport === 'ssh') return;
    const requestId = ++requestRef.current;
    const controller = new AbortController();
    if (!projects && !loading) {
      setLoading(true);
      setLoadError('');
      void api<ProjectList>('/api/projects', { signal: controller.signal }).then((result) => {
        if (requestRef.current !== requestId) return;
        setProjects(result);
        setActiveIndex(Math.max(0, result.projects.findIndex((project) => project.path === (lastValueRef.current || result.defaultPath))));
        if (!lastValueRef.current && result.defaultPath) onChange(result.defaultPath);
        setLoading(false);
      }).catch((reason: unknown) => {
        if (requestRef.current !== requestId || controller.signal.aborted) return;
        setLoading(false);
        setLoadError(reason instanceof Error ? reason.message : '读取项目失败，请重试。');
      });
    }
    const isTouch = typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse) and (hover: none)').matches;
    const focusTimer = isTouch ? undefined : window.setTimeout(() => searchRef.current?.focus(), 0);
    return () => {
      if (focusTimer !== undefined) window.clearTimeout(focusTimer);
      controller.abort();
      setLoading(false);
      requestRef.current += 1;
    };
  }, [open, reloadVersion, api, transport]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!rootRef.current?.contains(target) && !popupRef.current?.contains(target) && !createSubmitting) { requestRef.current += 1; onOpenChange(false); }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      if (!createSubmitting) { requestRef.current += 1; onOpenChange(false); triggerRef.current?.focus(); }
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open, onOpenChange, createSubmitting]);

  useEffect(() => {
    setActiveIndex((current) => Math.min(current, Math.max(0, filteredProjects.length - 1)));
  }, [filteredProjects.length]);

  function dismiss(restoreFocus = false) {
    if (createSubmitting) return;
    selectionRef.current += 1;
    onOpenChange(false);
    if (restoreFocus) triggerRef.current?.focus();
  }

  function choose(project: ProjectEntry) {
    selectionRef.current += 1;
    onChange(project.path);
    dismiss(true);
  }

  function moveActive(direction: 'first' | 'last' | -1 | 1) {
    if (filteredProjects.length === 0) return;
    const next = direction === 'first' ? 0 : direction === 'last' ? filteredProjects.length - 1 : (activeIndex + direction + filteredProjects.length) % filteredProjects.length;
    setActiveIndex(next);
    popupRef.current?.querySelectorAll<HTMLButtonElement>('[role="option"]')[next]?.focus();
  }

  async function createProject(event: React.FormEvent) {
    event.preventDefault();
    const name = projectName.trim();
    if (!name || creatingRef.current) return;
    creatingRef.current = true;
    setCreateSubmitting(true);
    setCreateError('');
    onPendingChange(true);
    const requestId = ++requestRef.current;
    const selectionId = selectionRef.current;
    const attemptId = ++createAttemptRef.current;
    try {
      const result = await api<{ project: ProjectEntry }>('/api/projects', { method: 'POST', body: { name } });
      if (!mountedRef.current || requestRef.current !== requestId || selectionRef.current !== selectionId) return;
      setProjects((current) => {
        const base = current || { root: '', defaultPath: value, projects: [], truncated: false };
        const existing = base.projects.filter((project) => project.path !== result.project.path);
        return { ...base, projects: [result.project, ...existing] };
      });
      onChange(result.project.path);
      setQuery('');
      setProjectName('');
      setCreating(false);
      setCreateSubmitting(false);
      dismiss(true);
    } catch (reason) {
      if (!mountedRef.current || requestRef.current !== requestId || selectionRef.current !== selectionId) return;
      setCreateError(reason instanceof Error ? reason.message : '创建项目失败，请重试。');
    } finally {
      if (mountedRef.current && createAttemptRef.current === attemptId) {
        setCreateSubmitting(false);
        creatingRef.current = false;
        onPendingChange(false);
      }
    }
  }

  function retryLoad() {
    setProjects(null);
    setLoadError('');
    setLoading(false);
    setReloadVersion((current) => current + 1);
  }

  return (
    <div className="project-picker-wrap" ref={rootRef}>
      <div className="project-toolbar" aria-label="新对话项目与计算机">
        <button ref={triggerRef} type="button" className="project-picker-trigger" aria-label={transport === 'ssh' ? '项目选择仅支持此本机 Mac' : `项目：${selectedLabel}`} aria-haspopup="dialog" aria-expanded={open} disabled={disabled || createSubmitting}
          onClick={() => {
            const next = !open;
            if (next) onOpening();
            else requestRef.current += 1;
            onOpenChange(next);
          }}>
          <FolderSimple size={16} /><span className="project-trigger-name" title={selectedPath}>{selectedLabel}</span>
        </button>
        <span className="project-toolbar-divider" aria-hidden="true" />
        <span className="project-computer" title={transport === 'ssh' ? '项目选择仅适用于此本机 Mac，不会更改 SSH 远端目录。' : '此计算机'}><ComputerTower size={15} /><span>{transport === 'ssh' ? 'SSH Mac' : '此计算机'}</span></span>
      </div>
      {open && <div ref={popupRef} className={`project-picker-popup composer-popup ${creating ? 'is-creating' : ''}`} role="dialog" aria-label="选择项目" data-testid="project-picker-popup">
        {transport === 'ssh' ? <>
          <div className="project-popup-heading"><strong>选择项目</strong><button type="button" className="project-close-button" aria-label="关闭项目选择" onClick={() => dismiss(true)}><X size={16} /></button></div>
          <p className="project-local-note project-ssh-unavailable">项目选择仅适用于此本机 Mac。当前使用 SSH Mac，远端工作目录请在设置中手动填写。</p>
        </> : creating ? (
          <form className="project-create-form" onSubmit={(event) => void createProject(event)}>
            <div className="project-popup-heading"><strong>新建项目</strong><button type="button" className="project-close-button" aria-label="关闭项目选择" onClick={() => dismiss(true)} disabled={createSubmitting}><X size={16} /></button></div>
            <p className="project-root-hint">将在本机项目目录中创建：<code title={projects?.root || ''}>{projects?.root || '读取项目目录中…'}</code></p>
            <label className="project-name-label" htmlFor="project-new-name">项目名称</label>
            <input ref={nameRef} id="project-new-name" value={projectName} onChange={(event) => setProjectName(event.target.value)} placeholder="例如 my-project" autoCapitalize="off" spellCheck={false} disabled={createSubmitting} />
            {createError && <p className="project-error" role="alert">{createError}</p>}
            <div className="project-create-actions"><button type="button" className="secondary-button" onClick={() => { setCreating(false); setCreateError(''); setProjectName(''); }} disabled={createSubmitting}>取消</button><button type="submit" className="primary-button" disabled={!projectName.trim() || createSubmitting}><Plus size={15} />{createSubmitting ? '正在创建…' : '创建项目'}</button></div>
          </form>
        ) : <>
          <div className="project-popup-heading"><strong>选择项目</strong><button type="button" className="project-close-button" aria-label="关闭项目选择" onClick={() => dismiss(true)}><X size={16} /></button></div>
          <label className="project-search"><MagnifyingGlass size={14} /><input ref={searchRef} value={query} onChange={(event) => { setQuery(event.target.value); setActiveIndex(0); }} placeholder="搜索项目" aria-label="搜索项目" onKeyDown={(event) => {
            if (event.key === 'ArrowDown') { event.preventDefault(); moveActive('first'); }
            else if (event.key === 'ArrowUp') { event.preventDefault(); moveActive('last'); }
            else if (event.key === 'Enter' && filteredProjects[activeIndex]) { event.preventDefault(); choose(filteredProjects[activeIndex]!); }
          }} />
          </label>
          {loading ? <p className="project-state"><CircleNotch size={15} className="spin" />正在读取项目…</p>
            : loadError ? <div className="project-state project-load-error" role="alert"><span>{loadError}</span><button type="button" onClick={retryLoad}>重试</button></div>
              : filteredProjects.length ? <div className="project-list" role="listbox" aria-label="项目">
                {filteredProjects.map((project, index) => {
                  const selected = project.path === selectedPath;
                  return <button type="button" role="option" aria-selected={selected} aria-label={`${displayName(project)}，${project.path}${selected ? '，已选择' : ''}`} className={`project-option ${selected ? 'is-selected' : ''}`} key={project.path} title={project.path} onMouseEnter={() => setActiveIndex(index)} onFocus={() => setActiveIndex(index)} onKeyDown={(event) => {
                    if (event.key === 'ArrowDown') { event.preventDefault(); moveActive(1); }
                    else if (event.key === 'ArrowUp') { event.preventDefault(); moveActive(-1); }
                    else if (event.key === 'Home') { event.preventDefault(); moveActive('first'); }
                    else if (event.key === 'End') { event.preventDefault(); moveActive('last'); }
                    else if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); choose(project); }
                  }} onClick={() => choose(project)}>
                    <FolderSimple size={16} /><span className="project-option-copy"><strong>{displayName(project)}</strong></span>{selected && <Check size={15} />}
                  </button>;
                })}
              </div>
                : <p className="project-state">{query.trim() ? '没有匹配的项目。' : '还没有项目。'}</p>}
          {projects?.truncated && <p className="project-truncated">项目列表较长，仅显示前 500 个结果。</p>}
          <div className="project-popup-footer"><button type="button" className="project-create-open" onClick={() => { setCreating(true); setCreateError(''); setTimeout(() => nameRef.current?.focus(), 0); }} disabled={loading || Boolean(loadError)}><Plus size={15} />新建项目</button><span title={projects?.root}>{projects?.root || ''}</span></div>
        </>}
      </div>}
    </div>
  );
}
