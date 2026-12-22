import { describe, expect, it } from 'vitest';
import { canStartApiRun, computeBudget } from '../src/core/budget';
import { buildClaudeArgs, buildClaudeEnv } from '../src/engines/claude-code';
import { link, makeDevice, newRun, synced, waitState } from './helpers';

const api = (costUsd: number, state: any = 'completed', maxBudgetUsd: number | null = 1) => ({ billing: 'api' as const, costUsd, maxBudgetUsd, state });

describe('budget API della stanza', () => {
  it('avvisi al 75% e al 90%, blocco al 100%', () => {
    expect(computeBudget(20, [api(14.99)]).level).toBe('ok');
    expect(computeBudget(20, [api(15)]).level).toBe('warn75');
    expect(computeBudget(20, [api(17.99)]).level).toBe('warn75');
    expect(computeBudget(20, [api(18)]).level).toBe('warn90');
    expect(computeBudget(20, [api(20)]).level).toBe('blocked');
    expect(canStartApiRun(computeBudget(20, [api(20)]), 0.5)).toMatchObject({ ok: false });
  });

  it('le esecuzioni con abbonamento non contano e non vengono mai bloccate', () => {
    const s = computeBudget(20, [api(20), { billing: 'subscription', costUsd: 500, maxBudgetUsd: null, state: 'completed' }]);
    expect(s.spentUsd).toBe(20);
  });

  it('ogni avvio dichiara un tetto e non può superare il residuo', () => {
    const s = computeBudget(20, [api(19)]);
    expect(s.remainingUsd).toBe(1);
    expect(canStartApiRun(s, null)).toMatchObject({ ok: false });
    expect(canStartApiRun(s, 0)).toMatchObject({ ok: false });
    expect(canStartApiRun(s, 1.5)).toMatchObject({ ok: false });
    expect(canStartApiRun(s, 1)).toEqual({ ok: true });
  });

  it('due esecuzioni contemporanee: il tetto di quella in corso resta impegnato', () => {
    const s = computeBudget(20, [api(10), api(0.2, 'running', 6)]);
    expect(s.spentUsd).toBeCloseTo(10.2);
    expect(s.reservedUsd).toBeCloseTo(5.8);
    expect(s.remainingUsd).toBeCloseTo(4);
    expect(canStartApiRun(s, 4.5)).toMatchObject({ ok: false });
    expect(canStartApiRun(s, 4)).toEqual({ ok: true });
  });

  it('il runner somma la spesa propria e quella sincronizzata dell\'altra persona', async () => {
    const mac = makeDevice('mac', { budgetUsd: 0.05 });
    const win = makeDevice('win', { budgetUsd: 0.05 });
    // Ogni turno del motore finto costa 0,01 $.
    const w1 = newRun(win, 'simple', { billing: 'api', maxBudgetUsd: 0.01 });
    const w2 = newRun(win, 'simple', { billing: 'api', maxBudgetUsd: 0.01 });
    await waitState(win, w1, 'completed');
    await waitState(win, w2, 'completed');
    const m1 = newRun(mac, 'simple', { billing: 'api', maxBudgetUsd: 0.01 });
    await waitState(mac, m1, 'completed');
    expect(mac.runner.budget().spentUsd).toBeCloseTo(0.01);

    const l = link(mac, win);
    await synced(mac, win);
    expect(mac.runner.budget().spentUsd).toBeCloseTo(0.03);
    expect(win.runner.budget().spentUsd).toBeCloseTo(0.03);
    expect(mac.runner.budget().remainingUsd).toBeCloseTo(0.02);

    // Due avvii contemporanei: il secondo vede il tetto impegnato dal primo.
    const a = newRun(mac, 'approval', { billing: 'api', maxBudgetUsd: 0.015 });
    await waitState(mac, a, 'waiting_user');
    expect(() => newRun(mac, 'simple', { billing: 'api', maxBudgetUsd: 0.01 })).toThrow(/supera il budget residuo/);
    // L'altra persona vede lo stesso impegno, perché l'avvio è un evento sincronizzato.
    await synced(mac, win);
    expect(() => newRun(win, 'simple', { billing: 'api', maxBudgetUsd: 0.01 })).toThrow(/supera il budget residuo/);
    await mac.runner.answer(mac.store.openInterventions()[0].request_id, { kind: 'allow' });
    await waitState(mac, a, 'completed');

    const m2 = newRun(mac, 'simple', { billing: 'api', maxBudgetUsd: 0.01 });
    await waitState(mac, m2, 'completed');
    await synced(mac, win);
    expect(mac.runner.budget()).toMatchObject({ level: 'blocked' });
    expect(win.runner.budget()).toMatchObject({ level: 'blocked' });
    expect(() => newRun(win, 'simple', { billing: 'api', maxBudgetUsd: 0.01 })).toThrow(/esaurito/);
    // Le esecuzioni con abbonamento non sono toccate.
    const sub = newRun(win, 'simple');
    await waitState(win, sub, 'completed');
    l.disconnect();
  });

  it('senza connessione vale l\'ultima spesa nota dell\'altra persona', async () => {
    const mac = makeDevice('mac', { budgetUsd: 0.05 });
    const win = makeDevice('win', { budgetUsd: 0.05 });
    const l = link(mac, win);
    const w1 = newRun(win, 'simple', { billing: 'api', maxBudgetUsd: 0.01 });
    await waitState(win, w1, 'completed');
    await synced(mac, win);
    l.disconnect();
    const w2 = newRun(win, 'simple', { billing: 'api', maxBudgetUsd: 0.01 });
    await waitState(win, w2, 'completed');
    expect(mac.runner.budget().spentUsd).toBeCloseTo(0.01);
    expect(win.runner.budget().spentUsd).toBeCloseTo(0.02);
  });

  it('un avvio API richiede un tetto', () => {
    const d = makeDevice('a');
    expect(() => newRun(d, 'simple', { billing: 'api' })).toThrow(/spesa massima/);
  });
});

