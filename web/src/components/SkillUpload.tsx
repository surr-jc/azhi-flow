import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import { api } from '../api';
import { Badge, ErrorNote, Loading } from '../ui';

/**
 * Adds skills from this computer to the toolbox: a skill folder (or a folder of several) with a
 * SKILL.md each, or one Markdown file. The server shows what it would store before anything is saved.
 */
export interface SavedSkill { id: string; slug: string; version: number }
interface Preview { slug: string; name: string; description: string; files: string[]; skipped: Array<{ path: string; reason: string }>; errors: string[]; exists: boolean }
interface Sent { path: string; data: string }

/** Anything larger is over the server's per-file limit, so it stays on this computer. */
const MAX_BYTES = 2 * 1024 * 1024;

function toBase64(f: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1] ?? '');
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });
}

export function SkillUpload({ onSaved, onClose }: { onSaved?: (saved: SavedSkill[]) => void; onClose: () => void }) {
  const qc = useQueryClient();
  const ref = useRef<HTMLDialogElement>(null);
  const folder = useRef<HTMLInputElement>(null);
  const file = useRef<HTMLInputElement>(null);
  const [replace, setReplace] = useState(false);
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
  }, []);
  const read = useMutation({
    mutationFn: async (chosen: File[]) => {
      const path = (f: File) => f.webkitRelativePath || f.name;
      // Hidden files and installed packages inside the chosen folder are never part of a skill.
      const wanted = chosen.filter((f) => !/(?:^|\/)(?:\.[^/]*|node_modules|__pycache__)(?:\/|$)/.test(path(f).replace(/^[^/]*\//, '')));
      const big = wanted.filter((f) => f.size > MAX_BYTES).map(path);
      const files: Sent[] = await Promise.all(wanted.filter((f) => f.size <= MAX_BYTES).map(async (f) => ({ path: path(f), data: await toBase64(f) })));
      if (!files.length) throw new Error('Nothing to upload: choose a folder that holds a SKILL.md.');
      if (files.length > 500) throw new Error('That folder has more than 500 files. Choose the skill folder itself.');
      const r = await api<{ skills: Preview[] }>('/v1/skills/upload', { method: 'POST', body: { files, dry_run: true } });
      return { files, big, skills: r.skills };
    },
  });
  const save = useMutation({
    mutationFn: () => api<{ saved: SavedSkill[] }>('/v1/skills/upload', { method: 'POST', body: { files: read.data!.files, replace } }),
    onSuccess: async (r) => {
      await Promise.all([qc.invalidateQueries({ queryKey: ['toolbox'] }), qc.invalidateQueries({ queryKey: ['portable-assets'] })]);
      onSaved?.(r.saved);
      ref.current?.close();
    },
  });
  const choose = (e: ChangeEvent<HTMLInputElement>) => {
    const chosen = [...(e.target.files ?? [])];
    e.target.value = '';
    if (!chosen.length) return;
    setReplace(false);
    save.reset();
    read.mutate(chosen);
  };
  const skills = read.data?.skills ?? [];
  const bad = skills.some((s) => s.errors.length);
  const taken = skills.some((s) => s.exists);
  return (
    <dialog ref={ref} className="dialog" aria-labelledby="skill-up-title" onClose={onClose}>
      <h2 id="skill-up-title">Upload a skill</h2>
      <p className="muted small">Choose a skill folder with a SKILL.md (for example one under <code>.claude/skills</code>), a folder of several, or a single Markdown file. Text files only; agents read them and do not run scripts.</p>
      <input ref={folder} type="file" hidden multiple onChange={choose} {...{ webkitdirectory: '' }} />
      <input ref={file} type="file" hidden accept=".md,.markdown" onChange={choose} />
      <div className="row">
        <button type="button" onClick={() => folder.current?.click()}>Choose folder</button>
        <button type="button" onClick={() => file.current?.click()}>Choose file</button>
      </div>
      {read.isPending ? <Loading /> : null}
      <ErrorNote error={read.error ?? save.error} />
      {skills.length ? (
        <ul className="dialog-list pick-list">
          {skills.map((s, i) => (
            <li key={`${s.slug}:${i}`} className="draft-card">
              <div>
                <strong className="mono">{s.slug || s.name}</strong> {s.exists ? <Badge tone="warn">already in the toolbox</Badge> : null}
                <div className="small">{s.description || <span className="muted">No description. Add one to SKILL.md so agents know when to use it.</span>}</div>
                <div className="muted small">SKILL.md{s.files.length ? ` and ${s.files.length} more: ${s.files.join(', ')}` : ''}</div>
                {s.skipped.length ? <div className="small tb-note">Left out: {s.skipped.map((x) => `${x.path} (${x.reason})`).join(', ')}</div> : null}
                {s.errors.map((e) => <div key={e} className="error">{e}</div>)}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {read.data?.big.length ? <p className="small tb-note">Left out as too large: {read.data.big.join(', ')}</p> : null}
      {taken ? <label className="pick-row"><input type="checkbox" checked={replace} onChange={(e) => setReplace(e.target.checked)} /><span>Save as a new version of the skills already in the toolbox</span></label> : null}
      <div className="row dialog-actions">
        <button type="button" onClick={() => ref.current?.close()}>Cancel</button>
        <button type="button" className="primary" disabled={!skills.length || bad || (taken && !replace) || save.isPending || read.isPending} onClick={() => save.mutate()}>{save.isPending ? 'Adding…' : 'Add to toolbox'}</button>
      </div>
    </dialog>
  );
}
