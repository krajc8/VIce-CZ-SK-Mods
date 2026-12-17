import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import path from 'node:path';
import type { ActionResult, AppInfo, PortCzech, PortInfo, Progress, Settings } from '../shared/types';
import { APP_REPO, findMod, knownPorts, loadCatalog } from './catalog';
import { autoUpdateCzech, czechInfo, czechState, disableCzech, installCzech } from './czech';
import { exists, isDir } from './fsutil';
import { applyPlan, cancelPlan, checkDeps, cleanupWork, fixDeps, listInstalled, planInstall, runTool, uninstall } from './modinstall';
import { scanPorts } from './ports';
import { appUpdateState, checkAppUpdate, installAppUpdate, onAppUpdate, startUpdateTimer } from './selfupdate';
import { dataDir, isFirstRun, loadSettings, saveSettings } from './settings';

let win: BrowserWindow | null = null;

// skúška (npm run smoke): vlastný dočasný priečinok s dátami, aby sa nedotkla skutočných nastavení
const SMOKE = process.env['VICEMODS_SMOKE'] ?? '';
if (SMOKE) app.setPath('userData', path.join(SMOKE, 'userData'));

function send(channel: string, payload: unknown): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const progress = (p: Progress): void => send('progress', p);

let portsCache: { key: string; list: PortInfo[] } | null = null;

async function ports(force = false): Promise<PortInfo[]> {
  const s = await loadSettings();
  const key = JSON.stringify([s.portRoots, s.portOverrides]);
  if (!force && portsCache?.key === key) return portsCache.list;
  if (knownPorts().length === 0) await loadCatalog(s.lang, false).catch(() => undefined);
  const list = await scanPorts(s, knownPorts());
  portsCache = { key, list };
  return list;
}

async function portByDir(dir: string): Promise<PortInfo | null> {
  return (await ports()).find((p) => p.dir.toLowerCase() === dir.toLowerCase()) ?? null;
}

async function activePort(s: Settings): Promise<PortInfo | null> {
  const list = await ports();
  return list.find((p) => p.dir.toLowerCase() === s.activePort.toLowerCase()) ?? list[0] ?? null;
}

function registerIpc(): void {
  ipcMain.handle('app:info', async (): Promise<AppInfo> => {
    await loadSettings();
    return { version: app.getVersion(), repo: APP_REPO, dataDir: dataDir(), firstRun: isFirstRun() };
  });
  ipcMain.handle('settings:get', () => loadSettings());
  ipcMain.handle('settings:save', async (_e, s: Settings) => {
    const saved = await saveSettings(s);
    portsCache = null;
    return saved;
  });
  ipcMain.handle('dialog:folder', async (_e, title: string, current: string) => {
    const opts = { title, properties: ['openDirectory' as const], ...(current && exists(current) ? { defaultPath: current } : {}) };
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return r.canceled ? null : (r.filePaths[0] ?? null);
  });
  ipcMain.handle('ports:list', () => ports(true));
  ipcMain.handle('catalog:get', async (_e, force: boolean) => loadCatalog((await loadSettings()).lang, force));
  ipcMain.handle('mods:installed', () => listInstalled());
  ipcMain.handle('mods:plan', async (_e, modId: string, taskId: string) => {
    const s = await loadSettings();
    const mod = await findMod(s.lang, modId);
    if (!mod) return { ok: false, message: modId } satisfies ActionResult;
    return planInstall(mod, await activePort(s), s, knownPorts(), taskId, progress);
  });
  ipcMain.handle('mods:apply', async (_e, planId: string) => applyPlan(planId, await loadSettings(), progress));
  ipcMain.handle('mods:deps', async (_e, modId: string, portDir: string) =>
    checkDeps(modId, await portByDir(portDir), (await loadSettings()).lang),
  );
  ipcMain.handle('mods:fixDeps', async (_e, modId: string, portDir: string, taskId: string) =>
    fixDeps(modId, await portByDir(portDir), await loadSettings(), taskId, progress),
  );
  ipcMain.handle('mods:cancel', (_e, planId: string) => cancelPlan(planId));
  ipcMain.handle('mods:uninstall', async (_e, modId: string, portDir: string) => {
    const s = await loadSettings();
    return uninstall(modId, portDir, await portByDir(portDir), s.lang);
  });
  ipcMain.handle('mods:run', async (_e, modId: string) => runTool(modId, (await loadSettings()).lang));
  ipcMain.handle('czech:info', (_e, force: boolean) => czechInfo(force));
  ipcMain.handle('czech:states', async (): Promise<PortCzech[]> => {
    const out: PortCzech[] = [];
    for (const p of await ports()) out.push({ port: p.dir, state: await czechState(p) });
    return out;
  });
  ipcMain.handle('czech:install', async (_e, portDir: string, taskId: string) => {
    const s = await loadSettings();
    const p = await portByDir(portDir);
    return p ? installCzech(p, s.lang, taskId, progress) : { ok: false, message: portDir };
  });
  ipcMain.handle('czech:disable', async (_e, portDir: string) => {
    const s = await loadSettings();
    const p = await portByDir(portDir);
    return p ? disableCzech(p, s.lang) : { ok: false, message: portDir };
  });
  ipcMain.handle('update:get', () => appUpdateState());
  ipcMain.handle('update:check', () => checkAppUpdate());
  ipcMain.handle('update:install', () => installAppUpdate());
  ipcMain.handle('shell:folder', async (_e, dir: string) => {
    if (await isDir(dir)) await shell.openPath(dir);
    else if (exists(dir)) shell.showItemInFolder(dir);
  });
  ipcMain.handle('shell:url', async (_e, url: string) => {
    if (/^https:\/\//i.test(url)) await shell.openExternal(url);
  });
}

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0f1117',
    title: 'VIce-CZ-SK Mods',
    icon: path.join(__dirname, '..', 'r', 'renderer', 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  // odkazy z popisov modov sa otvárajú v prehliadači, nie v programe
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  void win.loadFile(path.join(__dirname, '..', 'r', 'renderer', 'index.html'));
}

async function startupTasks(): Promise<void> {
  const s = await loadSettings();
  if (!s.czechAutoUpdate || s.portRoots.length === 0) return;
  const msg = await autoUpdateCzech(await ports(), s.lang, progress);
  if (msg) send('notice', msg);
}

if (!SMOKE && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(null);
    registerIpc();
    onAppUpdate((u) => send('app-update', u));
    await cleanupWork();
    createWindow();
    if (SMOKE && win) {
      const w = win;
      w.webContents.once('did-finish-load', () => void import('./smoke').then((m) => m.runSmoke(w, SMOKE)));
      return;
    }
    startUpdateTimer();
    win?.webContents.once('did-finish-load', () => void startupTasks());
  });
  app.on('window-all-closed', () => app.quit());
}
