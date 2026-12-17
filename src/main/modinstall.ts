import { app, shell } from 'electron';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { compatOf } from '../shared/compat';
import { t } from '../shared/i18n';
import type {
  ActionResult,
  CatalogMod,
  DepIssue,
  InstallKind,
  InstallPlan,
  InstalledFile,
  InstalledMod,
  InstallRule,
  Lang,
  PlanEntry,
  PortInfo,
  PortRef,
  Progress,
  Settings,
} from '../shared/types';
import { findMod, knownPorts, libraryRules, loadCatalog } from './catalog';
import { classify, isArchive, pickAsset, rootTarget, targetBase } from './classify';
import { analyzeDeps, disabledByAuthor, installVcRedist, vcRedistPresent, type DepContext } from './deps';
import {
  errorText,
  exists,
  extractArchive,
  isInside,
  isRecord,
  readJson,
  runningProcesses,
  safeName,
  sha256File,
  stamp,
  str,
  strList,
  walkFiles,
  writeJson,
} from './fsutil';
import { download, giteaRelease, githubRelease, gitlabRelease, type RemoteRelease } from './net';
import { toolsDir } from './settings';

export type ProgressSink = (p: Progress) => void;

const KINDS: readonly InstallKind[] = ['mods', 'plugins', 'scripts', 'root', 'tool', 'script', 'manual'];
const BACKUP_SUFFIX = '.vicemods-bak';

// ---------- záznam nainštalovaných modov ----------

function recordFile(): string {
  return path.join(app.getPath('userData'), 'installed.json');
}

function parseInstalled(v: unknown): InstalledMod[] {
  if (!Array.isArray(v)) return [];
  const out: InstalledMod[] = [];
  for (const m of v) {
    if (!isRecord(m) || !Array.isArray(m['files'])) continue;
    const kind = KINDS.find((k) => k === m['kind']) ?? 'mods';
    const files: InstalledFile[] = m['files']
      .filter(isRecord)
      .map((f) => ({ path: str(f['path']), sha256: str(f['sha256']), backup: str(f['backup']) }))
      .filter((f) => f.path);
    out.push({
      id: str(m['id']),
      name: str(m['name']),
      version: str(m['version']),
      kind,
      port: str(m['port']),
      installedAt: str(m['installedAt']),
      files,
      toolDir: str(m['toolDir']),
      uninstallCmd: strList(m['uninstallCmd']),
      uninstallOk: Array.isArray(m['uninstallOk']) ? m['uninstallOk'].filter((x): x is number => Number.isInteger(x)) : [0],
    });
  }
  return out;
}

export async function listInstalled(): Promise<InstalledMod[]> {
  return parseInstalled(await readJson(recordFile()));
}

async function saveInstalled(list: InstalledMod[]): Promise<void> {
  await writeJson(recordFile(), list);
}

const samePort = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// ---------- pomocné ----------

/** Beží hra alebo port? (vtedy sa súbory v jeho priečinku nemenia) */
export async function gameRunning(port: PortInfo | null): Promise<boolean> {
  const procs = await runningProcesses();
  if (procs.has('game_scarlett_master.exe')) return true;
  // ktorýkoľvek známy port (nielen vybraný) – hra beží aj z iného priečinka
  for (const name of procs) {
    if (/^(larp|vodka|vodka-rdna|victory[\w-]*|nvictory[\w-]*)\.exe$/.test(name)) return true;
  }
  return port?.exe ? procs.has(path.basename(port.exe).toLowerCase()) : false;
}

function workRoot(): string {
  return path.join(app.getPath('userData'), 'work');
}

