import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { LogoTraceLoader } from './components/LogoTraceLoader.js';
import { Popup } from './components/Popup.js';
import { Icon } from './icons.js';
import type { JsonSchema } from './api.js';
import { Link } from './router.js';

export const when = (t: string | null | undefined) => (t ? new Date(t).toLocaleString() : '—');
export const num = (n: number | null | undefined) => (n === null || n === undefined ? 'unknown' : Number(n).toLocaleString());

export function ago(t: string | null | undefined): string {
  if (!t) return '—';
  const s = Math.round((Date.now() - new Date(t).getTime()) / 1000);
  const future = s < 0;
  const a = Math.abs(s);
  const v = a < 60 ? `${a}s` : a < 3600 ? `${Math.round(a / 60)}m` : a < 86400 ? `${Math.round(a / 3600)}h` : `${Math.round(a / 86400)}d`;
  return future ? `in ${v}` : `${v} ago`;
}

export function money(amount: number | null | undefined, currency = 'USD', complete = true) {
  if (amount === null || amount === undefined) return 'unknown';
  const sign = currency === 'USD' ? '$' : `${currency} `;
  // Money always shows 2 decimals; a non-zero amount under a cent says so instead of rounding to zero.
  if (amount > 0 && amount < 0.01) return `${complete ? '' : '≥ '}< ${sign}0.01`;
  return `${complete ? '' : '≥ '}${sign}${amount.toFixed(2)}`;
}

export const Badge = ({ children, tone }: { children: ReactNode; tone?: string }) => <span className={`badge ${tone ?? ''}`}>{children}</span>;

const STATE_TONE: Record<string, string> = {
  succeeded: 'ok', failed: 'bad', delivery_failed: 'bad', expired: 'bad', waiting: 'warn', cancelling: 'warn', cancelled: 'idle', running: 'run', queued: 'run',
};
export const StateBadge = ({ state }: { state: string }) => <Badge tone={`s ${STATE_TONE[state] ?? 'idle'} s-${state}`}>{state.replaceAll('_', ' ')}</Badge>;
export const stateTone = (state: string) => STATE_TONE[state] ?? 'idle';

export function Table({ head, children, empty, hint, action }: { head: ReactNode[]; children: ReactNode[]; empty?: string; hint?: ReactNode; action?: ReactNode }) {
  if (!children.length && empty) return <div className="empty"><p className="empty-title">{empty}</p>{hint ? <p className="muted">{hint}</p> : null}{action}</div>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>{head.map((h, i) => <th key={i}>{h}</th>)}</tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </div>
  );
}

