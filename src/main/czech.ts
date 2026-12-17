import { app } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { t } from '../shared/i18n';
import type { ActionResult, CzechInfo, CzechState, Lang, PortInfo, Progress } from '../shared/types';
import { APP_REPO } from './catalog';
import { errorText, exists, isDir, isRecord, num, readJson, sha256File, stamp, str } from './fsutil';
import { download, fetchJson } from './net';
import { gameRunning } from './modinstall';

/**
 * Čeština sa vydáva na GitHube v repozitári programu ako vydanie so značkou `cestina`
 * (prerelease, súbory sa pri novej verzii prepíšu): cestina.json, lt_ui.bin, lt_hook.dll.
 * cestina.json obsahuje verziu, štatistiku a SHA-256 oboch súborov.
 */
const RELEASE_BASE = `https://github.com/${APP_REPO}/releases/download/cestina`;
const HOOK = 'lt_hook.dll';
const PACK = 'lt_ui.bin';
const DISABLED_HOOK = 'CZ-disabled-lt_hook.dll';

interface Manifest {
  version: string;
  date: string;
  totalTexts: number;
  fixedTexts: number;
  checkedKeys: number;
  ltUiSha256: string;
  ltUiSize: number;
  hookSha256: string;
  hookSize: number;
}

function parseManifest(v: unknown): Manifest | null {
  if (!isRecord(v)) return null;
  const m: Manifest = {
    version: str(v['version']),
    date: str(v['date']),
    totalTexts: num(v['totalTexts']),
    fixedTexts: num(v['fixedTexts']),
    checkedKeys: num(v['checkedKeys']),
    ltUiSha256: str(v['ltUiSha256']).toLowerCase(),
    ltUiSize: num(v['ltUiSize']),
    hookSha256: str(v['hookSha256']).toLowerCase(),
    hookSize: num(v['hookSize']),
  };
  return m.version && /^[0-9a-f]{64}$/.test(m.ltUiSha256) && /^[0-9a-f]{64}$/.test(m.hookSha256) ? m : null;
}

/** Vo vývojovom režime sa dá skúšať s lokálnym balíkom (výstup `npm run cestina` v priečinku cestina-release). */
function localDir(): string | null {
  const env = process.env['VICEMODS_CZECH_DIR'];
  if (env) return env;
  return app.isPackaged ? null : path.join(app.getAppPath(), 'cestina-release');
}

function cacheRoot(): string {
  return path.join(app.getPath('userData'), 'cestina');
}

let manifestCache: { at: number; m: Manifest | null; error: string } | null = null;

async function loadManifest(force: boolean): Promise<{ m: Manifest | null; error: string }> {
  if (!force && manifestCache && Date.now() - manifestCache.at < 10 * 60_000) return manifestCache;
  let m: Manifest | null = null;
  let error = '';
  const local = localDir();
  if (local && exists(path.join(local, 'cestina.json'))) {
    m = parseManifest(await readJson(path.join(local, 'cestina.json')));
  } else {
    try {
      m = parseManifest(await fetchJson(`${RELEASE_BASE}/cestina.json`));
      if (m) await fs.writeFile(path.join(await ensureDir(cacheRoot()), 'cestina.json'), JSON.stringify(m, null, 2));
    } catch (e) {
      error = errorText(e);
      // offline: posledná známa verzia
      m = parseManifest(await readJson(path.join(cacheRoot(), 'cestina.json')));
    }
  }
  manifestCache = { at: Date.now(), m, error };
  return manifestCache;
}

async function ensureDir(d: string): Promise<string> {
  await fs.mkdir(d, { recursive: true });
  return d;
}

export async function czechInfo(force: boolean): Promise<CzechInfo> {
  const { m, error } = await loadManifest(force);
  return {
    available: m !== null,
    version: m?.version ?? '',
    date: m?.date ?? '',
    totalTexts: m?.totalTexts ?? 0,
    fixedTexts: m?.fixedTexts ?? 0,
    checkedKeys: m?.checkedKeys ?? 0,
    error,
  };
}

/** Port vie načítať lt_hook.dll z priečinka mods (VODKA, LarpCity, VIctory a porty s priečinkom mods). */
async function supported(port: PortInfo): Promise<boolean> {
  return port.family !== 'generic' || (await isDir(port.modsDir));
}

export async function czechState(port: PortInfo): Promise<CzechState> {
  if (!(await supported(port))) return 'unsupported';
  const hook = path.join(port.modsDir, HOOK);
  if (!exists(hook)) return exists(path.join(port.dir, DISABLED_HOOK)) ? 'disabled' : 'none';
  const { m } = await loadManifest(false);
  if (!m) return 'current';
  if ((await sha256File(hook)) !== m.hookSha256) return 'foreign';
  const pack = [path.join(port.dir, 'packs', PACK), path.join(port.modsDir, PACK)].find(exists);
  if (!pack) return 'outdated';
  return (await sha256File(pack)) === m.ltUiSha256 ? 'current' : 'outdated';
}

