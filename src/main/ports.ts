import path from 'node:path';
import { familyOf } from '../shared/compat';
import type { PortFamily, PortInfo, PortRef, Settings } from '../shared/types';
import { exists, isDir, listDirs, listFiles, readText } from './fsutil';

/** Spustiteľné súbory, ktoré nie sú port (hra, inštalátory, pomocné programy). */
const NOT_PORT_EXE = /^(game_scarlett_master|unins|setup|install|crash|update|vc_?redist|dxsetup|7z|python)/i;

/** Predvolený kľúč PortWatch pre rodinu, keď sa presnejší nenájde. */
const FAMILY_DEFAULT_KEY: Readonly<Record<PortFamily, string>> = { vodka: 'vodka', larp: 'cnf', victory: '', generic: '' };

function norm(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** Najdlhší kľúč/názov portu z PortWatch, ktorý sa objaví v názve priečinka alebo .exe. */
function matchBuild(hay: string, family: PortFamily, known: readonly PortRef[]): PortRef | null {
  let best: PortRef | null = null;
  let bestLen = 0;
  for (const p of known) {
    if (family !== 'generic' && p.family !== family) continue;
    const repoName = p.repo.split('/')[1] ?? '';
    for (const cand of [p.key, p.name, repoName]) {
      const n = norm(cand);
      if (n.length < 4 || !hay.includes(n)) continue;
      // pri rovnakej dĺžke má prednosť aktívny port pred ukončeným
      const better = n.length > bestLen || (n.length === bestLen && best?.status === 'retired' && p.status !== 'retired');
      if (better) {
        best = p;
        bestLen = n.length;
      }
    }
  }
  return best;
}

interface Detected {
  family: PortFamily;
  exe: string;
}

async function detectFamily(dir: string, files: readonly string[]): Promise<Detected | null> {
  const lower = files.map((f) => f.toLowerCase());
  const has = (f: string): boolean => lower.includes(f);
  if (has('vodka.exe')) return { family: 'vodka', exe: 'vodka.exe' };
  if (exists(path.join(dir, 'bin', 'larp.exe'))) return { family: 'larp', exe: path.join('bin', 'larp.exe') };
  const buildTxt = has('build.txt') ? ((await readText(path.join(dir, 'BUILD.txt'))) ?? '') : '';
  const exes = files.filter((f) => /\.exe$/i.test(f) && !NOT_PORT_EXE.test(f));
  const larpExe = exes.find((f) => /larp/i.test(f));
  if (/larpcity/i.test(buildTxt) || larpExe) return { family: 'larp', exe: larpExe ?? exes[0] ?? '' };
  const victoryExe = exes.find((f) => /victory|revive/i.test(f));
  if (victoryExe) return { family: 'victory', exe: victoryExe };
  return null;
}

/**
 * Priečinok mods: VODKA v prenosnom režime (vodka-portable.txt alebo launcher-config.json vedľa exe)
 * ho má vedľa vodka.exe, inak v %LOCALAPPDATA%\VODKA\mods. Ostatné porty vedľa svojho exe.
 */
function defaultModsDir(dir: string, family: PortFamily): string {
  const local = path.join(dir, 'mods');
  if (family !== 'vodka') return local;
  const portable = exists(path.join(dir, 'vodka-portable.txt')) || exists(path.join(dir, 'launcher-config.json'));
  const appData = process.env['LOCALAPPDATA'];
  if (!portable && appData && exists(path.join(appData, 'VODKA', 'mods'))) return path.join(appData, 'VODKA', 'mods');
  return local;
}

/** Je priečinok portom? Vráti informácie alebo null. */
export async function detectPort(dir: string, s: Settings, known: readonly PortRef[]): Promise<PortInfo | null> {
  const files = await listFiles(dir);
  const override = s.portOverrides[dir.toLowerCase()];
  const detected = await detectFamily(dir, files);
  const exes = files.filter((f) => /\.exe$/i.test(f) && !NOT_PORT_EXE.test(f));
  const folderName = path.basename(dir);
  const hay = norm(`${folderName} ${exes.join(' ')}`);
  let family: PortFamily | null = detected?.family ?? null;
  let exe = detected?.exe ?? '';
  let match: PortRef | null = null;
  if (!family) {
    // iný port: .exe v koreni a buď priečinok mods/plugins, alebo názov známy z PortWatch
    match = exes.length > 0 ? matchBuild(hay, 'generic', known) : null;
    const hasModsDir = (await isDir(path.join(dir, 'mods'))) || (await isDir(path.join(dir, 'plugins')));
    if (!match && !(exes.length > 0 && hasModsDir) && !override) return null;
    family = match?.family ?? 'generic';
    exe = exes.sort((a, b) => a.length - b.length)[0] ?? '';
  } else {
    match = matchBuild(hay, family, known);
  }
  if (override) family = override.family;
  const buildKey = override?.buildKey || match?.key || FAMILY_DEFAULT_KEY[family];
  const ref = known.find((p) => p.key === buildKey);
  const modsDir = override?.modsDir || defaultModsDir(dir, family);
  // ASI loadery (VISE, ViceASI) hľadajú plugins/ a scripts/ vedľa .exe portu (Larp: bin\plugins)
  const exeDir = exe ? path.dirname(path.resolve(dir, exe)) : dir;
  return {
    dir,
    name: folderName,
    family,
    buildKey,
    buildName: ref?.name ?? (buildKey || ''),
    exe: exe ? path.join(dir, exe) : '',
    modsDir,
    pluginsDir: path.join(exeDir, 'plugins'),
    scriptsDir: path.join(exeDir, 'scripts'),
    custom: override !== undefined,
    unknown: !detected && !match && !override,
  };
}

const MAX_DIRS = 300;

/** Nájde porty vo všetkých zadaných priečinkoch (samotný priečinok, 1. a 2. úroveň podpriečinkov). */
export async function scanPorts(s: Settings, known: readonly PortRef[]): Promise<PortInfo[]> {
  const found = new Map<string, PortInfo>();
  let visited = 0;
  const visit = async (dir: string, depth: number): Promise<boolean> => {
    if (visited++ > MAX_DIRS) return false;
    const p = await detectPort(dir, s, known);
    if (p) {
      found.set(dir.toLowerCase(), p);
      return true;
    }
    if (depth === 0) return false;
    let any = false;
    for (const sub of await listDirs(dir)) {
      if (/^(\.|node_modules$|cache$|logs?$|mods$|plugins$|packs$|data$|bin$)/i.test(path.basename(sub))) continue;
      if (await visit(sub, depth - 1)) any = true;
    }
    return any;
  };
  for (const root of s.portRoots) {
    if (!(await isDir(root))) continue;
    const any = await visit(root, 2);
    if (!any && !found.has(root.toLowerCase())) {
      // používateľ priečinok výslovne vybral, ale port sa nerozpoznal – dá sa nastaviť ručne
      const files = await listFiles(root);
      if (files.some((f) => /\.exe$/i.test(f))) {
        found.set(root.toLowerCase(), {
          dir: root,
          name: path.basename(root),
          family: 'generic',
          buildKey: '',
          buildName: '',
          exe: '',
          modsDir: path.join(root, 'mods'),
          pluginsDir: path.join(root, 'plugins'),
          scriptsDir: path.join(root, 'scripts'),
          custom: false,
          unknown: true,
        });
      }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export { familyOf };