/** Obal balíka (jediný priečinok, vedľa neho len návody) sa zloží. Priečinky mods/plugins/scripts/bin obalom nie sú. */
async function packageRoot(dir: string): Promise<string> {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const dirs = entries.filter((e) => e.isDirectory() && e.name !== '__MACOSX');
  const only = dirs.length === 1 ? dirs[0] : undefined;
  if (!only || /^(mods|plugins|scripts|bin)$/i.test(only.name)) return dir;
  const rest = entries.filter((e) => e !== only && e.name !== '__MACOSX');
  return rest.every((e) => e.isFile() && /\.(txt|md|pdf|html?|url)$|^(readme|license|licence)/i.test(e.name))
    ? packageRoot(path.join(dir, only.name))
    : dir;
}

async function resolveRelease(mod: CatalogMod): Promise<RemoteRelease | null> {
  const forge = mod.forge.toLowerCase();
  if (forge === 'github') {
    const tag = /\/releases\/tag\/([^/?#]+)/.exec(mod.release?.url ?? '')?.[1];
    return githubRelease(mod.repo, tag ? decodeURIComponent(tag) : '');
  }
  if (forge === 'gitlab') return gitlabRelease(mod.repoUrl);
  if (forge === 'codeberg' || forge === 'codefloe' || forge === 'gitea' || forge === 'forgejo') return giteaRelease(mod.repoUrl);
  return null;
}

// ---------- plán inštalácie ----------

interface PendingPlan {
  plan: InstallPlan;
  work: string;
  root: string;
  files: string[];
  port: PortInfo;
  createdAt: number;
  taskId: string;
  rule: InstallRule | null;
}

const pending = new Map<string, PendingPlan>();

async function dropPlan(id: string): Promise<void> {
  const p = pending.get(id);
  pending.delete(id);
  if (p) await fs.rm(p.work, { recursive: true, force: true }).catch(() => undefined);
}

export async function cancelPlan(id: string): Promise<void> {
  await dropPlan(id);
}

function isPlan(v: InstallPlan | ActionResult): v is InstallPlan {
  return 'planId' in v;
}
export { isPlan };

/**
 * Stiahne vydanie modu, overí ho, rozbalí do pracovného priečinka a pripraví zoznam súborov s cieľmi.
 * Nič sa ešte nezapisuje do portu – to až po potvrdení (applyPlan).
 */
export async function planInstall(
  mod: CatalogMod,
  port: PortInfo | null,
  s: Settings,
  ports: readonly PortRef[],
  taskId: string,
  sink: ProgressSink,
): Promise<InstallPlan | ActionResult> {
  const L: Lang = s.lang;
  if (!port) return { ok: false, message: t(L, 'warnNoPort') };
  for (const [id, p] of pending) if (Date.now() - p.createdAt > 30 * 60_000) await dropPlan(id);
  let release: RemoteRelease | null;
  try {
    release = await resolveRelease(mod);
  } catch (e) {
    return { ok: false, message: t(L, 'errDownload', { e: errorText(e) }) };
  }
  if (release === null && !['github', 'gitlab', 'codeberg', 'codefloe', 'gitea', 'forgejo'].includes(mod.forge.toLowerCase())) {
    return { ok: false, message: t(L, 'errForge', { forge: mod.forge }) };
  }
  const asset = release ? pickAsset(release.assets, mod.rule?.asset ?? '', port, mod.name) : null;
  if (!release || !asset) return { ok: false, message: t(L, 'errNoAsset') };

  const work = path.join(workRoot(), `${safeName(mod.id)}-${stamp()}`);
  const dl = path.join(work, 'dl', safeName(asset.name));
  let got: string;
  try {
    sink({ taskId, message: t(L, 'downloading', { name: asset.name }), received: 0, total: asset.size });
    got = await download(asset.url, dl, asset.size, (received, total) =>
      sink({ taskId, message: t(L, 'downloading', { name: asset.name }), received, total }),
    );
  } catch (e) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, message: t(L, 'errDownload', { e: errorText(e) }) };
  }
  sink({ taskId, message: t(L, 'verifying'), received: 0, total: 0 });
  const want = asset.sha256 || (release.assets.length === 1 ? (mod.release?.sha256 ?? '') : '');
  if (want && want !== got) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, message: t(L, 'errChecksum') };
  }

  const stage = path.join(work, 'x');
  try {
    if (isArchive(asset.name)) {
      sink({ taskId, message: t(L, 'extracting'), received: 0, total: 0 });
      await extractArchive(dl, stage);
    } else {
      await fs.mkdir(stage, { recursive: true });
      await fs.copyFile(dl, path.join(stage, safeName(asset.name)));
    }
  } catch (e) {
    await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
    return { ok: false, message: t(L, 'errInstall', { e: errorText(e) }) };
  }
  const root = await packageRoot(stage);
  const all = await walkFiles(root);
  for (const f of all) {
    if (!isInside(root, path.join(root, f))) {
      await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: t(L, 'errUnsafe', { p: f }) };
    }
  }

  // oficiálny inštalátor modu (len podľa pravidla z repozitára): súbory rozmiestni on sám
  const rule = mod.rule;
  let script = '';
  if (rule?.kind === 'script') {
    const file = rule.script[0] ?? '';
    const abs = path.join(root, ...file.split('/'));
    if (!file || !isInside(root, abs) || !exists(abs)) {
      await fs.rm(work, { recursive: true, force: true }).catch(() => undefined);
      return { ok: false, message: t(L, 'errNoInstaller', { file }) };
    }
    script = [file, ...rule.script.slice(1).map((a) => a.replace('{port}', port.dir))].join(' ');
  }
  const c = rule?.kind === 'script' ? { kind: 'script' as const, subdir: '', files: [] } : classify(all, mod.body, rule?.kind ?? null, port);
  const subdir = mod.rule?.subdir || c.subdir;
  const installed = (await listInstalled()).find((m) => m.id === mod.id && samePort(m.port, port.dir));
  const owned = new Set((installed?.files ?? []).map((f) => f.path.toLowerCase()));
  const toolTarget = path.join(toolsDir(s), safeName(mod.id));
  const base = c.kind === 'tool' ? toolTarget : c.kind === 'manual' ? '' : c.kind === 'script' ? port.dir : targetBase(c.kind, port, subdir);
  const entries: PlanEntry[] =
    c.kind === 'manual' || c.kind === 'script'
      ? []
      : c.files.map((f) => {
          const to = c.kind === 'root' && !subdir ? rootTarget(f, port) : path.join(base, ...f.split('/'));
          return { from: f, to, overwrite: exists(to) && !owned.has(to.toLowerCase()) && c.kind !== 'tool' };
        });

  const warnings: string[] = [];
  const compat = compatOf(mod, port, ports);
  if (compat === 'failed') warnings.push(t(L, 'warnFailed'));
  else if (compat === 'mixed') warnings.push(t(L, 'warnMixed'));
  else if (compat === 'unknown' && c.kind !== 'tool') warnings.push(t(L, 'warnUnknownCompat'));
  if (c.files.some((f) => /\.exe$/i.test(f))) warnings.push(t(L, 'warnExe'));
  if (mod.rule?.note) warnings.push(t(L, 'warnRule', { note: mod.rule.note }));
  const absFiles = c.files.map((f) => path.join(root, ...f.split('/')));
  if (await disabledByAuthor(absFiles)) warnings.push(t(L, 'warnDisabledByAuthor'));

  let deps: DepIssue[] = [];
  if (c.kind !== 'manual' && c.kind !== 'script') {
    try {
      const targets = [...new Set(entries.map((e) => path.dirname(e.to)))];
      deps = await analyzeDeps(absFiles, targets, mod, await depContext(port, L, mod.id));
    } catch {
      deps = [];
    }
  }

  const plan: InstallPlan = {
    planId: randomUUID(),
    modId: mod.id,
    modName: mod.name,
    version: release.tag || mod.release?.version || '',
    assetName: asset.name,
    kind: c.kind,
    targetDir: base,
    entries,
    warnings,
    downloadDir: path.dirname(dl),
    checksum: want ? 'verified' : 'none',
    deps,
    taskId,
    script,
  };
  pending.set(plan.planId, { plan, work, root, files: c.files, port, createdAt: Date.now(), taskId, rule });
  return plan;
}

