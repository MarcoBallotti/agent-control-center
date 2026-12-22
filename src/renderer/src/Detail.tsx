import { useEffect, useMemo, useRef, useState } from 'react';
import type { Snapshot } from '../../core/api';
import type { ResultFile, RunRow, StoredEvent } from '../../core/types';
import { api, useRunEvents } from './api';
import type { Selection } from './App';
import { Button, ENGINE_LABEL, Empty, Icon, Markdown, Meter, StateChip, bytes, clock, resetTime, timeAgo, tokens, usd } from './ui';
import { InterventionCard, summarize, summarizeLine } from './views';

interface Props {
  snap: Snapshot;
  selection: Selection;
  onSelect: (s: Selection) => void;
  onUse: (deviceId: string, resultId: string, files: string[]) => void;
  onError: (e: unknown) => void;
}

export function Detail(props: Props) {
  const { snap, selection } = props;
  if (!selection)
    return <Empty title="Nessuna selezione">Scegli un'esecuzione o un risultato per vedere conversazione, strumenti, file, fonti e consumo.</Empty>;
  if (selection.kind === 'run') {
    const run = snap.runs.find((r) => r.device_id === selection.deviceId && r.run_id === selection.runId);
    if (!run) return <Empty title="Esecuzione non più disponibile">Può essere stata resa privata dall'altra persona.</Empty>;
    return <RunDetail {...props} run={run} key={`${run.device_id}:${run.run_id}`} />;
  }
  const result = snap.results.find((r) => r.device_id === selection.deviceId && r.result_id === selection.resultId);
  if (!result) return <Empty title="Risultato non più disponibile" />;
  return <ResultDetail {...props} result={result} key={`${result.device_id}:${result.result_id}`} />;
}

// ---------------------------------------------------------------- esecuzione

