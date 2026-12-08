import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { Badge, ErrorNote, Loading } from '../ui';
import { SkillUpload, type SavedSkill } from './SkillUpload';

/**
 * Files and workspace items attached to a builder chat message. Files are read to plain text by the
 * server (POST /v1/builder/attachments) and kept here until the message is sent; nothing is stored.
 * The limits mirror src/builder/attachments.ts, which enforces them again.
 */
export type AttachKind = 'text' | 'spreadsheet' | 'document' | 'pdf' | 'unsupported';
export interface Attached { id: string; name: string; kind: AttachKind; text: string; chars: number; truncated: boolean; warnings: string[] }
export interface Pin { id: string; name: string; kind: string }

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const ACCEPT = '.txt,.md,.markdown,.csv,.tsv,.json,.jsonl,.yaml,.yml,.xml,.html,.sql,.log,.toml,.ini,.ts,.js,.py,.java,.go,.rs,.sh,.pdf,.docx,.xlsx';

function toBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

/** Reads the chosen files on the server. Files over the size limit never leave the browser. */
export async function readFiles(files: File[]): Promise<Attached[]> {
  const big = files.filter((f) => f.size > MAX_FILE_BYTES);
  const ok = files.filter((f) => f.size <= MAX_FILE_BYTES);
  const skipped: Attached[] = big.map((f) => ({ id: crypto.randomUUID(), name: f.name, kind: 'unsupported', text: '', chars: 0, truncated: false, warnings: [`larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`] }));
  if (!ok.length) return skipped;
  const data = await Promise.all(ok.map(async (f) => ({ name: f.name, data: await toBase64(f) })));
  const r = await api<{ files: Omit<Attached, 'id'>[] }>('/v1/builder/attachments', { method: 'POST', body: { files: data } });
  return [...r.files.map((f) => ({ ...f, id: crypto.randomUUID() })), ...skipped];
}

export function AttachChips({ files, pins, onRemoveFile, onRemovePin, onSave, saved }: {
  files: Attached[];
  pins: Pin[];
  onRemoveFile: (id: string) => void;
  onRemovePin: (id: string) => void;
  /** Saves an attachment's text as a dataset document; omitted where saving does not apply. */
  onSave?: (f: Attached) => void;
  saved?: Record<string, string>;
}) {
  if (!files.length && !pins.length) return null;
  return (
    <ul className="attach-chips" aria-label="Attached to this message">
      {files.map((f) => (
        <li key={f.id} className={`attach-chip ${f.kind === 'unsupported' ? 'bad' : ''}`}>
          <Icon name="report" size={13} />
          <span className="attach-name" title={f.name}>{f.name}</span>
          <span className="muted small">{f.kind === 'unsupported' ? 'not read' : `${f.chars.toLocaleString()} chars${f.truncated ? ', truncated' : ''}`}</span>
          {f.warnings.length ? <span className="small bad-text" title={f.warnings.join('; ')}>{f.warnings[0]}</span> : null}
          {onSave && f.kind !== 'unsupported' ? (
            saved?.[f.id] ? <span className="small muted">saved to {saved[f.id]}</span> : <button type="button" className="small-btn" onClick={() => onSave(f)}>Save as dataset</button>
          ) : null}
          <button type="button" className="icon-btn" aria-label={`Remove ${f.name}`} onClick={() => onRemoveFile(f.id)}><Icon name="close" size={12} /></button>
        </li>
      ))}
      {pins.map((p) => (
        <li key={p.id} className="attach-chip">
          <Icon name="tool" size={13} />
          <span className="attach-name">{p.name}</span>
          <span className="muted small">{p.kind}</span>
          <button type="button" className="icon-btn" aria-label={`Unpin ${p.name}`} onClick={() => onRemovePin(p.id)}><Icon name="close" size={12} /></button>
        </li>
      ))}
    </ul>
  );
}

interface ToolboxRow { id: string; name: string; kind: string; group: string; summary: string; status: string; status_note: string | null }
const GROUPS = [
  { key: 'apps', label: 'Apps and tools', short: 'Apps', icon: 'tool', tint: 't-tool' },
  { key: 'mcp', label: 'MCP servers', short: 'MCP', icon: 'server', tint: 't-notify' },
  { key: 'skills', label: 'Skills', short: 'Skills', icon: 'agent', tint: 't-agent' },
  { key: 'roles', label: 'Agent roles', short: 'Roles', icon: 'person', tint: 't-condition' },
  { key: 'knowledge', label: 'Datasets', short: 'Datasets', icon: 'report', tint: 't-report' },
];
/** Ready is the normal case and gets no badge. */
const STATUS: Record<string, string> = { needs_setup: 'Needs setup', draft: 'Draft', unknown: 'Not checked' };
const MAX_PINS = 20;