// ---------- oficiálny inštalátor modu ----------

/** Dočasný priečinok s balíkom, z ktorého sa neskôr spustí aj odinštalovanie. */
function installerDir(s: Settings, modId: string, portDir: string): string {
  const tag = createHash('sha256').update(portDir.toLowerCase()).digest('hex').slice(0, 8);
  return path.join(toolsDir(s), '_instalatory', `${safeName(modId)}-${tag}`);
}

/**
 * Spustí inštalátor modu (.cmd/.bat/.ps1) bez otázok. Argumenty: {port} = priečinok portu.
 * Vráti '' pri úspechu, inak koniec výstupu inštalátora.
 */
function runInstaller(dir: string, cmd: readonly string[], portDir: string, okExit: readonly number[]): Promise<string> {
  const file = path.join(dir, ...(cmd[0] ?? '').split('/'));
  if (!cmd[0] || !isInside(dir, file) || !exists(file)) return Promise.resolve(`? ${cmd[0] ?? ''}`);
  const args = cmd.slice(1).map((a) => a.replace('{port}', portDir));
  const q = (x: string): string => `"${x.replace(/"/g, '')}"`;
  const isPs = /\.ps1$/i.test(file);
  const exe = isPs ? 'powershell.exe' : (process.env['ComSpec'] ?? 'cmd.exe');
  // cmd.exe: celý príkaz v úvodzovkách (/s), aby prešli cesty s medzerami
  const line = isPs
    ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file, ...args]
    : ['/d', '/s', '/c', `"${[q(file), ...args.map(q)].join(' ')}"`];
  return new Promise((resolve) => {
    const child = execFile(
      exe,
      line,
      { cwd: dir, windowsHide: true, windowsVerbatimArguments: !isPs, timeout: 10 * 60_000, maxBuffer: 16 * 1024 * 1024 },
      (err, out, errOut) => {
        const code = err ? (typeof err.code === 'number' ? err.code : -1) : 0;
        if (okExit.includes(code)) return resolve('');
        const tail = `${String(out)}\n${String(errOut)}`
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .slice(-4)
          .join(' | ');
        resolve(`exit ${code}${tail ? `: ${tail}` : ''}`);
      },
    );
    child.stdin?.end();
  });
}