/** Súbory češtiny v lokálnej cache (stiahne a overí, ak chýbajú). */
async function ensureFiles(m: Manifest, L: Lang, taskId: string, sink: (p: Progress) => void): Promise<{ pack: string; hook: string }> {
  const local = localDir();
  if (local && exists(path.join(local, PACK))) return { pack: path.join(local, PACK), hook: path.join(local, HOOK) };
  const dir = await ensureDir(path.join(cacheRoot(), m.version.replace(/[^\w.-]/g, '_')));
  const files: ReadonlyArray<{ name: string; sha: string; size: number }> = [
    { name: PACK, sha: m.ltUiSha256, size: m.ltUiSize },
    { name: HOOK, sha: m.hookSha256, size: m.hookSize },
  ];
  for (const f of files) {
    const dest = path.join(dir, f.name);
    if ((await sha256File(dest)) === f.sha) continue;
    const tmp = `${dest}.part`;
    const got = await download(`${RELEASE_BASE}/${f.name}`, tmp, f.size, (received, total) =>
      sink({ taskId, message: t(L, 'downloading', { name: f.name }), received, total }),
    );
    if (got !== f.sha) {
      await fs.rm(tmp, { force: true });
      throw new Error(t(L, 'errChecksum'));
    }
    await fs.rename(tmp, dest);
  }
  // staré verzie z cache preč
  for (const e of await fs.readdir(cacheRoot(), { withFileTypes: true })) {
    if (e.isDirectory() && path.join(cacheRoot(), e.name) !== dir) {
      await fs.rm(path.join(cacheRoot(), e.name), { recursive: true, force: true });
    }
  }
  return { pack: path.join(dir, PACK), hook: path.join(dir, HOOK) };
}

/** Rovnaké rozmiestnenie ako launcher: hook do mods\, lt_ui.bin do packs\, mods\ a koreňa portu. */
export async function installCzech(port: PortInfo, L: Lang, taskId: string, sink: (p: Progress) => void): Promise<ActionResult> {
  if (await gameRunning(port)) return { ok: false, message: t(L, 'gameRunning') };
  if (!(await supported(port))) return { ok: false, message: t(L, 'czech_unsupported') };
  const { m } = await loadManifest(false);
  if (!m) return { ok: false, message: t(L, 'czechNotPublished') };
  try {
    const src = await ensureFiles(m, L, taskId, sink);
    const packs = path.join(port.dir, 'packs');
    await fs.mkdir(port.modsDir, { recursive: true });
    await fs.mkdir(packs, { recursive: true });
    for (const dest of [path.join(packs, PACK), path.join(port.dir, PACK), path.join(port.modsDir, PACK)]) {
      if (exists(dest) && !exists(`${dest}.cz-backup`) && (await sha256File(dest)) !== m.ltUiSha256) {
        await fs.copyFile(dest, `${dest}.cz-backup`);
      }
      await fs.copyFile(src.pack, dest);
    }
    const hook = path.join(port.modsDir, HOOK);
    if (exists(hook) && (await sha256File(hook)) !== m.hookSha256) await fs.copyFile(hook, `${hook}.bak-${stamp()}`);
    await fs.copyFile(src.hook, hook);
    await fs.rm(path.join(port.dir, DISABLED_HOOK), { force: true });
    return { ok: true, message: t(L, 'czechDone') };
  } catch (e) {
    return { ok: false, message: t(L, 'errInstall', { e: errorText(e) }) };
  }
}

/** Vypne češtinu (hook sa len odloží, dá sa znova zapnúť). */
export async function disableCzech(port: PortInfo, L: Lang): Promise<ActionResult> {
  if (await gameRunning(port)) return { ok: false, message: t(L, 'gameRunning') };
  const hook = path.join(port.modsDir, HOOK);
  if (!exists(hook)) return { ok: true, message: t(L, 'czechDisabled') };
  try {
    const target = path.join(port.dir, DISABLED_HOOK);
    await fs.rm(target, { force: true });
    await fs.rename(hook, target);
    return { ok: true, message: t(L, 'czechDisabled') };
  } catch (e) {
    return { ok: false, message: t(L, 'errInstall', { e: errorText(e) }) };
  }
}

/** Pri štarte: porty so starou češtinou aktualizuje (len keď hra nebeží). Vráti správu alebo ''. */
export async function autoUpdateCzech(ports: readonly PortInfo[], L: Lang, sink: (p: Progress) => void): Promise<string> {
  const { m } = await loadManifest(true);
  if (!m) return '';
  const names: string[] = [];
  for (const p of ports) {
    if ((await czechState(p)) !== 'outdated') continue;
    const r = await installCzech(p, L, 'czech-auto', sink);
    if (r.ok) names.push(p.name);
  }
  return names.length > 0 ? t(L, 'czechAutoDone', { v: m.version, n: names.join(', ') }) : '';
}
