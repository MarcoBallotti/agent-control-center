import { useEffect, useMemo, useState } from 'react';
import type { Snapshot } from '../../core/api';
import { RED_STATES } from '../../core/types';
import { onAppEvent, useSnapshot } from './api';
import { Detail } from './Detail';
import { NewRunDialog, RoomView, SettingsView } from './dialogs';
import { Button, Icon, Meter, WINDOW_LABEL, ENGINE_LABEL, resetTime, timeAgo, usd } from './ui';
import { CanvasView, Queue, ResultsView, RunList } from './views';

export type View = 'mine' | 'peer' | 'canvas' | 'results' | 'room' | 'settings';
export type Selection = { kind: 'run'; deviceId: string; runId: string } | { kind: 'result'; deviceId: string; resultId: string } | null;
export type Modal = { kind: 'new' } | { kind: 'use'; deviceId: string; resultId: string; files: string[] } | null;

const SYNC_LABEL: Record<string, string> = {
  idle: 'Stanza non attiva', listening: 'In ascolto', connecting: 'Collegamento…', authenticating: 'Verifica dell\'identità…',
  connected: 'Collegati', disconnected: 'Scollegati', error: 'Errore di rete',
};

export function App() {
  const snap = useSnapshot();
  const [view, setView] = useState<View>('mine');
  const [selection, setSelection] = useState<Selection>(null);
  const [modal, setModal] = useState<Modal>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [, tick] = useState(0);

  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 15000);
    const off = onAppEvent((name, data) => {
      if (name === 'problem') setProblem(data.message);
      else if (name === 'focus-run' && data?.runId && snap) {
        setView('mine');
        setSelection({ kind: 'run', deviceId: snap.me.deviceId, runId: data.runId });
      } else if (name === 'dev-ui') {
        if (data.view) setView(data.view);
        if (data.selection !== undefined) setSelection(data.selection);
        if (data.modal !== undefined) setModal(data.modal);
      }
    });
    return () => {
      clearInterval(t);
      off();
    };
  }, [snap?.me.deviceId]);

  useEffect(() => {
    if (snap && !snap.configured) setView('settings');
  }, [snap?.configured]);

  useEffect(() => {
    if (!problem) return;
    const t = setTimeout(() => setProblem(null), 8000);
    return () => clearTimeout(t);
  }, [problem]);

  const fail = (e: unknown) => setProblem(String((e as Error)?.message ?? e));

  if (!snap) return <div className="boot">Avvio…</div>;

  const myRuns = snap.runs.filter((r) => r.device_id === snap.me.deviceId);
  const peerRuns = snap.peer ? snap.runs.filter((r) => r.device_id === snap.peer!.deviceId) : [];
  const titles: Record<View, string> = {
    mine: 'Il mio workspace', peer: snap.peer ? `Workspace di ${snap.peer.name}` : 'Workspace dell\'altra persona', canvas: 'Canvas',
    results: 'Risultati condivisi', room: 'Stanza', settings: 'Impostazioni',
  };

  return (
    <div className="app">
      <Sidebar snap={snap} view={view} setView={setView} myRed={myRuns.filter((r) => RED_STATES.includes(r.state)).length} peerCount={peerRuns.length} />

      <main className="center">
        <header className="center-head">
          <div>
            <h1>{titles[view]}</h1>
            {view === 'peer' && <span className="readonly-tag"><Icon name="eye" size={13} /> Sola lettura</span>}
          </div>
          {view === 'mine' && (
            <Button kind="primary" icon="plus" onClick={() => setModal({ kind: 'new' })} disabled={!snap.configured} title={snap.configured ? undefined : 'Scegli prima la cartella di lavoro'}>
              Nuova esecuzione
            </Button>
          )}
        </header>

        <div className="center-body">
          {view === 'mine' && <RunList snap={snap} runs={myRuns} mine selection={selection} onSelect={setSelection} emptyHint="Nessuna esecuzione. Avviane una con «Nuova esecuzione»." />}
          {view === 'peer' && (
            <RunList snap={snap} runs={peerRuns} mine={false} selection={selection} onSelect={setSelection}
              emptyHint={snap.peer ? 'L\'altra persona non ha ancora esecuzioni condivise.' : 'Nessun\'altra persona associata. Apri «Stanza» per collegare i due computer.'} />
          )}
          {view === 'canvas' && <CanvasView snap={snap} selection={selection} onSelect={setSelection} />}
          {view === 'results' && <ResultsView snap={snap} selection={selection} onSelect={setSelection} />}
          {view === 'room' && <RoomView snap={snap} onError={fail} />}
          {view === 'settings' && <SettingsView snap={snap} onError={fail} />}
        </div>

        <Queue snap={snap} onSelect={(s) => { setView('mine'); setSelection(s); }} onError={fail} />
      </main>

      <aside className="detail">
        <Detail snap={snap} selection={selection} onSelect={setSelection} onUse={(deviceId, resultId, files) => setModal({ kind: 'use', deviceId, resultId, files })} onError={fail} />
      </aside>

      {modal && (
        <NewRunDialog snap={snap} modal={modal} onClose={() => setModal(null)} onError={fail}
          onCreated={(runId) => { setModal(null); setView('mine'); setSelection({ kind: 'run', deviceId: snap.me.deviceId, runId }); }} />
      )}
      {problem && (
        <div className="toast" role="alert">
          <Icon name="alert" /> <span>{problem}</span>
          <button type="button" onClick={() => setProblem(null)} aria-label="Chiudi"><Icon name="x" size={14} /></button>
        </div>
      )}
    </div>
  );
}

