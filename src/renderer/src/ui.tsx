import type { ReactNode } from 'react';
import type { RunRow, RunState } from '../../core/types';

// ---------------------------------------------------------------- icone

const paths: Record<string, ReactNode> = {
  hand: <path d="M8 13V5.5a1.5 1.5 0 0 1 3 0V11m0-6.5v-1a1.5 1.5 0 0 1 3 0V11m0-5.5a1.5 1.5 0 0 1 3 0V12m0-3.5a1.5 1.5 0 0 1 3 0V15a7 7 0 0 1-7 7h-1.2a7 7 0 0 1-5.6-2.8L3.6 15a1.6 1.6 0 0 1 2.5-2L8 15" />,
  clock: <><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></>,
  alert: <><path d="M12 3 2.5 20h19L12 3Z" /><path d="M12 10v4m0 3v.01" /></>,
  check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
  play: <path d="M7 5v14l12-7L7 5Z" />,
  pause: <path d="M8 5v14M16 5v14" />,
  stop: <rect x="6" y="6" width="12" height="12" rx="1.5" />,
  dots: <path d="M6 12h.01M12 12h.01M18 12h.01" />,
  lock: <><rect x="5" y="11" width="14" height="9" rx="2" /><path d="M8 11V8a4 4 0 0 1 8 0v3" /></>,
  eye: <><path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" /><circle cx="12" cy="12" r="2.5" /></>,
  plus: <path d="M12 5v14M5 12h14" />,
  link: <path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3A4 4 0 0 0 11 18.7l1-1" />,
  file: <><path d="M6 3h8l4 4v14H6V3Z" /><path d="M14 3v4h4" /></>,
  gear: <><circle cx="12" cy="12" r="3" /><path d="M12 2v3m0 14v3M2 12h3m14 0h3M4.9 4.9l2.1 2.1m10 10 2.1 2.1M4.9 19.1 7 17m10-10 2.1-2.1" /></>,
  net: <><circle cx="6" cy="12" r="2.5" /><circle cx="18" cy="6" r="2.5" /><circle cx="18" cy="18" r="2.5" /><path d="m8.2 10.9 7.6-3.8M8.2 13.1l7.6 3.8" /></>,
  grid: <><rect x="4" y="4" width="6" height="6" rx="1" /><rect x="14" y="4" width="6" height="6" rx="1" /><rect x="4" y="14" width="6" height="6" rx="1" /><rect x="14" y="14" width="6" height="6" rx="1" /></>,
  list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
  doc: <><path d="M6 3h12v18H6V3Z" /><path d="M9 8h6M9 12h6M9 16h4" /></>,
  search: <><circle cx="11" cy="11" r="6" /><path d="m20 20-4.5-4.5" /></>,
  x: <path d="M6 6l12 12M18 6 6 18" />,
  arrow: <path d="M5 12h14m-5-5 5 5-5 5" />,
  tool: <path d="M14.5 6.5a4 4 0 0 0-5.3 5.3L3.5 17.5l3 3 5.7-5.7a4 4 0 0 0 5.3-5.3L15 12l-3-3 2.5-2.5Z" />,
  user: <><circle cx="12" cy="8" r="4" /><path d="M4 20a8 8 0 0 1 16 0" /></>,
};

export function Icon({ name, size = 16 }: { name: keyof typeof paths | string; size?: number }) {
  return (
    <svg className="icon" width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {paths[name]}
    </svg>
  );
}

// ---------------------------------------------------------------- stati

export const STATE_META: Record<RunState, { label: string; tone: 'neutral' | 'active' | 'red' | 'grey' | 'green'; icon: string }> = {
  queued: { label: 'In coda', tone: 'neutral', icon: 'dots' },
  running: { label: 'In corso', tone: 'active', icon: 'play' },
  waiting_user: { label: 'Aspetta te', tone: 'red', icon: 'hand' },
  quota_exhausted: { label: 'Quota esaurita', tone: 'red', icon: 'clock' },
  error: { label: 'Errore bloccante', tone: 'red', icon: 'alert' },
  interrupted: { label: 'Interrotta', tone: 'grey', icon: 'pause' },
  completed: { label: 'Completata', tone: 'green', icon: 'check' },
};

export function stateLabel(run: RunRow, mine: boolean): string {
  if (run.state === 'waiting_user' && !mine) return 'Aspetta un intervento';
  if (run.state === 'interrupted') {
    const reason = run.state_detail ? JSON.parse(run.state_detail).reason : null;
    return reason === 'user' ? (mine ? 'Interrotta da te' : 'Interrotta') : reason ? 'Interrotta alla chiusura dell\'app' : 'Interrotta';
  }
  return STATE_META[run.state].label;
}

export function StateChip({ run, mine }: { run: RunRow; mine: boolean }) {
  const m = STATE_META[run.state];
  return (
    <span className={`chip tone-${m.tone}`}>
      <Icon name={m.icon} size={13} />
      {stateLabel(run, mine)}
    </span>
  );
}

export function StateDot({ state }: { state: RunState }) {
  const m = STATE_META[state];
  return (
    <span className={`state-dot tone-${m.tone}`} title={m.label}>
      <Icon name={m.icon} size={13} />
    </span>
  );
}

// ---------------------------------------------------------------- formati

