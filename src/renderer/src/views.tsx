import { Background, Controls, Handle, Position, ReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { useMemo, useState } from 'react';
import type { Snapshot } from '../../core/api';
import type { InterventionRow, RunRow } from '../../core/types';
import { api } from './api';
import type { Selection } from './App';
import { Button, ENGINE_LABEL, Empty, Icon, STATE_META, StateChip, StateDot, resetTime, stateLabel, timeAgo, usd } from './ui';

const ownerName = (snap: Snapshot, deviceId: string) => (deviceId === snap.me.deviceId ? snap.me.name : snap.peer?.name ?? 'altra persona');

// ---------------------------------------------------------------- elenco delle esecuzioni

export function RunList({ snap, runs, mine, selection, onSelect, emptyHint }: {
  snap: Snapshot; runs: RunRow[]; mine: boolean; selection: Selection; onSelect: (s: Selection) => void; emptyHint: string;
}) {
  if (runs.length === 0) return <Empty title="Niente da mostrare">{emptyHint}</Empty>;
  return (
    <div className="run-list">
      <div className="run-row run-head">
        <span>Stato</span><span>Obiettivo, motore e modello</span><span>Credenziale</span><span>Ultima attività</span>
      </div>
      {runs.map((r) => {
        const active = selection?.kind === 'run' && selection.runId === r.run_id && selection.deviceId === r.device_id;
        return (
          <button type="button" key={r.run_id} className={`run-row tone-${STATE_META[r.state].tone}${active ? ' is-selected' : ''}`}
            onClick={() => onSelect({ kind: 'run', deviceId: r.device_id, runId: r.run_id })}>
            <StateChip run={r} mine={mine} />
            <span className="run-main">
              <span className="run-title">
                {r.private ? <span title="Privata: esclusa dalla sincronizzazione"><Icon name="lock" size={13} /></span> : null}
                {r.source_result ? <span title="Nata da «Usa nel mio agente»"><Icon name="link" size={13} /></span> : null}
                <span>{r.title}</span>
              </span>
              <span className="mono">{ENGINE_LABEL[r.engine] ?? r.engine} · {r.model}{r.branch ? ` · ${r.branch}@${r.commit_sha ?? '—'}` : ''}</span>
            </span>
            <span><span className={`pill ${r.billing === 'api' ? 'pill-api' : ''}`}>{r.billing === 'api' ? `API · ${usd(r.cost_usd)}` : 'Abbonamento'}</span></span>
            <span className="muted">{timeAgo(r.last_activity_at)}</span>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- canvas in sola visualizzazione

type RunNodeData = { run: RunRow; owner: string; mine: boolean; selected: boolean };

function RunNode({ data }: NodeProps<Node<RunNodeData>>) {
  const { run, owner, mine, selected } = data;
  const detail = run.state_detail ? JSON.parse(run.state_detail) : null;
  return (
    <div className={`flow-node tone-${STATE_META[run.state].tone}${selected ? ' is-selected' : ''}`}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="flow-node-top">
        <span className="flow-owner"><Icon name="user" size={12} /> {owner}{mine ? '' : ' · sola lettura'}</span>
        <StateDot state={run.state} />
      </div>
      <strong>{run.title}</strong>
      <div className="flow-meta mono">{ENGINE_LABEL[run.engine] ?? run.engine} · {run.model} · {run.billing === 'api' ? 'API' : 'abbonamento'}</div>
      <div className="flow-state">
        {stateLabel(run, mine)}
        {run.state === 'quota_exhausted' && ` · azzera ${resetTime(detail?.resetsAt)}`}
        {run.state === 'error' && detail?.message ? ` · ${String(detail.message).slice(0, 60)}` : ''}
      </div>
      <div className="flow-foot muted">ultima attività {timeAgo(run.last_activity_at)}</div>
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
}

const nodeTypes = { run: RunNode };

/** I nodi nascono dalle esecuzioni, i collegamenti da «Usa nel mio agente». Nessuna modifica manuale. */
export function CanvasView({ snap, selection, onSelect }: { snap: Snapshot; selection: Selection; onSelect: (s: Selection) => void }) {
  const { nodes, edges } = useMemo(() => {
    const byOwner = new Map<string, RunRow[]>();
    for (const r of [...snap.runs].sort((a, b) => a.created_at - b.created_at)) {
      const list = byOwner.get(r.device_id) ?? [];
      list.push(r);
      byOwner.set(r.device_id, list);
    }
    const owners = [snap.peer?.deviceId, snap.me.deviceId].filter((d): d is string => !!d && byOwner.has(d));
    const nodes: Node<RunNodeData>[] = [];
    owners.forEach((deviceId, col) => {
      byOwner.get(deviceId)!.forEach((run, row) => {
        nodes.push({
          id: `${deviceId}:${run.run_id}`, type: 'run', position: { x: col * 420, y: row * 170 },
          data: { run, owner: ownerName(snap, deviceId), mine: deviceId === snap.me.deviceId, selected: selection?.kind === 'run' && selection.runId === run.run_id },
        });
      });
    });
    const ids = new Set(nodes.map((n) => n.id));
    const edges: Edge[] = snap.links
      .map((l) => ({ id: `${l.from_device_id}:${l.from_result_id}->${l.to_run_id}`, source: `${l.from_device_id}:${l.from_run_id}`, target: `${l.to_device_id}:${l.to_run_id}`, label: 'usa il report', animated: false }))
      .filter((e) => ids.has(e.source) && ids.has(e.target));
    return { nodes, edges };
  }, [snap.runs, snap.links, snap.me, snap.peer, selection]);

  if (nodes.length === 0) return <Empty title="Canvas vuoto">I nodi compaiono quando parte un'esecuzione. I collegamenti nascono da «Usa nel mio agente».</Empty>;
  return (
    <div className="canvas">
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.25, maxZoom: 1 }} minZoom={0.3} maxZoom={1.5}
        nodesDraggable={false} nodesConnectable={false} edgesFocusable={false} deleteKeyCode={null} proOptions={{ hideAttribution: true }} colorMode="dark"
        onNodeClick={(_e, node) => onSelect({ kind: 'run', deviceId: node.data.run.device_id, runId: node.data.run.run_id })}>
        <Background gap={24} color="#1c2330" />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}

// ---------------------------------------------------------------- risultati condivisi

export function ResultsView({ snap, selection, onSelect }: { snap: Snapshot; selection: Selection; onSelect: (s: Selection) => void }) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<string[] | null>(null);
  const search = (q: string) => {
    setQuery(q);
    if (!q.trim()) return setHits(null);
    void api.search(q).then((h) => setHits(h.filter((x) => x.kind === 'result').map((x) => `${x.deviceId}:${x.refId}`)));
  };
  const shown = hits ? snap.results.filter((r) => hits.includes(`${r.device_id}:${r.result_id}`)) : snap.results;
  return (
    <div className="results">
      <div className="searchbar">
        <Icon name="search" />
        <input value={query} onChange={(e) => search(e.target.value)} placeholder="Cerca nel testo dei report della stanza" aria-label="Cerca nei risultati" />
      </div>
      {shown.length === 0 && <Empty title={hits ? 'Nessun report corrisponde' : 'Nessun risultato condiviso'}>{hits ? 'Prova con altre parole.' : 'Un risultato nasce quando un agente pubblica un report con lo strumento publish_result.'}</Empty>}
      {shown.map((r) => {
        const active = selection?.kind === 'result' && selection.resultId === r.result_id;
        const files = JSON.parse(r.files) as unknown[];
        const sources = JSON.parse(r.sources) as unknown[];
        return (
          <button type="button" key={`${r.device_id}:${r.result_id}`} className={`result-card${active ? ' is-selected' : ''}`} onClick={() => onSelect({ kind: 'result', deviceId: r.device_id, resultId: r.result_id })}>
            <div className="result-top">
              <strong>{r.title}</strong>
              <span className={`pill ${r.status === 'confirmed' ? 'pill-ok' : ''}`}>{r.status === 'confirmed' ? 'Confermato' : 'Proposta'}</span>
            </div>
            {r.summary && <p>{r.summary}</p>}
            <div className="result-meta muted">
              <span><Icon name="user" size={12} /> {ownerName(snap, r.device_id)}</span>
              <span>{sources.length} fonti</span>
              <span>{files.length} file</span>
              <span>{timeAgo(r.created_at)}</span>
              {!r.reportAvailable && <span className="warn">report in arrivo</span>}
            </div>
          </button>
        );
      })}
    </div>
  );
}

// ---------------------------------------------------------------- coda degli interventi

export function Queue({ snap, onSelect, onError }: { snap: Snapshot; onSelect: (s: Selection) => void; onError: (e: unknown) => void }) {
  const mine = snap.runs.filter((r) => r.device_id === snap.me.deviceId);
  const stopped = mine.filter((r) => r.state === 'quota_exhausted' || r.state === 'error');
  const total = snap.interventions.length + stopped.length;
  const [open, setOpen] = useState(true);
  const runOf = (id: string) => mine.find((r) => r.run_id === id);
  const go = (runId: string) => onSelect({ kind: 'run', deviceId: snap.me.deviceId, runId });

  return (
    <section className={`queue${total ? ' has-items' : ''}`} aria-label="Coda degli interventi">
      <button type="button" className="queue-head" onClick={() => setOpen(!open)}>
        <Icon name="hand" /> <strong>Coda degli interventi</strong>
        <span className={`badge ${total ? 'tone-red' : ''}`}>{total}</span>
        <span className="muted">{total ? 'serve una tua azione' : 'nessun agente ti aspetta'}</span>
      </button>
      {open && total > 0 && (
        <div className="queue-items">
          {snap.interventions.map((iv) => <InterventionCard key={iv.request_id} iv={iv} title={runOf(iv.run_id)?.title ?? iv.run_id} onOpen={() => go(iv.run_id)} onError={onError} />)}
          {stopped.map((r) => {
            const d = r.state_detail ? JSON.parse(r.state_detail) : {};
            return (
              <article key={r.run_id} className="queue-card">
                <header>
                  <span className="chip tone-red"><Icon name={r.state === 'error' ? 'alert' : 'clock'} size={13} />{r.state === 'error' ? 'Errore bloccante' : 'Quota esaurita'}</span>
                  <button type="button" className="linkish" onClick={() => go(r.run_id)}>{r.title}</button>
                </header>
                <p>{r.state === 'error' ? d.message ?? 'Errore senza messaggio.' : `${d.message ?? 'Limite raggiunto.'} Azzeramento ${resetTime(d.resetsAt)}.`}</p>
                <footer>
                  <Button small kind="primary" icon="play" onClick={() => void api.resumeRun(r.run_id).catch(onError)}>Riprendi</Button>
                  <span className="muted small">La ripresa parte solo su tuo comando.</span>
                </footer>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function InterventionCard({ iv, title, onOpen, onError }: { iv: InterventionRow; title: string; onOpen?: () => void; onError: (e: unknown) => void }) {
  const p = JSON.parse(iv.payload);
  const [text, setText] = useState('');
  const answer = (decision: Parameters<typeof api.answer>[1]) => void api.answer(iv.request_id, decision).catch(onError);
  return (
    <article className="queue-card">
      <header>
        <span className="chip tone-red"><Icon name="hand" size={13} />{iv.kind === 'approval' ? 'Approvazione' : 'Domanda'}</span>
        {onOpen ? <button type="button" className="linkish" onClick={onOpen}>{title}</button> : <span>{title}</span>}
      </header>
      {iv.kind === 'approval' ? (
        <>
          <p>L'agente chiede di usare <strong>{p.toolName}</strong>{p.reason ? ` — ${p.reason}` : ''}</p>
          <pre className="payload">{summarize(p.input)}</pre>
          <footer>
            <Button small kind="primary" icon="check" onClick={() => answer({ kind: 'allow' })}>Approva</Button>
            <Button small kind="danger" icon="x" onClick={() => answer({ kind: 'deny' })}>Nega</Button>
          </footer>
        </>
      ) : (
        <>
          <p>{p.question}</p>
          {Array.isArray(p.options) && p.options.length > 0 && (
            <div className="options">{p.options.map((o: string) => <Button small key={o} onClick={() => answer({ kind: 'answer', text: o })}>{o}</Button>)}</div>
          )}
          <footer>
            <input value={text} onChange={(e) => setText(e.target.value)} placeholder="Scrivi la risposta" aria-label="Risposta alla domanda"
              onKeyDown={(e) => e.key === 'Enter' && text.trim() && answer({ kind: 'answer', text })} />
            <Button small kind="primary" icon="arrow" disabled={!text.trim()} onClick={() => answer({ kind: 'answer', text })}>Rispondi</Button>
          </footer>
        </>
      )}
    </article>
  );
}

/** Riassunto su una riga dell'input di uno strumento, per le intestazioni compatte. */
export function summarizeLine(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input.split('\n')[0];
  const o = input as Record<string, unknown>;
  for (const k of ['command', 'file_path', 'path', 'query', 'pattern', 'url', 'title', 'question', 'description'])
    if (typeof o[k] === 'string') return (o[k] as string).split('\n')[0];
  return JSON.stringify(input);
}

export function summarize(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') return input;
  const o = input as Record<string, unknown>;
  if (typeof o.command === 'string') return o.command;
  if (typeof o.file_path === 'string') return [o.file_path, typeof o.content === 'string' ? `\n${o.content.slice(0, 400)}` : ''].join('');
  const s = JSON.stringify(input, null, 2);
  return s.length > 900 ? s.slice(0, 900) + '\n…' : s;
}