function RunDetail({ snap, run, onSelect, onError }: Props & { run: RunRow }) {
  const mine = run.device_id === snap.me.deviceId;
  const owner = mine ? snap.me.name : snap.peer?.name ?? 'altra persona';
  const { events, streaming } = useRunEvents(run.device_id, run.run_id);
  const [tab, setTab] = useState<'chat' | 'files' | 'usage'>('chat');
  const detail = run.state_detail ? JSON.parse(run.state_detail) : null;
  const results = snap.results.filter((r) => r.device_id === run.device_id && r.run_id === run.run_id);
  const files = snap.files.filter((f) => f.device_id === run.device_id && f.run_id === run.run_id);
  const source = run.source_result ? (JSON.parse(run.source_result) as { deviceId: string; resultId: string }) : null;
  const interventions = mine ? snap.interventions.filter((i) => i.run_id === run.run_id) : [];
  const engine = snap.engines.find((e) => e.id === run.engine);

  return (
    <div className="detail-inner">
      <header className="detail-head">
        <div className="detail-title">
          <StateChip run={run} mine={mine} />
          {run.private ? <span className="pill"><Icon name="lock" size={12} /> Privata</span> : null}
          {!mine && <span className="readonly-tag"><Icon name="eye" size={12} /> Sola lettura</span>}
        </div>
        <h2>{run.title}</h2>
        <dl className="meta">
          <div><dt>Proprietario</dt><dd>{owner}</dd></div>
          <div><dt>Motore</dt><dd>{ENGINE_LABEL[run.engine] ?? run.engine}</dd></div>
          <div><dt>Modello</dt><dd className="mono">{run.model}</dd></div>
          <div><dt>Credenziale</dt><dd>{run.billing === 'api' ? `API (tetto ${run.max_budget_usd != null ? usd(run.max_budget_usd) : '—'})` : 'Abbonamento'}</dd></div>
          <div><dt>Ramo e commit</dt><dd className="mono">{run.branch ? `${run.branch}@${run.commit_sha ?? '—'}` : 'fuori da git'}</dd></div>
          <div><dt>Ultima attività</dt><dd>{timeAgo(run.last_activity_at)}</dd></div>
        </dl>
        {source && (
          <button type="button" className="linkish" onClick={() => onSelect({ kind: 'result', deviceId: source.deviceId, resultId: source.resultId })}>
            <Icon name="link" size={13} /> Usa il report «{snap.results.find((r) => r.result_id === source.resultId)?.title ?? source.resultId}»
          </button>
        )}
        {(run.state === 'quota_exhausted' || run.state === 'error') && (
          <div className="banner tone-red">
            <Icon name={run.state === 'error' ? 'alert' : 'clock'} />
            <div>
              <strong>{run.state === 'error' ? 'Motivo' : 'Quota esaurita'}</strong>
              <p>{detail?.message ?? '—'}{run.state === 'quota_exhausted' && ` Azzeramento ${resetTime(detail?.resetsAt)}.`}</p>
              {mine && <small>Azione richiesta: riprendi quando vuoi, oppure avvia una nuova esecuzione. Nulla riparte da solo.</small>}
            </div>
          </div>
        )}
      </header>

      <div className="tabs" role="tablist">
        {([['chat', 'Conversazione'], ['files', `File e fonti${results.length + files.length ? ` (${results.length + files.length})` : ''}`], ['usage', 'Consumo']] as const).map(([id, label]) => (
          <button type="button" role="tab" key={id} aria-selected={tab === id} className={tab === id ? 'is-active' : ''} onClick={() => setTab(id)}>{label}</button>
        ))}
      </div>

      <div className="detail-body">
        {tab === 'chat' && <Conversation events={events} streaming={run.state === 'running' ? streaming : ''} onSelect={onSelect} deviceId={run.device_id} />}
        {tab === 'files' && (
          <div className="stack">
            <h3>Risultati pubblicati</h3>
            {results.length === 0 && <p className="muted">Nessun report pubblicato da questa esecuzione.</p>}
            {results.map((r) => (
              <button type="button" className="result-card" key={r.result_id} onClick={() => onSelect({ kind: 'result', deviceId: r.device_id, resultId: r.result_id })}>
                <div className="result-top"><strong>{r.title}</strong><span className={`pill ${r.status === 'confirmed' ? 'pill-ok' : ''}`}>{r.status === 'confirmed' ? 'Confermato' : 'Proposta'}</span></div>
                <div className="result-meta muted"><span>{(JSON.parse(r.sources) as unknown[]).length} fonti</span><span>{(JSON.parse(r.files) as unknown[]).length} file</span></div>
              </button>
            ))}
            <h3>File della cartella di output</h3>
            {files.length === 0 && <p className="muted">Nessun file prodotto nella cartella di output.</p>}
            <FileList files={files.map((f) => ({ path: f.path, size: f.size, hash: f.hash }))} available={(h) => !!snap.files.find((f) => f.hash === h)?.available} deviceId={run.device_id} onError={onError} />
            <h3>Fonti</h3>
            <Sources list={results.flatMap((r) => JSON.parse(r.sources) as string[])} />
          </div>
        )}
        {tab === 'usage' && <Usage run={run} events={events} />}
      </div>

      {interventions.length > 0 && (
        <div className="detail-interventions">
          {interventions.map((iv) => <InterventionCard key={iv.request_id} iv={iv} title="Serve una tua risposta" onError={onError} />)}
        </div>
      )}

      {/* Nel workspace dell'altra persona i comandi sono assenti, non disabilitati. */}
      {mine && <Composer run={run} canSendMidTurn={!!engine?.capabilities.midTurnMessages} onError={onError} />}
    </div>
  );
}

function Conversation({ events, streaming, onSelect, deviceId }: { events: StoredEvent[]; streaming: string; onSelect: (s: Selection) => void; deviceId: string }) {
  const end = useRef<HTMLDivElement>(null);
  const items = useMemo(() => buildTimeline(events), [events]);
  useEffect(() => {
    end.current?.scrollIntoView({ block: 'end' });
  }, [events.length, streaming]);
  if (items.length === 0) return <p className="muted">Nessun messaggio ancora.</p>;
  return (
    <div className="timeline">
      {items.map((it) => {
        switch (it.kind) {
          case 'user':
            return <div key={it.key} className="msg msg-user"><span className="msg-who">Richiesta · {clock(it.at)}</span><Markdown text={it.text} /></div>;
          case 'assistant':
            return <div key={it.key} className="msg msg-agent"><span className="msg-who">Agente · {clock(it.at)}</span><Markdown text={it.text} /></div>;
          case 'tool':
            return (
              <details key={it.key} className={`tool${it.ok === false ? ' is-failed' : ''}`}>
                <summary><Icon name="tool" size={13} /> <span className="mono">{it.name}</span> <span className="tool-arg">{summarizeLine(it.input).slice(0, 120)}</span>
                  <span className="tool-state">{it.ok === undefined ? 'in corso' : it.ok ? 'ok' : 'non riuscito'}</span></summary>
                <pre className="payload">{summarize(it.input)}</pre>
                {it.output && <pre className="payload">{it.output}</pre>}
              </details>
            );
          case 'result':
            return (
              <button type="button" key={it.key} className="note note-result" onClick={() => onSelect({ kind: 'result', deviceId, resultId: it.resultId })}>
                <Icon name="doc" size={14} /> Report pubblicato: <strong>{it.title}</strong>
              </button>
            );
          case 'note':
            return <div key={it.key} className={`note tone-${it.tone}`}><Icon name={it.icon} size={14} /> <span>{it.text}</span> <time>{clock(it.at)}</time></div>;
        }
      })}
      {streaming && <div className="msg msg-agent is-streaming"><span className="msg-who">Agente · in arrivo</span><p>{streaming}</p></div>}
      <div ref={end} />
    </div>
  );
}