// ---------- zápis a odinštalovanie ----------

async function backupPath(file: string): Promise<string> {
  const first = `${file}${BACKUP_SUFFIX}`;
  return exists(first) ? `${file}.${stamp()}${BACKUP_SUFFIX}` : first;
}

/** Odstráni prázdne priečinky od `dir` smerom hore, najviac po `stop` (ten ostane). */
async function pruneEmpty(dir: string, stop: string): Promise<void> {
  let cur = dir;
  // priečinky mods/plugins/scripts portu ostanú aj prázdne (port ich očakáva)
  while (isInside(stop, cur) && path.resolve(cur) !== path.resolve(stop) && !/^(mods|plugins|scripts|bin)$/i.test(path.basename(cur))) {
    try {
      await fs.rmdir(cur);
    } catch {
      return;
    }
    cur = path.dirname(cur);
  }
}

async function removeRecord(rec: InstalledMod): Promise<void> {
  if (rec.kind === 'script') {
    // odinštaluje vlastný inštalátor modu (on vie, čo zapísal)
    if (rec.uninstallCmd.length > 0 && rec.toolDir && exists(rec.toolDir)) {
      const err = await runInstaller(rec.toolDir, rec.uninstallCmd, rec.port, rec.uninstallOk);
      if (err) throw new Error(err);
    }
    if (rec.toolDir && exists(rec.toolDir)) await fs.rm(rec.toolDir, { recursive: true, force: true });
    return;
  }
  if (rec.kind === 'tool') {
    if (rec.toolDir && exists(rec.toolDir)) await fs.rm(rec.toolDir, { recursive: true, force: true });
    return;
  }
  for (const f of rec.files) {
    await fs.rm(f.path, { force: true });
    if (f.backup && exists(f.backup)) await fs.rename(f.backup, f.path);
    await pruneEmpty(path.dirname(f.path), rec.port);
  }
}

