import { app, shell } from 'electron';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { compatOf } from '../shared/compat';
import { t } from '../shared/i18n';
import type {
  ActionResult,
  CatalogMod,
  InstallKind,
  InstallPlan,
  InstalledFile,
  InstalledMod,
  Lang,
  PlanEntry,
  PortInfo,
  PortRef,
  Progress,
  Settings,
} from '../shared/types';
import { classify, isArchive, pickAsset, targetBase } from './classify';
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
  walkFiles,
  writeJson,
} from './fsutil';
import { download, giteaRelease, githubRelease, gitlabRelease, type RemoteRelease } from './net';
import { toolsDir } from './settings';

export type ProgressSink = (p: Progress) => void;

const KINDS: readonly InstallKind[] = ['mods', 'plugins', 'scripts', 'root', 'tool', 'manual'];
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

  const c = classify(all, mod.body, mod.rule?.kind ?? null, port);
  const subdir = mod.rule?.subdir || c.subdir;
  const installed = (await listInstalled()).find((m) => m.id === mod.id && samePort(m.port, port.dir));
  const owned = new Set((installed?.files ?? []).map((f) => f.path.toLowerCase()));
  const toolTarget = path.join(toolsDir(s), safeName(mod.id));
  const base = c.kind === 'tool' ? toolTarget : c.kind === 'manual' ? '' : targetBase(c.kind, port, subdir);
  const entries: PlanEntry[] =
    c.kind === 'manual'
      ? []
      : c.files.map((f) => {
          const to = path.join(base, ...f.split('/'));
          return { from: f, to, overwrite: exists(to) && !owned.has(to.toLowerCase()) && c.kind !== 'tool' };
        });

  const warnings: string[] = [];
  const compat = compatOf(mod, port, ports);
  if (compat === 'failed') warnings.push(t(L, 'warnFailed'));
  else if (compat === 'unknown' && c.kind !== 'tool') warnings.push(t(L, 'warnUnknownCompat'));
  if (c.files.some((f) => /\.exe$/i.test(f))) warnings.push(t(L, 'warnExe'));
  if (mod.rule?.note) warnings.push(t(L, 'warnRule', { note: mod.rule.note }));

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
  };
  pending.set(plan.planId, { plan, work, root, files: c.files, port, createdAt: Date.now() });
  return plan;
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

export async function applyPlan(planId: string, s: Settings): Promise<ActionResult> {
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
  const list = await listInstalled();
  const prevIdx = list.findIndex((m) => m.id === plan.modId && samePort(m.port, port.dir));
  const prev = prevIdx >= 0 ? list[prevIdx] : undefined;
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
    });
    await saveInstalled(list);
    await dropPlan(planId);
    return { ok: true, message: t(L, 'doneInstall', { name: plan.modName }) };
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