type TimelineItem =
  | { kind: 'user' | 'assistant'; key: string; at: number; text: string }
  | { kind: 'tool'; key: string; at: number; name: string; input: unknown; ok?: boolean; output?: string }
  | { kind: 'result'; key: string; at: number; resultId: string; title: string }
  | { kind: 'note'; key: string; at: number; tone: string; icon: string; text: string };

function buildTimeline(events: StoredEvent[]): TimelineItem[] {
  const out: TimelineItem[] = [];
  const tools = new Map<string, Extract<TimelineItem, { kind: 'tool' }>>();
  for (const e of events) {
    const p = JSON.parse(e.payload);
    const key = String(e.seq);
    const note = (tone: string, icon: string, text: string) => out.push({ kind: 'note', key, at: e.created_at, tone, icon, text });
    switch (e.type) {
      case 'message.user': out.push({ kind: 'user', key, at: e.created_at, text: p.text ?? '' }); break;
      case 'message.completed': out.push({ kind: 'assistant', key, at: e.created_at, text: p.text ?? '' }); break;
      case 'tool.started': {
        const item = { kind: 'tool' as const, key, at: e.created_at, name: String(p.name), input: p.input };
        tools.set(String(p.toolUseId), item);
        out.push(item);
        break;
      }
      case 'tool.completed': {
        const item = tools.get(String(p.toolUseId));
        if (item) { item.ok = !!p.ok; item.output = p.output; }
        break;
      }
      case 'approval.requested': note('red', 'hand', `Chiede il permesso di usare ${p.toolName}`); break;
      case 'question.asked': note('red', 'hand', `Domanda: ${p.question}`); break;
      case 'intervention.resolved': note('neutral', 'check', p.decision === 'allow' ? 'Permesso approvato' : p.decision === 'deny' ? 'Permesso negato' : `Risposta: ${p.text ?? ''}`); break;
      case 'quota.exhausted': note('red', 'clock', `Quota esaurita. ${p.message ?? ''}`); break;
      case 'error': note(p.blocking ? 'red' : 'amber', 'alert', p.message ?? 'Errore'); break;
      case 'run.interrupted': note('grey', 'pause', p.reason === 'user' ? 'Interrotta' : 'Interrotta alla chiusura dell\'app'); break;
      case 'run.resumed': note('neutral', 'play', 'Ripresa su comando'); break;
      case 'run.privacy': note('neutral', 'lock', 'Resa privata: da qui in poi non viene più sincronizzata'); break;
      case 'turn.completed': note('green', 'check', 'Turno completato'); break;
      case 'result.published': out.push({ kind: 'result', key, at: e.created_at, resultId: String(p.resultId), title: String(p.title) }); break;
    }
  }
  return out;
}