async function depContext(port: PortInfo, L: Lang, selfId: string): Promise<DepContext> {
  const cat = await loadCatalog(L, false);
  return {
    port,
    lang: L,
    mods: cat.mods,
    ports: cat.ports.length > 0 ? cat.ports : knownPorts(),
    libs: libraryRules(),
    installed: await listInstalled(),
    selfId,
  };
}

interface DepResult {
  ok: boolean;
  /** Čo sa doinštalovalo (mená pre správu). */
  done: string[];
  message: string;
}

/**
 * Doinštaluje to, čo modu chýba a dá sa získať automaticky: Visual C++ runtime a potrebné mody.
 * `chain` chráni pred cyklom (mod A potrebuje B, B potrebuje A).
 */
async function resolveDeps(
  issues: readonly DepIssue[],
  port: PortInfo,
  s: Settings,
  taskId: string,
  sink: ProgressSink,
  chain: readonly string[],
): Promise<DepResult> {
  const L = s.lang;
  const done: string[] = [];
  const auto = issues.filter((i) => i.state === 'auto');
  if (auto.some((i) => i.source === 'vcredist') && !vcRedistPresent()) {
    const msg = t(L, 'depVcInstalling');
    sink({ taskId, message: msg, received: 0, total: 0 });
    const err = await installVcRedist(path.join(workRoot(), `vcredist-${stamp()}`), L, (received, total) =>
      sink({ taskId, message: msg, received, total }),
    );
    if (err) return { ok: false, done, message: err };
    done.push('Microsoft Visual C++ Redistributable');
  }
  const modIds = [...new Set(auto.filter((i) => i.source === 'mod' && i.modId).map((i) => i.modId))];
  for (const id of modIds) {
    if (chain.includes(id)) continue;
    const dep = await findMod(L, id);
    if (!dep) return { ok: false, done, message: t(L, 'depModFailed', { name: id, e: '?' }) };
    sink({ taskId, message: t(L, 'depModInstalling', { name: dep.name }), received: 0, total: 0 });
    const plan = await planInstall(dep, port, s, knownPorts(), taskId, sink);
    if (!isPlan(plan)) return { ok: false, done, message: t(L, 'depModFailed', { name: dep.name, e: plan.message }) };
    if (plan.kind === 'manual' || plan.kind === 'tool') {
      await dropPlan(plan.planId);
      return { ok: false, done, message: t(L, 'depModManual', { name: dep.name }) };
    }
    const r = await applyPlanInner(plan.planId, s, sink, [...chain, id]);
    if (!r.ok) return { ok: false, done, message: t(L, 'depModFailed', { name: dep.name, e: r.message }) };
    done.push(dep.name);
  }
  return { ok: true, done, message: '' };
}

export async function applyPlan(planId: string, s: Settings, sink: ProgressSink = () => undefined): Promise<ActionResult> {
  const p = pending.get(planId);
  return applyPlanInner(planId, s, sink, p ? [p.plan.modId] : []);
}

