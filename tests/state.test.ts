import { describe, expect, it } from 'vitest';
import { initialRunState, reduceRunState, type RunStateInfo } from '../src/core/state';
import type { EventType } from '../src/core/types';
import { makeDevice, newRun, stateOf, waitFor, waitState } from './helpers';

const play = (events: [EventType, any?][], from: RunStateInfo = initialRunState) => events.reduce((s, [t, p]) => reduceRunState(s, t, p ?? {}), from);

describe('macchina a stati', () => {
  it('percorso normale: in coda, in corso, completata', () => {
    expect(play([['run.created']]).state).toBe('queued');
    expect(play([['run.created'], ['run.started']]).state).toBe('running');
    expect(play([['run.created'], ['run.started'], ['turn.completed']]).state).toBe('completed');
  });

  it('approvazione: aspetta te, poi riprende quando rispondi', () => {
    const waiting = play([['run.created'], ['run.started'], ['approval.requested', { requestId: 'a' }], ['question.asked', { requestId: 'b' }]]);
    expect(waiting).toMatchObject({ state: 'waiting_user', pending: 2 });
    const one = reduceRunState(waiting, 'intervention.resolved', { requestId: 'a' });
    expect(one).toMatchObject({ state: 'waiting_user', pending: 1 });
    expect(reduceRunState(one, 'intervention.resolved', { requestId: 'b' }).state).toBe('running');
  });

  it('quota esaurita ed errore sono stati fermi, con motivo', () => {
    const quota = play([['run.created'], ['run.started'], ['quota.exhausted', { message: 'limite', resetsAt: 123 }]]);
    expect(quota).toMatchObject({ state: 'quota_exhausted', detail: { message: 'limite', resetsAt: 123 } });
    const err = play([['run.created'], ['run.started'], ['error', { message: 'rotto', blocking: true }]]);
    expect(err).toMatchObject({ state: 'error', detail: { message: 'rotto' } });
    expect(play([['run.created'], ['run.started'], ['error', { message: 'avviso', blocking: false }]]).state).toBe('running');
  });

  it('da uno stato fermo si esce solo con un comando esplicito di ripresa', () => {
    const stopped: RunStateInfo[] = [
      play([['run.created'], ['run.started'], ['quota.exhausted', {}]]),
      play([['run.created'], ['run.started'], ['error', { blocking: true }]]),
      play([['run.created'], ['run.started'], ['run.interrupted', { reason: 'user' }]]),
      play([['run.created'], ['run.started'], ['turn.completed']]),
    ];
    const others: EventType[] = ['run.started', 'turn.completed', 'message.completed', 'tool.started', 'tool.completed', 'usage.updated', 'quota.updated', 'session.started', 'session.ended', 'intervention.resolved', 'approval.requested', 'question.asked'];
    for (const s of stopped) {
      for (const t of others) expect(reduceRunState(s, t, {}).state).toBe(s.state);
      expect(reduceRunState(s, 'run.resumed', {}).state).toBe('queued');
    }
  });

  it('il silenzio non è un blocco: senza eventi lo stato non cambia', () => {
    const s = play([['run.created'], ['run.started']]);
    expect(reduceRunState(s, 'message.completed', { text: 'x' }).state).toBe('running');
  });
});