function Usage({ run, events }: { run: RunRow; events: StoredEvent[] }) {
  const toolCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of events) if (e.type === 'tool.started') { const n = String(JSON.parse(e.payload).name); m.set(n, (m.get(n) ?? 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [events]);
  const lastUsage = [...events].reverse().find((e) => e.type === 'usage.updated');
  const kind = { observed: 'osservato', estimated: 'stimato a listino', unavailable: 'non disponibile' }[run.cost_kind];
  const ctxPct = run.context_tokens && run.context_window ? (run.context_tokens / run.context_window) * 100 : null;
  return (
    <div className="stack">
      <h3>Token</h3>
      <dl className="meta">
        <div><dt>In ingresso</dt><dd>{tokens(run.input_tokens)}</dd></div>
        <div><dt>In uscita</dt><dd>{tokens(run.output_tokens)}</dd></div>
      </dl>
      <h3>Occupazione del contesto</h3>
      {ctxPct === null ? <p className="muted">Non disponibile.</p> : (
        <><Meter value={ctxPct} tone={ctxPct > 80 ? 'amber' : 'active'} label="Contesto occupato" /><p className="muted small">{tokens(run.context_tokens!)} su {tokens(run.context_window!)} ({ctxPct.toFixed(1)}%) · osservato</p></>
      )}
      <h3>{run.billing === 'api' ? 'Spesa API' : 'Costo equivalente'}</h3>
      <p><strong>{run.cost_kind === 'unavailable' ? '—' : usd(run.cost_usd)}</strong> <span className="muted">· {kind}{run.billing === 'subscription' && run.cost_kind !== 'unavailable' ? ' · coperto dall\'abbonamento, non addebitato' : ''}</span></p>
      <p className="muted small">Origine: evento di fine turno del motore{lastUsage ? ` · ${clock(lastUsage.created_at)}` : ' · nessun turno concluso'}</p>
      <h3>Strumenti usati</h3>
      {toolCounts.length === 0 ? <p className="muted">Nessuno.</p> : <ul className="tool-counts">{toolCounts.map(([n, c]) => <li key={n}><span className="mono">{n}</span><span>{c}</span></li>)}</ul>}
    </div>
  );
}

function Composer({ run, canSendMidTurn, onError }: { run: RunRow; canSendMidTurn: boolean; onError: (e: unknown) => void }) {
  const [text, setText] = useState('');
  const live = run.state === 'running' || run.state === 'waiting_user';
  const queued = run.state === 'queued';
  const stopped = !live && !queued;
  const send = () => {
    const t = text.trim();
    if (stopped) void api.resumeRun(run.run_id, t || undefined).then(() => setText('')).catch(onError);
    else if (t) void api.sendMessage(run.run_id, t).then(() => setText('')).catch(onError);
  };
  return (
    <footer className="composer">
      {(stopped || canSendMidTurn) && (
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={2} aria-label="Messaggio per l'agente"
          placeholder={stopped ? 'Messaggio per la ripresa (facoltativo)' : 'Messaggio per l\'agente'}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) send(); }} />
      )}
      <div className="composer-actions">
        {stopped && <Button kind="primary" icon="play" onClick={send}>{run.state === 'completed' ? 'Continua' : 'Riprendi'}</Button>}
        {live && canSendMidTurn && <Button kind="primary" icon="arrow" onClick={send} disabled={!text.trim()}>Invia</Button>}
        {(live || queued) && <Button kind="danger" icon="stop" onClick={() => void api.interruptRun(run.run_id).catch(onError)}>Interrompi</Button>}
        {!run.private && (
          <Button kind="ghost" icon="lock" title="Esclude questa esecuzione dalla sincronizzazione e la cancella dal computer dell'altra persona. Non si torna indietro."
            onClick={() => { if (window.confirm('Rendere privata questa esecuzione? Sparirà dal computer dell\'altra persona e non si può annullare.')) void api.setPrivate(run.run_id).catch(onError); }}>
            Rendi privata
          </Button>
        )}
      </div>
    </footer>
  );
}

// ---------------------------------------------------------------- risultato