async function applyPlanInner(planId: string, s: Settings, sink: ProgressSink, chain: readonly string[]): Promise<ActionResult> {
  const L = s.lang;
  const p = pending.get(planId);
  if (!p) return { ok: false, message: t(L, 'errPlanGone') };
  const { plan, port } = p;
  if (plan.kind === 'manual') {
    const dest = path.join(toolsDir(s), '_stiahnute', safeName(plan.modId));
    await fs.rm(dest, { recursive: true, force: true });
    await fs.mkdir(dest, { recursive: true });
    await fs.cp(plan.downloadDir, dest, { recursive: true });
    await dropPlan(planId);
    await shell.openPath(dest);
    return { ok: true, message: t(L, 'doneManual') };
  }
  if (plan.kind !== 'tool' && (await gameRunning(port))) return { ok: false, message: t(L, 'gameRunning') };
  // najprv knižnice a potrebné mody – bez nich by sa mod nenačítal
  const deps = await resolveDeps(plan.deps, port, s, p.taskId, sink, chain);
  if (!deps.ok) return { ok: false, message: t(L, 'depAbort', { e: deps.message }) };
  const extra = deps.done.length > 0 ? ` ${t(L, 'depDone', { list: deps.done.join(', ') })}` : '';
  const list = await listInstalled();
  const prevIdx = list.findIndex((m) => m.id === plan.modId && samePort(m.port, port.dir));
  const prev = prevIdx >= 0 ? list[prevIdx] : undefined;
  if (plan.kind === 'script') {
    const rule = p.rule;
    if (!rule) return { ok: false, message: t(L, 'errPlanGone') };
    // balík sa ponechá – z neho sa neskôr spustí aj odinštalovanie
    const keep = installerDir(s, plan.modId, port.dir);
    try {
      sink({ taskId: p.taskId, message: t(L, 'runningInstaller', { name: plan.modName }), received: 0, total: 0 });
      await fs.rm(keep, { recursive: true, force: true });
      await fs.mkdir(path.dirname(keep), { recursive: true });
      await fs.cp(p.root, keep, { recursive: true });
      const err = await runInstaller(keep, rule.script, port.dir, rule.okExit);
      if (err) return { ok: false, message: t(L, 'errInstaller', { e: err }) };
      if (prevIdx >= 0) list.splice(prevIdx, 1);
      list.push({
        id: plan.modId,
        name: plan.modName,
        version: plan.version,
        kind: 'script',
        port: port.dir,
        installedAt: new Date().toISOString(),
        files: [],
        toolDir: keep,
        uninstallCmd: rule.uninstall,
        uninstallOk: rule.okExit,
      });
      await saveInstalled(list);
      await dropPlan(planId);
      return { ok: true, message: t(L, 'doneInstall', { name: plan.modName }) + extra };
    } catch (e) {
      return { ok: false, message: t(L, 'errInstall', { e: errorText(e) }) };
    }
  }
  try {
    if (prev) {
      await removeRecord(prev);
      list.splice(prevIdx, 1);
    }
    const files: InstalledFile[] = [];
    if (plan.kind === 'tool') await fs.rm(plan.targetDir, { recursive: true, force: true });
    for (const e of plan.entries) {
      const src = path.join(p.root, ...e.from.split('/'));
      await fs.mkdir(path.dirname(e.to), { recursive: true });
      let backup = '';
      if (plan.kind !== 'tool' && exists(e.to)) {
        backup = await backupPath(e.to);
        await fs.rename(e.to, backup);
      }
      await fs.copyFile(src, e.to);
      files.push({ path: e.to, sha256: (await sha256File(e.to)) ?? '', backup });
    }
    list.push({
      id: plan.modId,
      name: plan.modName,
      version: plan.version,
      kind: plan.kind,
      port: port.dir,
      installedAt: new Date().toISOString(),
      files,
      toolDir: plan.kind === 'tool' ? plan.targetDir : '',
      uninstallCmd: [],
      uninstallOk: [0],
    });
    await saveInstalled(list);
    await dropPlan(planId);
    return { ok: true, message: t(L, 'doneInstall', { name: plan.modName }) + extra };
  } catch (e) {
    await saveInstalled(list).catch(() => undefined);
    return { ok: false, message: t(L, 'errInstall', { e: errorText(e) }) };
  }
}

