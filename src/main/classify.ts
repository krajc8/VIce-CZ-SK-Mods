import path from 'node:path';
import type { InstallKind, PortInfo } from '../shared/types';

/**
 * Rozhodovanie, kam patria súbory modu. Čisté funkcie bez prístupu na disk – dajú sa otestovať.
 */

export interface AssetLike {
  name: string;
}

const SKIP_ASSET = /(source|src[._-]|sources|\.sha\d*$|\.sig$|\.asc$|\.pdb$|symbols|debug|linux|macos|darwin|\.tar\.gz$|\.tgz$|\.appimage$|\.deb$|\.rpm$|\.dmg$|\.apk$|checksums?)/i;
const ARCHIVE = /\.(zip|7z|rar)$/i;
const SINGLE = /\.(dll|asi|exe)$/i;
const FAMILY_WORDS: Readonly<Record<string, RegExp>> = {
  vodka: /vodka/i,
  larp: /larp/i,
  victory: /victory|revive/i,
};

/** Vyberie súbor z vydania: pravidlo z repozitára, inak skóre podľa typu a názvu portu. */
export function pickAsset<T extends AssetLike>(assets: readonly T[], rule: string, port: PortInfo | null, modName = ''): T | null {
  const norm = (x: string): string => x.toLowerCase().replace(/[^a-z0-9]/g, '');
  const want = norm(modName);
  if (rule) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(rule, 'i');
    } catch {
      re = null;
    }
    const hit = re ? assets.find((a) => re.test(a.name)) : undefined;
    if (hit) return hit;
  }
  let best: T | null = null;
  let bestScore = -Infinity;
  for (const a of assets) {
    if (SKIP_ASSET.test(a.name) || !(ARCHIVE.test(a.name) || SINGLE.test(a.name))) continue;
    let score = 0;
    if (/\.zip$/i.test(a.name)) score += 3;
    else if (/\.(7z|rar)$/i.test(a.name)) score += 2;
    else if (/\.(dll|asi)$/i.test(a.name)) score += 2;
    else score += 1;
    if (/setup|installer/i.test(a.name)) score -= 1;
    if (/win(dows)?|x64|amd64/i.test(a.name)) score += 1;
    // vydanie s viacerými modmi: súbor s názvom modu má prednosť
    if (want.length >= 3 && norm(a.name).includes(want)) score += 3;
    if (port) {
      if (port.buildKey && a.name.toLowerCase().includes(port.buildKey.toLowerCase())) score += 6;
      for (const [fam, re] of Object.entries(FAMILY_WORDS)) {
        if (re.test(a.name)) score += fam === port.family ? 4 : -4;
      }
    }
    if (score > bestScore) {
      best = a;
      bestScore = score;
    }
  }
  return best;
}

export function isArchive(name: string): boolean {
  return ARCHIVE.test(name);
}

const JUNK = /(^|\/)(__MACOSX|\.DS_Store|Thumbs\.db|desktop\.ini)(\/|$)/i;
const DOC = /^(readme|license|licence|changelog|change_log|third[-_ ]?party|notice|credits|authors|install)[^/]*$|\.(md|pdf|url|html?)$/i;
/** DLL, ktoré port načíta ako proxy vedľa svojho .exe (loader modov). */
const PROXY_DLL = /^(dinput8|version|winmm|dxgi|d3d11|d3d12|xinput1_[34]|xinput9_1_0|winhttp|dsound|wininet)\.dll$/i;
const MOD_FILE = /\.(dll|asi|ini|json|toml|cfg|yaml|yml|lua|js|bin|dat|txt|xml|png|jpg|dds|ytd|rpf|wav|ogg|mp3)$/i;

export function usefulFiles(files: readonly string[]): string[] {
  return files.filter((f) => !JUNK.test(f) && !(f.indexOf('/') < 0 && DOC.test(f)));
}

export interface Classified {
  kind: InstallKind;
  /** Podpriečinok cieľa (relatívne k priečinku podľa druhu). */
  subdir: string;
  /** Relatívne cesty v balíku, ktoré sa skopírujú. */
  files: string[];
}