describe('credenziali', () => {
  const dirty = {
    PATH: '/usr/bin', HOME: '/home/x', USER: 'x',
    ANTHROPIC_API_KEY: 'sk-ant-ambiente', ANTHROPIC_AUTH_TOKEN: 'tok', ANTHROPIC_BASE_URL: 'http://proxy', CLAUDE_CODE_OAUTH_TOKEN: 'oauth',
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'sdk', CLAUDE_AGENT_SDK_VERSION: '1',
  };

  it('un\'esecuzione con abbonamento non riceve mai la chiave API nell\'ambiente', () => {
    const env = buildClaudeEnv(dirty, { billing: 'subscription', apiKey: 'sk-ant-stanza' });
    expect(Object.keys(env).filter((k) => /^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE|CLAUDE_AGENT_SDK_)/.test(k))).toEqual([]);
    expect(JSON.stringify(env)).not.toContain('sk-ant');
    expect(env.HOME).toBe('/home/x');
  });

  it('un\'esecuzione API riceve solo la chiave della stanza, non quella trovata nell\'ambiente', () => {
    const env = buildClaudeEnv(dirty, { billing: 'api', apiKey: 'sk-ant-stanza' });
    expect(env.ANTHROPIC_API_KEY).toBe('sk-ant-stanza');
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(() => buildClaudeEnv(dirty, { billing: 'api', apiKey: null })).toThrow();
  });

  it('il runner consegna la chiave soltanto alle esecuzioni API', async () => {
    const d = makeDevice('a', { apiKey: 'sk-ant-stanza' });
    const sub = newRun(d, 'simple');
    const paid = newRun(d, 'simple', { billing: 'api', maxBudgetUsd: 0.5 });
    await waitState(d, sub, 'completed');
    await waitState(d, paid, 'completed');
    const bySub = d.fake.started.find((s) => s.runId === sub)!;
    const byApi = d.fake.started.find((s) => s.runId === paid)!;
    expect(bySub.apiKey).toBeNull();
    expect(bySub.maxBudgetUsd).toBeNull();
    expect(byApi.apiKey).toBe('sk-ant-stanza');
    expect(byApi.maxBudgetUsd).toBe(0.5);
    // La chiave non finisce mai nel registro degli eventi.
    expect(JSON.stringify(d.store.db.prepare('SELECT payload FROM events').all())).not.toContain('sk-ant-stanza');
  });

  it('il tetto di spesa viene passato al motore solo per le esecuzioni API', () => {
    const base = { runId: 'r', cwd: '/', prompt: 'p', model: 'sonnet', tmpDir: '/tmp' };
    expect(buildClaudeArgs({ ...base, billing: 'api', maxBudgetUsd: 0.5 }, null, null)).toEqual(expect.arrayContaining(['--max-budget-usd', '0.50', '--model', 'sonnet']));
    expect(buildClaudeArgs({ ...base, billing: 'subscription', maxBudgetUsd: 0.5 }, null, null)).not.toContain('--max-budget-usd');
    expect(buildClaudeArgs({ ...base, billing: 'subscription' }, '/tmp/mcp.json', 'sess-1')).toEqual(expect.arrayContaining(['--mcp-config', '/tmp/mcp.json', '--permission-prompt-tool', 'mcp__cca__approve', '--resume', 'sess-1']));
  });
});