function Sidebar({ snap, view, setView, myRed, peerCount }: { snap: Snapshot; view: View; setView: (v: View) => void; myRed: number; peerCount: number }) {
  const { sync, budget } = snap;
  const syncTone = sync.state === 'connected' ? 'green' : sync.state === 'error' ? 'red' : sync.state === 'idle' ? 'grey' : 'neutral';
  const budgetTone = budget.level === 'blocked' ? 'red' : budget.level === 'ok' ? 'active' : 'amber';
  const myQuotas = useMemo(() => snap.quotas.filter((q) => q.deviceId === snap.me.deviceId), [snap.quotas, snap.me.deviceId]);
  const item = (v: View, icon: string, label: string, badge?: React.ReactNode) => (
    <button type="button" className={`nav-item${view === v ? ' is-active' : ''}`} onClick={() => setView(v)}>
      <Icon name={icon} /> <span>{label}</span> {badge}
    </button>
  );

  return (
    <nav className="sidebar">
      <div className="brand">
        <span className="brand-mark" />
        <div>
          <strong>Centro di controllo</strong>
          <small>agenti · stanza a due</small>
        </div>
      </div>

      <section>
        <h2>Stanza</h2>
        <button type="button" className={`room-card${view === 'room' ? ' is-active' : ''}`} onClick={() => setView('room')}>
          <span className={`dot tone-${syncTone}`} />
          <div>
            <strong>{SYNC_LABEL[sync.state]}</strong>
            <small>
              {sync.state === 'connected' ? `ultimo scambio ${timeAgo(sync.lastSyncAt)}`
                : sync.lastSyncAt ? `dati dell'altra persona aggiornati ${timeAgo(sync.lastSyncAt)}`
                : sync.detail ?? 'apri per associare i due computer'}
            </small>
          </div>
        </button>
        <ul className="people">
          <li><Icon name="user" size={14} /> {snap.me.name} <em>tu</em></li>
          <li className={snap.peer ? '' : 'is-missing'}>
            <Icon name="user" size={14} /> {snap.peer?.name ?? 'nessuno associato'}
            {snap.peer && <em>{sync.state === 'connected' ? 'in linea' : 'non in linea'}</em>}
          </li>
        </ul>
      </section>

      <section>
        <h2>Workspace</h2>
        {item('mine', 'list', 'Il mio', myRed > 0 && <span className="badge tone-red">{myRed}</span>)}
        {item('peer', 'eye', snap.peer ? `Di ${snap.peer.name}` : 'Dell\'altra persona', peerCount > 0 && <span className="badge">{peerCount}</span>)}
        {item('canvas', 'grid', 'Canvas')}
        {item('results', 'doc', 'Risultati condivisi', snap.results.length > 0 && <span className="badge">{snap.results.length}</span>)}
      </section>

      <section>
        <h2>Budget API della stanza</h2>
        <div className="gauge">
          <div className="gauge-row"><strong>{usd(budget.spentUsd)}</strong><span>di {usd(budget.budgetUsd)}</span></div>
          <Meter value={budget.budgetUsd > 0 ? (budget.spentUsd / budget.budgetUsd) * 100 : 100} tone={budgetTone} label="Budget API usato" />
          <small>
            {budget.level === 'blocked' ? 'Esaurito: nessun nuovo avvio API.'
              : budget.level === 'warn90' ? 'Oltre il 90%.'
              : budget.level === 'warn75' ? 'Oltre il 75%.'
              : `Residuo ${usd(budget.remainingUsd)}`}
            {budget.reservedUsd > 0 && ` · impegnati ${usd(budget.reservedUsd)}`}
          </small>
          <small className="muted">Stima dell'app: fa fede la Console.{sync.state !== 'connected' && snap.peer ? ` Spesa dell'altra persona nota fino a ${timeAgo(sync.lastSyncAt)}.` : ''}</small>
        </div>
      </section>

      <section>
        <h2>Quote degli abbonamenti</h2>
        {myQuotas.length === 0 && <p className="muted small">Non ancora osservate: compaiono alla prima esecuzione.</p>}
        {myQuotas.map((q) => (
          <div className="gauge" key={q.engine}>
            <div className="gauge-row"><strong>{ENGINE_LABEL[q.engine]}</strong><span>osservate {timeAgo(q.observedAt)}</span></div>
            {q.windows.map((w) => (
              <div key={w.name} className="quota-window">
                <div className="gauge-row"><span>{WINDOW_LABEL[w.name] ?? w.name}</span><span>{w.usedPercent}% · azzera {resetTime(w.resetsAt)}</span></div>
                <Meter value={w.usedPercent} tone={w.usedPercent >= 90 ? 'red' : w.usedPercent >= 75 ? 'amber' : 'active'} label={`Quota ${w.name}`} />
              </div>
            ))}
          </div>
        ))}
      </section>

      <div className="sidebar-foot">{item('settings', 'gear', 'Impostazioni')}</div>
    </nav>
  );
}