function mentions(body: string, folder: string): boolean {
  return new RegExp(`\`?${folder}[/\\\\]?\`?\\**\\s+(folder|directory|dir)|into\\s+\`?${folder}[/\\\\]`, 'i').test(body);
}

/** Druh inštalácie podľa obsahu balíka (a pri nejasnosti podľa návodu v popise modu). */
export function classify(files: readonly string[], body: string, forced: InstallKind | null, port: PortInfo | null): Classified {
  const useful = usefulFiles(files);
  const top = new Set(useful.filter((f) => f.includes('/')).map((f) => (f.split('/')[0] ?? '').toLowerCase()));
  const lower = useful.map((f) => f.toLowerCase());
  const base = (f: string): string => f.split('/').pop() ?? f;
  const exeDirRel = port?.exe ? path.relative(port.dir, path.dirname(port.exe)).replace(/\\/g, '/') : '';

  if (forced) {
    const subdir = forced === 'root' && useful.some((f) => !f.includes('/') && PROXY_DLL.test(f)) ? exeDirRel : '';
    return { kind: forced, subdir, files: forced === 'tool' ? files.filter((f) => !JUNK.test(f)) : useful };
  }
  if (useful.length === 0) return { kind: 'manual', subdir: '', files: [] };
  if (lower.some((f) => f.endsWith('.exe'))) return { kind: 'tool', subdir: '', files: files.filter((f) => !JUNK.test(f)) };
  const known = ['mods', 'plugins', 'scripts'];
  const inKnown = (f: string): boolean => known.includes((f.split('/')[0] ?? '').toLowerCase()) && f.includes('/');
  // balík s vlastnými priečinkami mods/plugins/scripts: zlúčia sa len tie (a proxy DLL vedľa nich);
  // ostatné (zdrojáky, šablóny pre vývojárov, licencie) sa do portu nekopírujú
  if ([...top].some((d) => known.includes(d))) {
    const files = useful.filter((f) => inKnown(f) || (!f.includes('/') && PROXY_DLL.test(f)));
    const proxyOnTop = files.some((f) => !f.includes('/'));
    if (!proxyOnTop || exeDirRel === '') return { kind: 'root', subdir: '', files };
  }
  // loader modov (proxy DLL) ide vedľa .exe portu
  if (useful.every((f) => !f.includes('/')) && useful.some((f) => PROXY_DLL.test(f))) {
    return { kind: 'root', subdir: exeDirRel, files: useful };
  }
  // .asi patrí do plugins len pri VISE – návod to vtedy vždy spomína; mody s ViceHook.dll idú do mods
  if (mentions(body, 'plugins') && !mentions(body, 'mods')) return { kind: 'plugins', subdir: '', files: useful };
  if (mentions(body, 'scripts') && !lower.some((f) => f.endsWith('.dll'))) return { kind: 'scripts', subdir: '', files: useful };
  if (useful.some((f) => MOD_FILE.test(base(f)))) return { kind: 'mods', subdir: '', files: useful };
  return { kind: 'manual', subdir: '', files: [] };
}

/**
 * Cieľ súboru z balíka s vlastnými priečinkami (druh 'root'): mods/, plugins/ a scripts/ idú tam,
 * kde ich port naozaj hľadá (Larp: plugins a scripts vedľa bin\larp.exe), ostatné do koreňa portu.
 */
export function rootTarget(rel: string, port: PortInfo): string {
  const parts = rel.split('/');
  const first = (parts[0] ?? '').toLowerCase();
  const rest = parts.slice(1);
  if (rest.length > 0) {
    if (first === 'mods') return path.join(port.modsDir, ...rest);
    if (first === 'plugins') return path.join(port.pluginsDir, ...rest);
    if (first === 'scripts') return path.join(port.scriptsDir, ...rest);
  }
  return path.join(port.dir, ...parts);
}

/** Cieľový priečinok podľa druhu inštalácie. */
export function targetBase(kind: InstallKind, port: PortInfo, subdir: string): string {
  const root =
    kind === 'mods' ? port.modsDir : kind === 'plugins' ? port.pluginsDir : kind === 'scripts' ? port.scriptsDir : port.dir;
  return subdir ? path.join(root, ...subdir.split('/')) : root;
}