function ResultDetail({ snap, result, onSelect, onUse, onError }: Props & { result: Snapshot['results'][number] }) {
  const mine = result.device_id === snap.me.deviceId;
  const [text, setText] = useState<string | null>(null);
  const files = JSON.parse(result.files) as ResultFile[];
  const sources = JSON.parse(result.sources) as string[];
  const [chosen, setChosen] = useState<string[]>(() => files.filter((f) => f.hash).map((f) => f.path));
  const usedBy = snap.links.filter((l) => l.from_result_id === result.result_id && l.from_device_id === result.device_id);
  useEffect(() => {
    setText(null);
    if (result.reportAvailable) void api.reportText(result.device_id, result.result_id).then(setText).catch(onError);
  }, [result.result_id, result.reportAvailable]);
  const available = (hash: string) => !!snap.files.find((f) => f.hash === hash)?.available || true;

  return (
    <div className="detail-inner">
      <header className="detail-head">
        <div className="detail-title">
          <span className={`pill ${result.status === 'confirmed' ? 'pill-ok' : ''}`}>{result.status === 'confirmed' ? 'Confermato da una persona' : 'Proposta dell\'agente'}</span>
          {!mine && <span className="readonly-tag"><Icon name="eye" size={12} /> Sola lettura</span>}
        </div>
        <h2>{result.title}</h2>
        <dl className="meta">
          <div><dt>Autore</dt><dd>{mine ? snap.me.name : snap.peer?.name ?? 'altra persona'}</dd></div>
          <div><dt>Pubblicato</dt><dd>{timeAgo(result.created_at)}</dd></div>
          <div><dt>File del report</dt><dd className="mono">{result.report_name}</dd></div>
          <div><dt>Hash</dt><dd className="mono" title={result.report_hash}>{result.report_hash.slice(0, 12)}…</dd></div>
        </dl>
        <button type="button" className="linkish" onClick={() => onSelect({ kind: 'run', deviceId: result.device_id, runId: result.run_id })}>
          <Icon name="arrow" size={13} /> Apri la conversazione che l'ha prodotto
        </button>
        {usedBy.length > 0 && <p className="muted small">Usato in {usedBy.length} {usedBy.length === 1 ? 'esecuzione' : 'esecuzioni'}.</p>}
      </header>

      <div className="detail-body">
        <div className="stack">
          <h3>Fonti</h3>
          <Sources list={sources} />
          <h3>File allegati</h3>
          {files.length === 0 && <p className="muted">Nessun file allegato.</p>}
          <FileList files={files} available={available} deviceId={result.device_id} onError={onError} chosen={chosen} setChosen={setChosen} />
          <h3>Report</h3>
          {!result.reportAvailable ? <p className="muted">Il contenuto non è ancora arrivato: verrà scaricato alla prossima connessione.</p>
            : text === null ? <p className="muted">Caricamento…</p> : <div className="report"><Markdown text={text} /></div>}
        </div>
      </div>

      <footer className="composer">
        <div className="composer-actions">
          <Button kind="primary" icon="link" disabled={!result.reportAvailable || !snap.configured} onClick={() => onUse(result.device_id, result.result_id, chosen)}
            title={result.reportAvailable ? 'Crea una tua esecuzione con una copia del report in context/' : 'Il report non è ancora stato scaricato'}>
            Usa nel mio agente
          </Button>
          {mine && result.status !== 'confirmed' && <Button icon="check" onClick={() => void api.confirmResult(result.result_id).catch(onError)}>Conferma</Button>}
        </div>
      </footer>
    </div>
  );
}

function Sources({ list }: { list: string[] }) {
  if (list.length === 0) return <p className="muted">Nessuna fonte dichiarata.</p>;
  return (
    <ul className="sources">
      {list.map((s, i) => <li key={i}>{/^https?:\/\//.test(s) ? <a href={s} target="_blank" rel="noreferrer">{s}</a> : <span className="mono">{s}</span>}</li>)}
    </ul>
  );
}

function FileList({ files, available, deviceId, onError, chosen, setChosen }: {
  files: ResultFile[]; available: (hash: string) => boolean; deviceId: string; onError: (e: unknown) => void; chosen?: string[]; setChosen?: (c: string[]) => void;
}) {
  if (files.length === 0) return null;
  return (
    <ul className="files">
      {files.map((f) => (
        <li key={f.path}>
          {setChosen && chosen && (
            <input type="checkbox" checked={chosen.includes(f.path)} disabled={!f.hash} aria-label={`Includi ${f.path}`}
              onChange={(e) => setChosen(e.target.checked ? [...chosen, f.path] : chosen.filter((p) => p !== f.path))} />
          )}
          <Icon name="file" size={14} />
          <span className="mono file-name">{f.path}</span>
          <span className="muted">{bytes(f.size)}</span>
          {f.hash
            ? <Button small kind="ghost" disabled={!available(f.hash)} onClick={() => void api.openFile(deviceId, f.hash!, f.path).catch(onError)}>Apri</Button>
            : <span className="warn small" title="Oltre 50 MB: si passano con il repository o con un disco">solo nome e dimensione</span>}
        </li>
      ))}
    </ul>
  );
}
