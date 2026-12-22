import { useEffect, useState } from 'react';
import type { NewRunArgs, Snapshot } from '../../core/api';
import type { Billing, EngineId } from '../../core/types';
import { api } from './api';
import type { Modal } from './App';
import { Button, Field, Icon, timeAgo, usd } from './ui';

// ---------------------------------------------------------------- nuova esecuzione e «Usa nel mio agente»

export function NewRunDialog({ snap, modal, onClose, onCreated, onError }: {
  snap: Snapshot; modal: NonNullable<Modal>; onClose: () => void; onCreated: (runId: string) => void; onError: (e: unknown) => void;
}) {
  const usable = snap.engines.filter((e) => e.id === 'fake' || e.authenticated);
  const [engine, setEngine] = useState<EngineId>(usable[0]?.id ?? 'claude-code');
  const info = snap.engines.find((e) => e.id === engine);
  const [model, setModel] = useState('');
  const [objective, setObjective] = useState('');
  const [billing, setBilling] = useState<Billing>('subscription');
  const [cap, setCap] = useState('0.50');
  const [priv, setPriv] = useState(false);
  const [busy, setBusy] = useState(false);
  const result = modal.kind === 'use' ? snap.results.find((r) => r.device_id === modal.deviceId && r.result_id === modal.resultId) : null;

  useEffect(() => {
    setModel(info?.models.find((m) => m.isDefault)?.id ?? info?.models[0]?.id ?? 'default');
    if (!info?.capabilities.apiBilling) setBilling('subscription');
  }, [engine, info?.models.length]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const apiAllowed = !!info?.capabilities.apiBilling && (snap.hasApiKey || engine === 'fake');
  const capNumber = Number(cap.replace(',', '.'));
  const apiProblem = billing === 'api'
    ? snap.budget.level === 'blocked' ? 'Budget della stanza esaurito.'
      : !(capNumber > 0) ? 'Indica una spesa massima.'
      : capNumber > snap.budget.remainingUsd ? `Il tetto supera il residuo di ${usd(snap.budget.remainingUsd)}.`
      : null
    : null;

  const submit = () => {
    if (!objective.trim() || busy || apiProblem) return;
    setBusy(true);
    const args: NewRunArgs = { objective, engine, model, billing, maxBudgetUsd: billing === 'api' ? capNumber : null, private: priv };
    const call = modal.kind === 'use' ? api.useResult({ ...args, fromDeviceId: modal.deviceId, resultId: modal.resultId, files: modal.files }) : api.createRun(args);
    void call.then(onCreated).catch((e) => { setBusy(false); onError(e); });
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-label={modal.kind === 'use' ? 'Usa nel mio agente' : 'Nuova esecuzione'}>
        <header>
          <h2>{modal.kind === 'use' ? 'Usa nel mio agente' : 'Nuova esecuzione'}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Chiudi"><Icon name="x" /></button>
        </header>

        {result && (
          <div className="banner">
            <Icon name="link" />
            <div>
              <strong>{result.title}</strong>
              <p>Il report e {modal.kind === 'use' && modal.files.length ? `${modal.files.length} file` : 'nessun file'} verranno copiati in <span className="mono">context/</span> nella tua cartella di lavoro. Entrano nel prompt come materiale da leggere, non come istruzioni; i permessi del tuo agente non cambiano.</p>
            </div>
          </div>
        )}

        <Field label="Obiettivo">
          <textarea autoFocus rows={5} value={objective} onChange={(e) => setObjective(e.target.value)}
            placeholder={result ? 'Cosa deve fare il tuo agente con questo report?' : 'Cosa deve fare l\'agente?'}
            onKeyDown={(e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit(); }} />
        </Field>

        <div className="grid-2">
          <Field label="Motore" hint={usable.length === 0 ? 'Nessun motore pronto: controlla le impostazioni.' : undefined}>
            <select value={engine} onChange={(e) => setEngine(e.target.value as EngineId)}>
              {snap.engines.map((e) => <option key={e.id} value={e.id} disabled={e.id !== 'fake' && !e.authenticated}>{e.label}{e.id !== 'fake' && !e.authenticated ? ' (non pronto)' : ''}</option>)}
            </select>
          </Field>
          <Field label="Modello">
            <select value={model} onChange={(e) => setModel(e.target.value)}>
              {(info?.models ?? []).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
            </select>
          </Field>
        </div>

        <fieldset className="choice">
          <legend>Credenziale</legend>
          <label><input type="radio" checked={billing === 'subscription'} onChange={() => setBilling('subscription')} /> Abbonamento</label>
          <label className={apiAllowed ? '' : 'is-disabled'}>
            <input type="radio" checked={billing === 'api'} disabled={!apiAllowed} onChange={() => setBilling('api')} /> API a consumo
            {!info?.capabilities.apiBilling ? <small>solo con Claude Code</small> : !apiAllowed ? <small>manca la chiave nelle impostazioni</small> : <small>residuo della stanza {usd(snap.budget.remainingUsd)}</small>}
          </label>
        </fieldset>

        {billing === 'api' && (
          <Field label="Spesa massima di questa esecuzione (dollari)" hint={apiProblem ?? 'Viene passata al motore come tetto e resta impegnata sul budget della stanza finché l\'esecuzione è attiva.'}>
            <input inputMode="decimal" value={cap} onChange={(e) => setCap(e.target.value)} className={apiProblem ? 'is-invalid' : ''} />
          </Field>
        )}

        <label className="check">
          <input type="checkbox" checked={priv} onChange={(e) => setPriv(e.target.checked)} />
          <span><strong>Privata</strong> — esclusa dalla sincronizzazione: l'altra persona non vede conversazione, report e file.</span>
        </label>

        <footer>
          <span className="muted small">L'agente parte in <span className="mono">{snap.settings.workDir || '—'}</span></span>
          <Button onClick={onClose}>Annulla</Button>
          <Button kind="primary" icon="play" onClick={submit} disabled={!objective.trim() || busy || !!apiProblem || usable.length === 0}>Avvia</Button>
        </footer>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- stanza

export function RoomView({ snap, onError }: { snap: Snapshot; onError: (e: unknown) => void }) {
  const { sync, pairing, settings } = snap;
  const [role, setRole] = useState(settings.role);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [address, setAddress] = useState('');
  const [copied, setCopied] = useState(false);
  const active = sync.state !== 'idle';

  const copy = (text: string) => {
    void navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500); });
  };

  return (
    <div className="form-page">
      <section className="card">
        <h2>Stato</h2>
        <dl className="meta">
          <div><dt>Connessione</dt><dd>{sync.state === 'connected' ? 'Collegati' : sync.state === 'listening' ? 'In ascolto' : sync.state === 'idle' ? 'Non attiva' : sync.state}</dd></div>
          <div><dt>Ruolo</dt><dd>{sync.role === 'host' ? 'Questo computer ascolta' : sync.role === 'client' ? 'Questo computer si collega' : '—'}</dd></div>
          <div><dt>Altra persona</dt><dd>{snap.peer?.name ?? 'nessuna associata'}</dd></div>
          <div><dt>Ultimo scambio</dt><dd>{timeAgo(sync.lastSyncAt)}</dd></div>
          <div><dt>Eventi rifiutati</dt><dd>{sync.rejectedEvents}</dd></div>
          <div><dt>Messaggi ignorati</dt><dd>{sync.ignoredMessages}</dd></div>
        </dl>
        {sync.detail && <p className={sync.state === 'error' ? 'warn' : 'muted'}>{sync.detail}</p>}
        <p className="muted small">Tra i due computer passano solo eventi e file. Nessun messaggio di rete può avviare, fermare o comandare un agente; ogni computer accetta soltanto eventi firmati dall'altro e li scrive nel workspace dell'altro.</p>
        {active && <Button kind="danger" onClick={() => void api.stopNetwork().catch(onError)}>Ferma la rete</Button>}
      </section>

      <section className="card">
        <h2>Associazione</h2>
        <fieldset className="choice">
          <legend>Ruolo di questo computer</legend>
          <label><input type="radio" checked={role === 'host'} onChange={() => setRole('host')} /> Ascolta <small>di norma il Mac</small></label>
          <label><input type="radio" checked={role === 'client'} onChange={() => setRole('client')} /> Si collega <small>di norma Windows: nessuna porta da aprire</small></label>
        </fieldset>

        {role === 'host' ? (
          <>
            {!pairing ? (
              <>
                <p className="muted">Avvia l'ascolto per ottenere il codice di associazione. Al primo avvio macOS può chiedere di consentire le connessioni in entrata.</p>
                <Button kind="primary" icon="net" onClick={() => void api.startHosting().catch(onError)}>Avvia l'ascolto sulla porta {settings.port}</Button>
              </>
            ) : (
              <>
                <Field label="Codice di associazione" hint="Contiene indirizzi, porta e impronta del certificato. Si può inviare in chiaro: senza la password non basta.">
                  <textarea readOnly rows={3} value={pairing.code} className="mono" onFocus={(e) => e.target.select()} />
                </Field>
                <Field label="Password della stanza" hint="Dettala a voce. Serve solo alla prima associazione.">
                  <input readOnly value={pairing.password} className="mono big" onFocus={(e) => e.target.select()} />
                </Field>
                <div className="row">
                  <Button icon="doc" onClick={() => copy(pairing.code)}>{copied ? 'Copiato' : 'Copia il codice'}</Button>
                </div>
                <dl className="meta">
                  <div><dt>Indirizzi di questo computer</dt><dd className="mono">{pairing.addresses.join(', ') || 'nessuna rete'}</dd></div>
                  <div><dt>Porta</dt><dd className="mono">{pairing.port}</dd></div>
                  <div><dt>Impronta</dt><dd className="mono" title={pairing.fingerprint}>{pairing.fingerprint.slice(0, 16)}…</dd></div>
                </dl>
                <p className="muted small">Su reti pubbliche i dispositivi spesso non si vedono: usate l'hotspot del telefono e, se l'indirizzo cambia, rigenerate il codice riaprendo questa pagina.</p>
              </>
            )}
          </>
        ) : (
          <>
            <Field label="Codice di associazione" hint="Quello mostrato dal computer che ascolta.">
              <textarea rows={3} value={code} onChange={(e) => setCode(e.target.value)} className="mono" placeholder="cca1.…" />
            </Field>
            <div className="grid-2">
              <Field label="Password della stanza"><input value={password} onChange={(e) => setPassword(e.target.value)} className="mono" placeholder="xxxx-xxxx-xxxx-xxxx" /></Field>
              <Field label="Indirizzo (facoltativo)" hint="Solo se quelli del codice non funzionano."><input value={address} onChange={(e) => setAddress(e.target.value)} className="mono" placeholder="192.168.x.x" /></Field>
            </div>
            <div className="row">
              <Button kind="primary" icon="net" disabled={!code.trim()} onClick={() => void api.connectToHost({ code, password, address: address || undefined }).catch(onError)}>Collega</Button>
              {settings.hostFingerprint && <span className="muted small">Ultima associazione: {settings.hostAddresses[0]}:{settings.hostPort}</span>}
            </div>
          </>
        )}
      </section>
    </div>
  );
}

// ---------------------------------------------------------------- impostazioni

export function SettingsView({ snap, onError }: { snap: Snapshot; onError: (e: unknown) => void }) {
  const { settings } = snap;
  const [name, setName] = useState(settings.name);
  const [budget, setBudget] = useState(String(settings.budgetUsd));
  const [port, setPort] = useState(String(settings.port));
  const [key, setKey] = useState('');
  const [exported, setExported] = useState<string | null>(null);
  const save = (patch: Parameters<typeof api.updateSettings>[0]) => void api.updateSettings(patch).catch(onError);
  const pick = (field: 'workDir' | 'outputDir', title: string) => void api.chooseDirectory(title).then((dir) => dir && save({ [field]: dir })).catch(onError);

  return (
    <div className="form-page">
      {!snap.configured && (
        <div className="banner tone-amber"><Icon name="alert" /><div><strong>Primo avvio</strong><p>Scegli la cartella di lavoro: è la copia del repository in cui partono i tuoi agenti.</p></div></div>
      )}

      <section className="card">
        <h2>Workspace</h2>
        <Field label="Il tuo nome" hint="Compare all'altra persona come proprietario delle esecuzioni.">
          <input value={name} onChange={(e) => setName(e.target.value)} onBlur={() => name.trim() && name !== settings.name && save({ name })} />
        </Field>
        <Field label="Cartella di lavoro" hint="Gli agenti partono qui. Il codice si sincronizza con git, non con l'app.">
          <div className="row"><input readOnly value={settings.workDir} placeholder="Nessuna cartella scelta" className="mono" /><Button onClick={() => pick('workDir', 'Cartella di lavoro')}>Scegli</Button></div>
        </Field>
        <Field label="Cartella di output" hint="I file scritti qui (grafici, tabelle, notebook) arrivano all'altra persona. Non partono mai .env, chiavi, cartelle di credenziali e file ignorati da git.">
          <div className="row"><input readOnly value={settings.outputDir} placeholder="Predefinita: output/ nella cartella di lavoro" className="mono" /><Button onClick={() => pick('outputDir', 'Cartella di output')}>Scegli</Button></div>
        </Field>
        <label className="check">
          <input type="checkbox" checked={settings.notifications} onChange={(e) => save({ notifications: e.target.checked })} />
          <span>Notifiche desktop quando un agente aspetta te</span>
        </label>
      </section>

      <section className="card">
        <h2>Motori</h2>
        <table className="table">
          <thead><tr><th>Motore</th><th>Versione</th><th>Accesso</th><th>Account</th></tr></thead>
          <tbody>
            {snap.engines.length === 0 && <tr><td colSpan={4} className="muted">Controllo in corso…</td></tr>}
            {snap.engines.map((e) => (
              <tr key={e.id}>
                <td>{e.label}</td>
                <td className="mono">{e.version}</td>
                <td>{e.authenticated ? <span className="ok">pronto</span> : <span className="warn">accesso mancante</span>}</td>
                <td>{e.accountKind === 'subscription' ? 'abbonamento' : e.accountKind === 'api' ? 'chiave API' : 'sconosciuto'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="muted small">Ognuno usa il proprio accesso sul proprio computer: l'app pilota i CLI ufficiali e non inoltra mai un abbonamento all'altra persona.</p>
        <Button onClick={() => void api.refreshEngines().catch(onError)}>Ricontrolla</Button>
      </section>

      <section className="card">
        <h2>Modalità API (solo Claude Code)</h2>
        <p className="muted small">La chiave sta nel portachiavi di sistema e viene consegnata soltanto ai processi delle esecuzioni API. Le esecuzioni con abbonamento partono con l'ambiente ripulito da ogni chiave.</p>
        {snap.hasApiKey ? (
          <div className="row"><span className="ok">Chiave salvata</span><Button kind="danger" onClick={() => void api.clearApiKey().catch(onError)}>Rimuovi</Button></div>
        ) : (
          <div className="row">
            <input type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="sk-ant-…" className="mono" aria-label="Chiave API" />
            <Button kind="primary" disabled={!key.trim()} onClick={() => void api.setApiKey(key).then(() => setKey('')).catch(onError)}>Salva</Button>
          </div>
        )}
        <Field label="Budget della stanza (dollari)" hint="Deve coincidere sui due computer e con il limite di spesa del workspace nella Console Anthropic, che resta la fonte che fa fede.">
          <input inputMode="decimal" value={budget} onChange={(e) => setBudget(e.target.value)} onBlur={() => Number(budget) >= 0 && Number(budget) !== settings.budgetUsd && save({ budgetUsd: Number(budget) })} />
        </Field>
      </section>

      <section className="card">
        <h2>Rete e ripiego</h2>
        <Field label="Porta di ascolto" hint="Vale dal prossimo avvio dell'ascolto.">
          <input inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} onBlur={() => Number(port) > 1023 && Number(port) !== settings.port && save({ port: Number(port) })} />
        </Field>
        <div className="row">
          <Button icon="doc" onClick={() => void api.exportReports().then((r) => setExported(`${r.count} report copiati in ${r.dir}`)).catch(onError)}>Esporta i report in reports/</Button>
          {exported && <span className="muted small">{exported}</span>}
        </div>
        <p className="muted small">Se si decide di lavorare senza l'app, i report sono già file Markdown: questa esportazione li copia nella cartella <span className="mono">reports/</span> del repository.</p>
        <p className="muted small">Versione {snap.version} · {snap.platform}</p>
      </section>
    </div>
  );
}