/** Picks workspace items (tools, MCP servers, skills, roles, datasets) for the builder to use. */
export function ToolPicker({ picked, onDone, onClose }: { picked: Pin[]; onDone: (pins: Pin[]) => void; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const q = useQuery({ queryKey: ['toolbox'], queryFn: () => api<ToolboxRow[]>('/v1/toolbox') });
  const [sel, setSel] = useState(() => new Map(picked.map((p) => [p.id, p])));
  const [find, setFind] = useState('');
  const [group, setGroup] = useState('');
  const [uploading, setUploading] = useState(false);
  const uploaded = (saved: SavedSkill[]) => setSel((s) => {
    const n = new Map(s);
    for (const k of saved) if (n.size < MAX_PINS) n.set(`asset:${k.id}`, { id: `asset:${k.id}`, name: k.slug, kind: 'skill' });
    return n;
  });
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) {
      d.showModal();
      search.current?.focus();
    }
  }, []);
  const toggle = (r: ToolboxRow) => setSel((s) => {
    const n = new Map(s);
    if (n.has(r.id)) n.delete(r.id);
    else if (n.size < MAX_PINS) n.set(r.id, { id: r.id, name: r.name, kind: r.kind });
    return n;
  });
  const all = q.data ?? [];
  const matches = all.filter((r) => !find || `${r.name} ${r.summary}`.toLowerCase().includes(find.toLowerCase()));
  const shown = GROUPS.map((g) => ({ ...g, list: matches.filter((r) => r.group === g.key) })).filter((g) => g.list.length && (!group || g.key === group));
  const full = sel.size >= MAX_PINS;
  const reset = () => { setFind(''); setGroup(''); search.current?.focus(); };
  return (
    <>
    {/* Beside the picker, not inside it, so closing this dialog does not close the picker. */}
    {uploading ? <SkillUpload onSaved={uploaded} onClose={() => setUploading(false)} /> : null}
    <dialog ref={ref} className="dialog picker" aria-labelledby="pick-title" aria-describedby="pick-help" onClose={onClose}>
      <header className="picker-head">
        <div>
          <h2 id="pick-title">Use these in the workflow</h2>
          <p id="pick-help" className="muted small">The builder looks each one up and uses it where it fits. Nothing is changed or run.</p>
        </div>
        <button type="button" className="ghost picker-x" aria-label="Close" onClick={() => ref.current?.close()}><Icon name="close" size={16} /></button>
      </header>
      <div className="picker-tools">
        <div className="picker-search">
          <Icon name="search" size={16} />
          <input ref={search} type="search" aria-label="Search the toolbox" placeholder="Search by name or description" value={find} onChange={(e) => setFind(e.target.value)} />
        </div>
        {all.length ? (
          <div className="picker-filters" role="group" aria-label="Show">
            {[{ key: '', short: 'All' }, ...GROUPS].map((g) => {
              const count = g.key ? matches.filter((r) => r.group === g.key).length : matches.length;
              return g.key && !all.some((r) => r.group === g.key) ? null : (
                <button key={g.key} type="button" aria-pressed={group === g.key} onClick={() => setGroup(g.key)}>{g.short} <span>{count}</span></button>
              );
            })}
          </div>
        ) : null}
      </div>
      <div className="picker-body">
        {q.isLoading ? <Loading /> : <ErrorNote error={q.error} />}
        {shown.map((g) => (
          <section key={g.key} aria-labelledby={`pick-${g.key}`}>
            <h3 id={`pick-${g.key}`}>{g.label}</h3>
            <ul>
              {g.list.map((r) => (
                <li key={r.id}>
                  <label className="picker-row">
                    <input type="checkbox" checked={sel.has(r.id)} disabled={full && !sel.has(r.id)} onChange={() => toggle(r)} />
                    <span className={`picker-icon ${g.tint}`}><Icon name={g.icon} size={16} /></span>
                    <span className="picker-text">
                      <span className="picker-name">
                        <strong>{r.name}</strong>
                        {STATUS[r.status] ? <Badge tone="warn">{STATUS[r.status]}</Badge> : null}
                      </span>
                      {r.summary ? <span className="picker-summary muted small" title={r.summary}>{r.summary}</span> : null}
                      {r.status_note ? <span className="small tb-note">{r.status_note}</span> : null}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </section>
        ))}
        {q.data && !shown.length ? (
          <div className="picker-empty">
            <strong>{all.length ? 'Nothing matches' : 'The toolbox is empty'}</strong>
            <p className="muted small">{all.length ? 'Try another word, or show every kind.' : 'Upload a skill to use it in this workflow.'}</p>
            {all.length ? <button type="button" onClick={reset}>Clear search and filters</button> : null}
          </div>
        ) : null}
      </div>
      <footer className="picker-foot">
        <button type="button" onClick={() => setUploading(true)}><Icon name="up" size={14} /> Upload skill</button>
        <span className="picker-count small muted" role="status">
          {sel.size ? `${sel.size} of ${MAX_PINS} selected` : `Pick up to ${MAX_PINS}`}
          {sel.size ? <button type="button" className="link" onClick={() => setSel(new Map())}>Clear</button> : null}
        </span>
        <button type="button" onClick={() => ref.current?.close()}>Cancel</button>
        <button type="button" className="primary" disabled={!sel.size && !picked.length} onClick={() => { onDone([...sel.values()]); ref.current?.close(); }}>
          {sel.size ? `Use ${sel.size} ${sel.size === 1 ? 'item' : 'items'}` : picked.length ? 'Remove all' : 'Use items'}
        </button>
      </footer>
    </dialog>
    </>
  );
}