export function timeAgo(ms: number | null | undefined, now = Date.now()): string {
  if (!ms) return 'mai';
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return 'adesso';
  if (s < 60) return `${s} s fa`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min fa`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h fa`;
  return new Date(ms).toLocaleDateString('it-IT', { day: 'numeric', month: 'short' });
}

export const clock = (ms: number) => new Date(ms).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });

export function resetTime(epochSeconds: number | null | undefined): string {
  if (!epochSeconds) return 'orario non noto';
  const d = new Date(epochSeconds * 1000);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay ? `alle ${clock(d.getTime())}` : d.toLocaleString('it-IT', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

export const usd = (n: number) => (n > 0 && n < 0.01 ? `${n.toFixed(4)} $` : `${n.toFixed(2)} $`);
export const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)} M` : n >= 1000 ? `${Math.round(n / 1000)} k` : String(n));
export const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1000 ? `${Math.round(n / 1000)} kB` : `${n} B`);

export const ENGINE_LABEL: Record<string, string> = { 'claude-code': 'Claude Code', codex: 'Codex', fake: 'Motore finto' };
export const WINDOW_LABEL: Record<string, string> = { five_hour: '5 ore', seven_day: '7 giorni', primary: 'principale', secondary: 'secondaria' };

// ---------------------------------------------------------------- componenti di base

export function Button({ children, onClick, kind = 'default', icon, disabled, title, small }: {
  children?: ReactNode; onClick?: () => void; kind?: 'default' | 'primary' | 'danger' | 'ghost'; icon?: string; disabled?: boolean; title?: string; small?: boolean;
}) {
  return (
    <button type="button" className={`btn btn-${kind}${small ? ' btn-small' : ''}`} onClick={onClick} disabled={disabled} title={title}>
      {icon && <Icon name={icon} size={small ? 13 : 15} />}
      {children}
    </button>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Meter({ value, tone = 'active', label }: { value: number; tone?: string; label?: string }) {
  const pct = Math.max(0, Math.min(100, value));
  return (
    <div className="meter" role="meter" aria-valuenow={Math.round(pct)} aria-valuemin={0} aria-valuemax={100} aria-label={label}>
      <div className={`meter-fill tone-${tone}`} style={{ width: `${pct}%` }} />
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <strong>{title}</strong>
      {children && <p>{children}</p>}
    </div>
  );
}

// ---------------------------------------------------------------- Markdown essenziale

/**
 * Visualizzatore di Markdown ridotto e sicuro: produce solo elementi React, non interpreta HTML.
 * I report arrivano anche dall'altro computer e vanno trattati come dati.
 */
export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^```/.test(line)) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      blocks.push(<pre key={key++}><code>{buf.join('\n')}</code></pre>);
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(4, line.match(/^#+/)![0].length);
      const content = inline(line.replace(/^#+\s*/, ''));
      blocks.push(level === 1 ? <h1 key={key++}>{content}</h1> : level === 2 ? <h2 key={key++}>{content}</h2> : level === 3 ? <h3 key={key++}>{content}</h3> : <h4 key={key++}>{content}</h4>);
      i++;
    } else if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const items: ReactNode[] = [];
      while (i < lines.length && /^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) items.push(<li key={items.length}>{inline(lines[i++].replace(/^\s*([-*+]|\d+[.)])\s+/, ''))}</li>);
      blocks.push(ordered ? <ol key={key++}>{items}</ol> : <ul key={key++}>{items}</ul>);
    } else if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        const cells = lines[i++].trim().slice(1, -1).split('|').map((c) => c.trim());
        if (!cells.every((c) => /^:?-{2,}:?$/.test(c))) rows.push(cells);
      }
      blocks.push(
        <div className="md-table" key={key++}>
          <table>
            <thead><tr>{rows[0]?.map((c, j) => <th key={j}>{inline(c)}</th>)}</tr></thead>
            <tbody>{rows.slice(1).map((r, j) => <tr key={j}>{r.map((c, k) => <td key={k}>{inline(c)}</td>)}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (/^>\s?/.test(line)) {
      const buf: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^>\s?/, ''));
      blocks.push(<blockquote key={key++}>{inline(buf.join(' '))}</blockquote>);
    } else if (!line.trim()) {
      i++;
    } else {
      const buf: string[] = [];
      while (i < lines.length && lines[i].trim() && !/^(```|#{1,6}\s|>\s?|\s*([-*+]|\d+[.)])\s+|\s*\|.*\|\s*$)/.test(lines[i])) buf.push(lines[i++]);
      blocks.push(<p key={key++}>{inline(buf.join('\n'))}</p>);
    }
  }
  return <div className="md">{blocks}</div>;
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*\s][^*]*\*)|(\[[^\]]+\]\((https?:\/\/[^)\s]+)\))|(https?:\/\/[^\s<>)]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const t = m[0];
    if (m[1]) out.push(<code key={k++}>{t.slice(1, -1)}</code>);
    else if (m[2]) out.push(<strong key={k++}>{t.slice(2, -2)}</strong>);
    else if (m[3]) out.push(<em key={k++}>{t.slice(1, -1)}</em>);
    else if (m[4]) out.push(<a key={k++} href={m[5]} target="_blank" rel="noreferrer">{t.slice(1, t.indexOf(']'))}</a>);
    else out.push(<a key={k++} href={t} target="_blank" rel="noreferrer">{t}</a>);
    last = m.index + t.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}