describe('runner con il motore finto', () => {
  it('approvazione: stato rosso, voce in coda, risposta, prosegue', async () => {
    const d = makeDevice('a');
    const runId = newRun(d, 'approval');
    await waitState(d, runId, 'waiting_user');
    const open = d.store.openInterventions();
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({ run_id: runId, kind: 'approval', status: 'open' });
    await d.runner.answer(open[0].request_id, { kind: 'allow' });
    await waitState(d, runId, 'completed');
    expect(d.store.openInterventions()).toHaveLength(0);
    const types = d.store.runEvents(d.store.deviceId, runId).map((e) => e.type);
    expect(types).toContain('intervention.resolved');
    expect(types.filter((t) => t === 'message.completed')).toHaveLength(1);
  });

  it('domanda: la risposta arriva all\'agente', async () => {
    const d = makeDevice('a');
    const runId = newRun(d, 'question');
    await waitState(d, runId, 'waiting_user');
    const [q] = d.store.openInterventions();
    expect(q.kind).toBe('question');
    await d.runner.answer(q.request_id, { kind: 'answer', text: 'B' });
    await waitState(d, runId, 'completed');
    const last = d.store.runEvents(d.store.deviceId, runId).filter((e) => e.type === 'message.completed').pop()!;
    expect(JSON.parse(last.payload).text).toContain('Uso: B');
  });

  it('quota esaurita: stato rosso con orario di azzeramento, nessuna ripresa automatica', async () => {
    const d = makeDevice('a');
    const runId = newRun(d, 'quota');
    await waitState(d, runId, 'quota_exhausted');
    const run = d.store.ownRun(runId)!;
    expect(JSON.parse(run.state_detail!).resetsAt).toBeGreaterThan(Date.now() / 1000);
    await new Promise((r) => setTimeout(r, 100));
    expect(stateOf(d, runId)).toBe('quota_exhausted');
    expect(d.fake.started).toHaveLength(1);
    d.runner.resume(runId);
    await waitState(d, runId, 'completed');
    expect(d.fake.started).toHaveLength(2);
  });

  it('errore bloccante e fine anomala del processo: stato rosso con messaggio', async () => {
    const d = makeDevice('a');
    const e = newRun(d, 'error');
    await waitState(d, e, 'error');
    expect(JSON.parse(d.store.ownRun(e)!.state_detail!).message).toContain('Errore simulato');
    const c = newRun(d, 'crash');
    await waitState(d, c, 'error');
    expect(JSON.parse(d.store.ownRun(c)!.state_detail!).message).toContain('terminato senza completare');
  });

  it('interruzione e ripresa esplicita conservano la cronologia', async () => {
    const d = makeDevice('a');
    const runId = newRun(d, 'long');
    await waitState(d, runId, 'running');
    await d.runner.interrupt(runId);
    await waitState(d, runId, 'interrupted');
    const before = d.store.runEvents(d.store.deviceId, runId).length;
    d.runner.resume(runId, 'continua');
    await waitState(d, runId, 'completed');
    const events = d.store.runEvents(d.store.deviceId, runId);
    expect(events.length).toBeGreaterThan(before);
    expect(events.slice(0, before).map((e) => e.seq)).toEqual(d.store.runEvents(d.store.deviceId, runId).slice(0, before).map((e) => e.seq));
    expect(d.fake.started[1].prompt).toBe('continua');
  });

  it('al massimo due esecuzioni attive: la terza resta in coda e parte quando c\'è posto', async () => {
    const d = makeDevice('a');
    const a = newRun(d, 'long');
    const b = newRun(d, 'approval');
    const c = newRun(d, 'simple');
    await waitState(d, a, 'running');
    await waitState(d, b, 'waiting_user');
    await new Promise((r) => setTimeout(r, 50));
    expect(stateOf(d, c)).toBe('queued');
    await d.runner.interrupt(a);
    await waitState(d, c, 'completed');
    expect(stateOf(d, b)).toBe('waiting_user');
  });

  it('uscita e riavvio: nessuna esecuzione riparte da sola', async () => {
    const d = makeDevice('a');
    const a = newRun(d, 'long');
    const b = newRun(d, 'approval');
    await waitState(d, a, 'running');
    await waitState(d, b, 'waiting_user');
    d.runner.shutdown();
    expect(stateOf(d, a)).toBe('interrupted');
    expect(stateOf(d, b)).toBe('interrupted');
    expect(d.store.openInterventions()).toHaveLength(0);
    const started = d.fake.started.length;
    // Nuovo avvio dell'app sullo stesso archivio.
    const again = makeDevice('a2');
    expect(again.runner.recoverOnStartup()).toBe(0);
    await new Promise((r) => setTimeout(r, 50));
    expect(d.fake.started.length).toBe(started);
    expect(JSON.parse(d.store.ownRun(a)!.state_detail!).reason).toBe('app_exit');
  });

  it('dopo un arresto anomalo le esecuzioni rimaste attive risultano interrotte', async () => {
    const d = makeDevice('a');
    // Simula un registro lasciato a metà: esecuzione in corso senza processo.
    d.store.append('run.created', { title: 't', objective: 'o', engine: 'fake', model: 'fake-simple', billing: 'subscription', cwd: d.workDir }, 'run_x');
    d.store.append('run.started', {}, 'run_x');
    expect(stateOf(d, 'run_x')).toBe('running');
    expect(d.runner.recoverOnStartup()).toBe(1);
    expect(stateOf(d, 'run_x')).toBe('interrupted');
    await waitFor(() => true);
    expect(d.fake.started).toHaveLength(0);
  });
});