export function Panel({ title, action, children }: { title?: ReactNode; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="panel">
      {title || action ? (
        <header className="panel-head">
          {title ? <h2>{title}</h2> : <span />}
          {action}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function PageHead({ title, sub, actions }: { title: ReactNode; sub?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="page-head">
      <div>
        <h1>{title}</h1>
        {sub ? <div className="muted sub">{sub}</div> : null}
      </div>
      {actions ? <div className="actions">{actions}</div> : null}
    </div>
  );
}

export function Stat({ label, value, hint, tone, to }: { label: string; value: ReactNode; hint?: ReactNode; tone?: string; to?: string }) {
  const body = (
    <>
      <span className="stat-label">{label}</span>
      <span className={`stat-value ${tone ?? ''}`}>{value}</span>
      {hint ? <span className="stat-hint">{hint}</span> : null}
    </>
  );
  return to ? <Link to={to} className="stat">{body}</Link> : <div className="stat">{body}</div>;
}

/**
 * Nothing under 100ms (it would only flicker); after that the logo traces until the content replaces it.
 * `page` fills a whole view, `section` a panel or list, `inline` sits in a line of text or a table cell.
 */
export function Loading({ variant = 'section', label }: { variant?: 'page' | 'section' | 'inline'; label?: string }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setShown(true), 100);
    return () => window.clearTimeout(t);
  }, []);
  if (!shown) return null;
  if (variant === 'page') return <div className="page-loading"><LogoTraceLoader size={56} /></div>;
  if (variant === 'inline') return <span className="inline-loading"><LogoTraceLoader size={16} ariaLabel={label ?? 'Loading'} />{label ? <span>{label}</span> : null}</span>;
  return <div className="section-loading"><LogoTraceLoader size={32} ariaLabel={label ?? 'Loading'} /></div>;
}

/** The error text plus a one-click copy of the details, for pasting into a support request. */
export function ErrorNote({ error }: { error: unknown }) {
  const [copied, setCopied] = useState(false);
  if (!error) return null;
  const message = (error as Error).message;
  const copy = () => navigator.clipboard?.writeText(message).then(() => setCopied(true), () => undefined);
  return (
    <div className="error" role="alert">
      {message}
      <button type="button" className="link copy-details" onClick={copy}>{copied ? 'Copied' : 'Copy error details'}</button>
    </div>
  );
}

export interface ConfirmOptions { title: string; text?: ReactNode; confirm: string }

/** A confirmation that names what is affected: `const [ask, dialog] = useConfirm(); … (await ask({...})) && go()`. Render `dialog` once. Cancel has focus first and Escape cancels. */
export function useConfirm() {
  const [open, setOpen] = useState<ConfirmOptions | null>(null);
  const done = useRef<((yes: boolean) => void) | null>(null);
  const ask = useCallback((o: ConfirmOptions) => new Promise<boolean>((resolve) => { done.current = resolve; setOpen(o); }), []);
  const close = (yes: boolean) => { done.current?.(yes); done.current = null; setOpen(null); };
  const dialog = open ? (
    <Popup title={open.title} size="narrow" initialFocus="[data-cancel]" onClose={() => close(false)}
      footer={<><button type="button" data-cancel onClick={() => close(false)}>Cancel</button><button type="button" className="danger solid" onClick={() => close(true)}>{open.confirm}</button></>}>
      {open.text ? <p className="confirm-text">{open.text}</p> : null}
    </Popup>
  ) : null;
  return [ask, dialog] as const;
}

export function Json({ value }: { value: unknown }) {
  if (value === undefined) return <span className="muted">—</span>;
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return <pre className="json">{text}</pre>;
}

export const RunLink = ({ id }: { id: string }) => <Link to={`/ui/runs/${encodeURIComponent(id)}`} className="mono">{id}</Link>;

// ---- a form built from a JSON schema (workflow inputs, approval decisions) ---------------------

const typeOf = (s: JsonSchema) => (Array.isArray(s.type) ? s.type.find((t) => t !== 'null') : s.type) ?? (s.enum ? 'string' : s.properties ? 'object' : 'string');

/** Turns the form's text values into JSON for the schema; throws with a readable message. */
export function formValues(schema: JsonSchema | null | undefined, raw: Record<string, string | boolean>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, prop] of Object.entries(schema?.properties ?? {})) {
    const v = raw[name];
    const t = typeOf(prop);
    // What an untouched checkbox shows is what is sent: its default, or no for a required one.
    if (v === undefined && t === 'boolean') {
      if (typeof prop.default === 'boolean') out[name] = prop.default;
      else if (schema?.required?.includes(name)) out[name] = false;
      continue;
    }
    if (v === undefined || v === '') continue;
    if (t === 'boolean') out[name] = Boolean(v);
    else if (t === 'number' || t === 'integer') {
      const n = Number(v);
      if (Number.isNaN(n)) throw new Error(`${name} must be a number`);
      out[name] = n;
    } else if (t === 'array' && typeOf(prop.items ?? {}) === 'string') out[name] = String(v).split(',').map((x) => x.trim()).filter(Boolean);
    else if (t === 'object' || t === 'array') {
      try {
        out[name] = JSON.parse(String(v));
      } catch {
        throw new Error(`${name} must be JSON`);
      }
    } else out[name] = v;
  }
  return out;
}

/** Inputs are saved with the run and read whole by its steps, so an attached file is kept small. */
export const MAX_INPUT_FILE_BYTES = 200 * 1024;

