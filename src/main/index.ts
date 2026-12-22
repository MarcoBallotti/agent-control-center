import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerSaveBlocker, safeStorage, shell, Tray } from 'electron';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CCA_METHODS, type CcaMethod } from '../core/api';
import type { StoredEvent } from '../core/types';
import { AppCore } from './app-core';

// Un profilo separato permette di avviare due istanze sullo stesso computer per provare la stanza.
const profile = (process.env.CCA_PROFILE ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
app.setName('Centro di controllo agenti');
app.setPath('userData', join(app.getPath('appData'), 'centro-controllo-agenti' + (profile ? `-${profile}` : '')));

if (!app.requestSingleInstanceLock()) app.quit();

let core: AppCore | null = null;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let quitting = false;
let blockerId: number | null = null;

function trayIcon() {
  // Icona generata: un cerchio pieno, in formato "template" su macOS.
  const size = 32;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++)
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x - size / 2 + 0.5, y - size / 2 + 0.5);
      const a = d < 9 ? 255 : d < 13 && d > 11 ? 255 : 0;
      const i = (y * size + x) * 4;
      buf[i] = 0; buf[i + 1] = 0; buf[i + 2] = 0; buf[i + 3] = a;
    }
  const img = nativeImage.createFromBitmap(buf, { width: size, height: size, scaleFactor: 2 });
  if (process.platform === 'darwin') img.setTemplateImage(true);
  return img;
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1480, height: 920, minWidth: 1100, minHeight: 680,
    backgroundColor: '#0b0e13',
    title: 'Centro di controllo agenti' + (profile ? ` — ${profile}` : ''),
    show: false,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), contextIsolation: true, sandbox: true, nodeIntegration: false },
  });
  win.once('ready-to-show', () => win?.show());
  // Chiudere la finestra lascia l'app nella barra di sistema e gli agenti in esecuzione.
  win.on('close', (e) => {
    if (quitting) return;
    e.preventDefault();
    win?.hide();
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  else void win.loadFile(join(__dirname, '../renderer/index.html'));
}

function showWindow(): void {
  if (!win) createWindow();
  win?.show();
  win?.focus();
}

function updatePowerBlocker(): void {
  const active = (core?.activeRuns() ?? 0) > 0;
  if (active && blockerId === null) blockerId = powerSaveBlocker.start('prevent-app-suspension');
  else if (!active && blockerId !== null) {
    powerSaveBlocker.stop(blockerId);
    blockerId = null;
  }
}

function notifyAttention(ev: StoredEvent): void {
  if (!core?.snapshot().settings.notifications || !Notification.isSupported()) return;
  const run = ev.run_id ? core.store.ownRun(ev.run_id) : undefined;
  const p = JSON.parse(ev.payload);
  const title =
    ev.type === 'approval.requested' ? 'Un agente chiede un permesso'
    : ev.type === 'question.asked' ? 'Un agente ha una domanda'
    : ev.type === 'quota.exhausted' ? 'Quota esaurita'
    : 'Un agente si è fermato per un errore';
  const body = `${run?.title ?? ''}\n${ev.type === 'approval.requested' ? p.toolName ?? '' : ev.type === 'question.asked' ? p.question ?? '' : p.message ?? ''}`.trim().slice(0, 240);
  const n = new Notification({ title, body });
  n.on('click', () => {
    showWindow();
    win?.webContents.send('cca:event', 'focus-run', { runId: ev.run_id });
  });
  n.show();
}

void app.whenReady().then(async () => {
  core = new AppCore({
    dataDir: app.getPath('userData'),
    cipher: { available: () => safeStorage.isEncryptionAvailable(), encrypt: (t) => safeStorage.encryptString(t), decrypt: (d) => safeStorage.decryptString(d) },
    mcpLauncher: { command: process.execPath, serverScript: join(__dirname, 'mcp-server.js') },
    platform: process.platform,
    version: app.getVersion(),
    fakeEngine: process.env.CCA_FAKE_ENGINE === '1',
    chooseDirectory: (title) => {
      const r = dialog.showOpenDialogSync(win!, { title, properties: ['openDirectory', 'createDirectory'] });
      return r?.[0] ?? null;
    },
    openPath: (p) => void shell.openPath(p),
  });

  let pending: NodeJS.Timeout | null = null;
  core.on('changed', () => {
    updatePowerBlocker();
    if (pending) return;
    pending = setTimeout(() => {
      pending = null;
      win?.webContents.send('cca:event', 'changed', null);
    }, 60);
  });
  core.on('delta', (d) => win?.webContents.send('cca:event', 'delta', d));
  core.on('problem', (message) => win?.webContents.send('cca:event', 'problem', { message }));
  core.on('attention', notifyAttention);

  // Ponte IPC ristretto: l'interfaccia può chiamare soltanto i metodi dell'elenco.
  ipcMain.handle('cca:call', async (_e, method: CcaMethod, args: unknown[]) => {
    if (!CCA_METHODS.includes(method)) throw new Error(`Metodo non consentito: ${String(method)}`);
    return await (core as any)[method](...(Array.isArray(args) ? args : []));
  });

  await core.init();
  createWindow();

  tray = new Tray(trayIcon());
  tray.setToolTip('Centro di controllo agenti');
  tray.setContextMenu(Menu.buildFromTemplate([{ label: 'Apri', click: showWindow }, { type: 'separator' }, { label: 'Esci e interrompi le esecuzioni', click: () => app.quit() }]));
  tray.on('click', showWindow);

  if (process.env.CCA_DEV_SCRIPT) void runDevScript(process.env.CCA_DEV_SCRIPT);
});

app.on('second-instance', showWindow);
app.on('activate', showWindow);
app.on('window-all-closed', () => { /* l'app resta nella barra di sistema */ });
app.on('before-quit', (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  void (core?.shutdown() ?? Promise.resolve()).finally(() => app.exit(0));
});

/**
 * Solo per lo sviluppo: esegue un elenco di azioni (chiamate all'API, attese, schermate) letto da un file JSON.
 * Serve a verificare l'app senza intervento manuale. È attivo solo se la variabile CCA_DEV_SCRIPT è impostata.
 */
async function runDevScript(file: string): Promise<void> {
  const steps = JSON.parse(readFileSync(file, 'utf8')) as any[];
  const log: any[] = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const vars: Record<string, any> = {};
  const subst = (v: any): any =>
    typeof v === 'string' ? v.replace(/\$\{([\w.]+)\}/g, (_m, k: string) => String(k.split('.').reduce((o: any, key) => o?.[key], vars) ?? ''))
    : Array.isArray(v) ? v.map(subst)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]))
    : v;
  await sleep(1500);
  for (const raw of steps) {
    const step = subst(raw);
    try {
      if (step.wait) await sleep(step.wait);
      else if (step.call) {
        const r = await (core as any)[step.call](...(step.args ?? []));
        if (step.as) vars[step.as] = r;
        log.push({ call: step.call, result: step.quiet ? undefined : r });
      } else if (step.waitFor) {
        const t0 = Date.now();
        let ok = false;
        while (Date.now() - t0 < (step.timeout ?? 60000)) {
          const snap = core!.snapshot() as any;
          vars.snap = snap;
          // eslint-disable-next-line no-new-func
          if (new Function('s', 'v', 'core', `return (${step.waitFor})`)(snap, vars, core)) { ok = true; break; }
          await sleep(200);
        }
        log.push({ waitFor: step.waitFor, ok, ms: Date.now() - t0 });
      } else if (step.eval) {
        // eslint-disable-next-line no-new-func
        const r = new Function('s', 'v', 'core', `return (${step.eval})`)(core!.snapshot(), vars, core);
        if (step.as) vars[step.as] = r;
        log.push({ eval: step.eval, result: r });
      } else if (step.save) {
        // eslint-disable-next-line no-new-func
        const value = new Function('s', 'v', 'core', `return (${step.value})`)(core!.snapshot(), vars, core);
        mkdirSync(dirname(step.save), { recursive: true });
        writeFileSync(step.save, JSON.stringify(value));
      } else if (step.load) {
        const t0 = Date.now();
        while (!existsSync(step.load) && Date.now() - t0 < (step.timeout ?? 60000)) await sleep(200);
        vars[step.as] = JSON.parse(readFileSync(step.load, 'utf8'));
      } else if (step.ui) {
        win?.webContents.send('cca:event', 'dev-ui', step.ui);
        await sleep(400);
      } else if (step.screenshot) {
        await sleep(350);
        const img = await win!.webContents.capturePage();
        mkdirSync(dirname(step.screenshot), { recursive: true });
        writeFileSync(step.screenshot, img.toPNG());
        log.push({ screenshot: step.screenshot });
      } else if (step.quit) {
        if (step.log) writeFileSync(step.log, JSON.stringify(log, null, 2));
        app.quit();
        return;
      }
    } catch (e: any) {
      log.push({ step: raw, error: String(e?.message ?? e) });
    }
    if (step.log && !step.quit) writeFileSync(step.log, JSON.stringify(log, null, 2));
  }
}