export async function uninstall(modId: string, portDir: string, port: PortInfo | null, L: Lang): Promise<ActionResult> {
  const list = await listInstalled();
  const idx = list.findIndex((m) => m.id === modId && samePort(m.port, portDir));
  const rec = idx >= 0 ? list[idx] : undefined;
  if (!rec) return { ok: true, message: '' };
  if (rec.kind !== 'tool' && (await gameRunning(port))) return { ok: false, message: t(L, 'gameRunning') };
  try {
    await removeRecord(rec);
    list.splice(idx, 1);
    await saveInstalled(list);
    return { ok: true, message: t(L, 'doneUninstall', { name: rec.name }) };
  } catch (e) {
    return { ok: false, message: t(L, 'errInstall', { e: errorText(e) }) };
  }
}

async function depsOfInstalled(modId: string, port: PortInfo, L: Lang): Promise<DepIssue[]> {
  const rec = (await listInstalled()).find((m) => m.id === modId && samePort(m.port, port.dir));
  if (!rec || rec.kind === 'tool' || rec.kind === 'manual') return [];
  const files = rec.files.map((f) => f.path).filter((f) => exists(f));
  const mod = await findMod(L, modId);
  return analyzeDeps(files, [...new Set(files.map((f) => path.dirname(f)))], mod, await depContext(port, L, modId));
}

/** Čo chýba už nainštalovanému modu. */
export async function checkDeps(modId: string, port: PortInfo | null, L: Lang): Promise<DepIssue[]> {
  if (!port) return [];
  try {
    return await depsOfInstalled(modId, port, L);
  } catch {
    return [];
  }
}

/** Doinštaluje to, čo nainštalovanému modu chýba. */
export async function fixDeps(modId: string, port: PortInfo | null, s: Settings, taskId: string, sink: ProgressSink): Promise<ActionResult> {
  const L = s.lang;
  if (!port) return { ok: false, message: t(L, 'warnNoPort') };
  if (await gameRunning(port)) return { ok: false, message: t(L, 'gameRunning') };
  const issues = await depsOfInstalled(modId, port, L);
  const missing = issues.filter((i) => i.state === 'missing');
  const r = await resolveDeps(issues, port, s, taskId, sink, [modId]);
  if (!r.ok) return { ok: false, message: r.message };
  const parts: string[] = [];
  if (r.done.length > 0) parts.push(t(L, 'depDone', { list: r.done.join(', ') }));
  if (missing.length > 0) parts.push(t(L, 'depStillMissing', { list: missing.map((i) => i.name).join(', ') }));
  return { ok: missing.length === 0, message: parts.join(' ') || t(L, 'depNothing') };
}

/** Spustí samostatný program (launcher, trainer) nainštalovaný ako 'tool'. */
export async function runTool(modId: string, L: Lang): Promise<ActionResult> {
  const rec = (await listInstalled()).find((m) => m.id === modId && m.kind === 'tool');
  if (!rec) return { ok: false, message: t(L, 'errPlanGone') };
  const exes = rec.files.map((f) => f.path).filter((f) => /\.exe$/i.test(f) && !/unins|setup|crash|update/i.test(path.basename(f)));
  const norm = (x: string): string => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = norm(rec.name);
  const exe =
    exes.find((f) => norm(path.basename(f, '.exe')).includes(want) || want.includes(norm(path.basename(f, '.exe')))) ??
    [...exes].sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || a.length - b.length)[0];
  if (!exe) {
    await shell.openPath(rec.toolDir);
    return { ok: true, message: '' };
  }
  const child = spawn(exe, [], { cwd: path.dirname(exe), detached: true, stdio: 'ignore' });
  child.on('error', () => undefined);
  child.unref();
  return { ok: true, message: '' };
}

export async function cleanupWork(): Promise<void> {
  await fs.rm(workRoot(), { recursive: true, force: true }).catch(() => undefined);
}