/** The file as an input value. Throws rather than cut or guess: a step must never get part of a file. */
export async function readTextFile(file: File): Promise<string> {
  if (file.size > MAX_INPUT_FILE_BYTES) throw new Error(`${file.name} is ${Math.ceil(file.size / 1024)} KB; the limit is ${MAX_INPUT_FILE_BYTES / 1024} KB`);
  const bytes = new Uint8Array(await file.arrayBuffer());
  // Windows tools often write UTF-16 with a byte order mark.
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  let text: string;
  try {
    text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file.name} is not a text file`);
  }
  if (text.includes('\0')) throw new Error(`${file.name} is not a text file`);
  if (!text) throw new Error(`${file.name} is empty`);
  return text;
}

/** A field that can take its value from a file; the file's name stands in for the text until removed. */
function FileInput({ id, label, onText, children }: { id: string; label: string; onText: (text: string) => void; children: ReactNode }) {
  const [file, setFile] = useState<{ name: string; size: number }>();
  const [error, setError] = useState<string>();
  const pick = async (f: File) => {
    setError(undefined);
    try {
      onText(await readTextFile(f));
      setFile({ name: f.name, size: f.size });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      {file ? (
        <div className="attach-chip file-value">
          <span className="attach-name" id={id} title={file.name}>{file.name}</span>
          <span className="muted small">{Math.ceil(file.size / 1024)} KB</span>
          <button type="button" className="icon-btn" aria-label={`Remove ${file.name}`} onClick={() => { setFile(undefined); onText(''); }}><Icon name="close" size={12} /></button>
        </div>
      ) : (
        <div className="file-field">
          {children}
          <label className="button">
            Attach file
            <input type="file" className="visually-hidden" aria-label={`Attach a file for ${label}`} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) void pick(f); }} />
          </label>
        </div>
      )}
      {error ? <span className="error" role="alert">{error}</span> : null}
    </>
  );
}

/** `files` lets a text or JSON field that declares `contentMediaType` be filled from an attached file. */
export function SchemaFields({ schema, values, onChange, idPrefix = 'f', files = false }: { schema: JsonSchema | null | undefined; values: Record<string, string | boolean>; onChange: (v: Record<string, string | boolean>) => void; idPrefix?: string; files?: boolean }) {
  const props = Object.entries(schema?.properties ?? {});
  // A file is read asynchronously, so a change merges into the values as they are by then.
  const latest = useRef(values);
  latest.current = values;
  const set = (k: string, v: string | boolean) => onChange((latest.current = { ...latest.current, [k]: v }));
  if (!props.length) return <p className="muted">This takes no inputs.</p>;
  return (
    <div className="fields">
      {props.map(([name, p]) => {
        const t = typeOf(p);
        const required = schema?.required?.includes(name);
        const id = `${idPrefix}-${name}`;
        const label = (
          <label htmlFor={id}>
            {p.title ?? name}
            {required ? <span className="req"> *</span> : null}
          </label>
        );
        let input: ReactNode;
        if (p.enum) {
          input = (
            <select id={id} value={String(values[name] ?? '')} onChange={(e) => set(name, e.target.value)}>
              <option value="">—</option>
              {p.enum.map((o) => <option key={String(o)} value={String(o)}>{String(o)}</option>)}
            </select>
          );
        } else if (t === 'boolean') {
          input = <input id={id} type="checkbox" checked={Boolean(values[name] ?? p.default === true)} onChange={(e) => set(name, e.target.checked)} />;
        } else if (t === 'object' || (t === 'array' && typeOf(p.items ?? {}) !== 'string')) {
          input = <textarea id={id} rows={3} className="mono" placeholder="JSON" value={String(values[name] ?? '')} onChange={(e) => set(name, e.target.value)} />;
        } else {
          input = (
            <input
              id={id}
              type={t === 'number' || t === 'integer' ? 'number' : 'text'}
              placeholder={t === 'array' ? 'comma separated' : p.default !== undefined ? String(p.default) : ''}
              value={String(values[name] ?? '')}
              onChange={(e) => set(name, e.target.value)}
              required={required}
            />
          );
        }
        if (files && p.contentMediaType && !p.enum && (t === 'string' || t === 'object' || (t === 'array' && typeOf(p.items ?? {}) !== 'string'))) {
          input = <FileInput id={id} label={p.title ?? name} onText={(text) => set(name, text)}>{input}</FileInput>;
        }
        return (
          <div className={`field ${t === 'boolean' ? 'inline' : ''}`} key={name}>
            {label}
            {input}
            {p.description ? <span className="hint">{p.description}</span> : null}
          </div>
        );
      })}
    </div>
  );
}

export function useToggle(initial = false) {
  const [on, set] = useState(initial);
  return [on, () => set((x) => !x), set] as const;
}
