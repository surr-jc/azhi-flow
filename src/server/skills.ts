import { parse, stringify } from 'yaml';
import { AzhiError, ErrorClass } from '../lib/errors.js';
import { createAsset, listAssets, publishAsset, skillFileProblem, updateAsset, validateAsset, SKILL_FILE_BYTES, SKILL_FILES, type PortableDefinition } from './assets.js';
import type { AppContext } from './context.js';

/**
 * Skills from a person's own machine (a folder with a SKILL.md, as Claude Code and OpenCode keep
 * them, or a single Markdown file) become library skills, and library skills become files in a
 * workflow package under harness/skills/<name>/.
 */
export interface UploadFile { path: string; data: string }
export interface UploadedSkill {
  slug: string;
  name: string;
  description: string;
  files: string[];
  skipped: Array<{ path: string; reason: string }>;
  errors: string[];
  /** A skill of this name is in the library (deleted ones included); saving it needs `replace`. */
  exists: boolean;
  definition: PortableDefinition;
}

const slugOf = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 64).replace(/-+$/, '');
const IGNORED = /(?:^|\/)(?:\.[^/]*|node_modules|__pycache__)(?:\/|$)/;

function readSkill(root: string, main: { path: string; text: string }, others: Array<{ path: string; bytes: Buffer }>): Omit<UploadedSkill, 'exists'> {
  const m = /^﻿?---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(main.text);
  let meta: Record<string, unknown> = {};
  const errors: string[] = [];
  if (m) {
    try {
      meta = (parse(m[1]!) as Record<string, unknown>) ?? {};
    } catch (e) {
      errors.push(`SKILL.md frontmatter is not valid YAML: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  const fileName = main.path.split('/').pop()!;
  const folder = root.split('/').filter(Boolean).pop() ?? (/^skill\.md$/i.test(fileName) ? '' : fileName.replace(/\.(md|markdown)$/i, ''));
  const name = String(meta.name ?? folder).trim();
  const slug = slugOf(name);
  const instructions = main.text.slice(m?.[0].length ?? 0).replace(/^﻿/, '').trim();
  const description = String(meta.description ?? '').trim().slice(0, 2000);
  if (!slug) errors.push('SKILL.md needs a `name` in its frontmatter (or put it in a folder named after the skill)');
  if (Buffer.byteLength(main.text) > SKILL_FILE_BYTES) errors.push(`SKILL.md is larger than ${SKILL_FILE_BYTES / 1024 / 1024} MB`);
  const secret = skillFileProblem('main.md', main.text);
  if (secret === 'contains something that looks like a secret') errors.push(`SKILL.md ${secret}; remove it and upload again`);

  const files: Record<string, string> = {};
  const skipped: UploadedSkill['skipped'] = [];
  for (const f of others) {
    const rel = f.path.slice(root.length);
    if (IGNORED.test(rel)) continue;
    const text = f.bytes.toString('utf8');
    const problem = Object.keys(files).length >= SKILL_FILES ? `more than ${SKILL_FILES} files` : skillFileProblem(rel, text);
    if (problem) skipped.push({ path: rel, reason: problem });
    else files[rel] = text;
  }
  const definition: PortableDefinition = {
    description,
    instructions,
    ...(typeof meta.license === 'string' ? { license: meta.license } : {}),
    ...(Object.keys(files).length ? { files } : {}),
    provenance: { source: 'upload' },
  };
  if (slug && !errors.length) errors.push(...validateAsset('skill', slug, definition));
  return { slug, name: name || slug, description, files: Object.keys(files).sort(), skipped, errors, definition };
}

/** The skills in an upload: one per SKILL.md found (a whole skills folder works), or the single Markdown file chosen. */
export function parseSkillUpload(upload: UploadFile[]): Array<Omit<UploadedSkill, 'exists'>> {
  const files = upload.map((f) => ({ path: f.path.replace(/\\/g, '/').replace(/^\/+/, ''), bytes: Buffer.from(f.data, 'base64') }));
  // The chosen folder itself may be hidden (.claude); only what lies under it is filtered.
  let mains = files.filter((f) => /(?:^|\/)SKILL\.md$/i.test(f.path) && !IGNORED.test(f.path.replace(/^[^/]*\//, '')));
  if (!mains.length && files.length === 1 && /\.(md|markdown)$/i.test(files[0]!.path)) mains = files;
  if (!mains.length) throw new AzhiError(ErrorClass.invalidInput, 'no SKILL.md found; choose a skill folder that holds one, or a single Markdown file');
  const roots = mains.map((f) => f.path.slice(0, f.path.lastIndexOf('/') + 1));
  const skills = mains.map((main, i) => {
    const root = roots[i]!;
    // A file belongs to the closest SKILL.md above it.
    const others = files.filter((f) => f !== main && f.path.startsWith(root) && !roots.some((r) => r.length > root.length && f.path.startsWith(r)));
    return readSkill(root, { path: main.path, text: main.bytes.toString('utf8') }, others);
  });
  const seen = new Set<string>();
  for (const s of skills) {
    if (seen.has(s.slug)) s.errors.push(`two skills in this upload are named '${s.slug}'`);
    seen.add(s.slug);
  }
  return skills;
}

export async function previewSkills(ctx: AppContext, workspaceId: string, upload: UploadFile[]): Promise<UploadedSkill[]> {
  const existing = new Set((await listAssets(ctx, workspaceId, 'skill')).map((a: any) => a.slug as string));
  return parseSkillUpload(upload).map((s) => ({ ...s, exists: existing.has(s.slug) }));
}

/** Adds the uploaded skills to the library, published. An existing name gets a new version only with `replace`. */
export async function saveSkills(ctx: AppContext, workspaceId: string, upload: UploadFile[], replace: boolean, actor: string) {
  const skills = await previewSkills(ctx, workspaceId, upload);
  const bad = skills.flatMap((s) => s.errors.map((e) => `${s.name}: ${e}`));
  if (bad.length) throw new AzhiError(ErrorClass.invalidInput, bad.join('; '));
  const taken = skills.filter((s) => s.exists).map((s) => s.slug);
  if (taken.length && !replace) throw new AzhiError(ErrorClass.invalidInput, `already in the toolbox: ${taken.join(', ')}; choose to replace to add a new version`);
  const saved: Array<{ id: string; slug: string; version: number }> = [];
  for (const s of skills) {
    const old = (await listAssets(ctx, workspaceId, 'skill')).find((a: any) => a.slug === s.slug);
    const input = { name: s.name.slice(0, 120), description: s.description, definition: s.definition };
    // A deleted skill is only archived and keeps its name, so uploading it again brings it back.
    if (old?.status === 'archived') await ctx.pool.query(`UPDATE portable_assets SET status='draft' WHERE workspace_id=$1 AND id=$2`, [workspaceId, old.id]);
    const asset = old ? await updateAsset(ctx, workspaceId, old.id, input, actor) : await createAsset(ctx, workspaceId, { kind: 'skill', slug: s.slug, ...input }, actor);
    const published = await publishAsset(ctx, workspaceId, asset!.id, actor);
    saved.push({ id: published!.id, slug: s.slug, version: published!.current_version });
  }
  return saved;
}

async function publishedSkill(ctx: AppContext, workspaceId: string, slug: string) {
  const a = (await listAssets(ctx, workspaceId, 'skill')).find((x: any) => x.slug === slug);
  if (!a || a.status !== 'published') throw new Error(`no published skill '${slug}' in the library; see library_skills in workspace_overview`);
  return a as { slug: string; name: string; description: string; definition: Record<string, any> };
}

/** The package files of one published library skill. */
export async function skillPackageFiles(ctx: AppContext, workspaceId: string, slug: string): Promise<Record<string, string>> {
  const a = await publishedSkill(ctx, workspaceId, slug);
  const d = a.definition;
  const meta = { name: a.slug, description: String(d.description || a.description || a.name), ...(d.license ? { license: String(d.license) } : {}) };
  const folder = `harness/skills/${a.slug}`;
  return {
    [`${folder}/SKILL.md`]: `---\n${stringify(meta).trim()}\n---\n\n${String(d.instructions).trim()}\n`,
    ...Object.fromEntries(Object.entries((d.files ?? {}) as Record<string, string>).map(([p, t]) => [`${folder}/${p}`, t])),
  };
}
