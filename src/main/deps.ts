/**
 * Závislosti modov: ktoré knižnice (DLL) a ktoré iné mody mod potrebuje, čo z toho v porte chýba
 * a ako to doinštalovať (Visual C++ Redistributable, potrebný mod z katalógu).
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { compatOf } from '../shared/compat';
import { t } from '../shared/i18n';
import type { CatalogMod, DepIssue, InstalledMod, Lang, PortInfo, PortRef } from '../shared/types';
import type { LibraryRule } from './catalog';
import { errorText, exists, run, safeName } from './fsutil';
import { download, type ProgressFn } from './net';
import { peImports } from './pe';

/** Súbory, ktorých importy sa kontrolujú. */
const PE_EXT = /\.(dll|asi|exe)$/i;
/** Najväčší súbor, ktorý sa číta (väčšie sú skoro vždy dáta, nie moduly). */
const MAX_PE_BYTES = 96 * 1024 * 1024;

/** Knižnice Visual C++ Redistributable (x64). */
const VC_DLLS: readonly string[] = [
  'msvcp140.dll',
  'msvcp140_1.dll',
  'msvcp140_2.dll',
  'msvcp140_atomic_wait.dll',
  'msvcp140_codecvt_ids.dll',
  'vcruntime140.dll',
  'vcruntime140_1.dll',
  'concrt140.dll',
  'vccorlib140.dll',
  'vcomp140.dll',
  'vcamp140.dll',
  'mfc140.dll',
  'mfc140u.dll',
];

/** Ladiace (debug) knižnice – nie sú voľne šíriteľné, mod je zle zostavený. */
const DEBUG_DLLS: readonly string[] = ['ucrtbased.dll', 'vcruntime140d.dll', 'vcruntime140_1d.dll', 'msvcp140d.dll'];

/** Stránky, z ktorých program vie stiahnuť vydanie modu. */
const FORGES: readonly string[] = ['github', 'gitlab', 'codeberg', 'codefloe', 'gitea', 'forgejo'];

export const VC_REDIST_URL = 'https://aka.ms/vs/17/release/vc_redist.x64.exe';

/** Vstavané pravidlá (platia aj bez rules.json); rules.json ich môže doplniť alebo prepísať. */
function builtinRule(dll: string): LibraryRule | null {
  if (VC_DLLS.includes(dll)) return { source: 'vcredist', mods: [], note: '' };
  return null;
}

function systemDirs(): string[] {
  const win = process.env['SystemRoot'] ?? process.env['windir'] ?? 'C:\\Windows';
  return [path.join(win, 'System32'), win];
}

/** Priečinky, v ktorých Windows a loader portu hľadajú knižnice modu. */
export function searchDirs(port: PortInfo, extra: readonly string[]): string[] {
  const dirs = [
    port.dir,
    port.exe ? path.dirname(path.resolve(port.dir, port.exe)) : '',
    port.modsDir,
    port.pluginsDir,
    port.scriptsDir,
    ...extra,
    ...systemDirs(),
  ].filter(Boolean);
  const seen = new Set<string>();
  return dirs.filter((d) => {
    const k = path.resolve(d).toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function isApiSet(dll: string): boolean {
  return /^(api|ext)-ms-/i.test(dll);
}

async function importsOf(file: string): Promise<string[] | null> {
  try {
    const st = await fs.stat(file);
    if (!st.isFile() || st.size > MAX_PE_BYTES) return null;
    return peImports(await fs.readFile(file));
  } catch {
    return null;
  }
}

/** Najlepší mod z kandidátov pre daný port (overený > príbuzný > neoverený; nefunkčný a bez vydania sa preskočí). */
function pickProvider(candidates: readonly string[], mods: readonly CatalogMod[], port: PortInfo, ports: readonly PortRef[]): CatalogMod | null {
  const rank = { verified: 0, related: 1, unknown: 2, mixed: 3, failed: 9 } as const;
  let best: CatalogMod | null = null;
  let bestRank = 9;
  for (const id of candidates) {
    const m = mods.find((x) => x.id === id);
    // vydanie buď zapísané v PortWatch, alebo sa nájde priamo v repozitári (GitHub, Codeberg…)
    if (!m || (!m.release && !(m.repo && FORGES.includes(m.forge.toLowerCase())))) continue;
    const r = rank[compatOf(m, port, ports)];
    if (r < bestRank) {
      best = m;
      bestRank = r;
    }
  }
  return best;
}

export interface DepContext {
  port: PortInfo;
  lang: Lang;
  mods: readonly CatalogMod[];
  ports: readonly PortRef[];
  libs: ReadonlyMap<string, LibraryRule>;
  installed: readonly InstalledMod[];
  /** Mod, ktorého závislosti sa zisťujú (aby nevyžadoval sám seba). */
  selfId: string;
}

/** Je mod (alebo niektorá alternatíva „a|b“) v porte? Podľa záznamu programu alebo podľa jeho typických súborov. */
function modPresent(alternatives: readonly string[], ctx: DepContext, dirs: readonly string[]): boolean {
  const portKey = ctx.port.dir.toLowerCase();
  if (ctx.installed.some((m) => alternatives.includes(m.id) && m.port.toLowerCase() === portKey)) return true;
  for (const [file, rule] of ctx.libs) {
    if (rule.source !== 'mod' || !rule.mods.some((id) => alternatives.includes(id))) continue;
    if (dirs.some((d) => exists(path.join(d, file)))) return true;
  }
  return false;
}

/**
 * Zistí, čo modu chýba.
 * @param files absolútne cesty k súborom modu (rozbalený balík alebo nainštalované súbory)
 * @param targetDirs kam sa súbory modu nainštalujú (hľadá sa aj tam)
 */
export async function analyzeDeps(
  files: readonly string[],
  targetDirs: readonly string[],
  mod: CatalogMod | null,
  ctx: DepContext,
): Promise<DepIssue[]> {
  const L = ctx.lang;
  const own = new Set(files.map((f) => path.basename(f).toLowerCase()));
  const dirs = searchDirs(ctx.port, targetDirs);
  const needed = new Map<string, string[]>();
  for (const f of files.filter((x) => PE_EXT.test(x)).slice(0, 200)) {
    const imps = await importsOf(f);
    if (!imps) continue;
    for (const raw of imps) {
      const dll = raw.toLowerCase();
      if (isApiSet(dll) || own.has(dll)) continue;
      const list = needed.get(dll) ?? [];
      if (!list.includes(path.basename(f))) list.push(path.basename(f));
      needed.set(dll, list);
    }
  }

  const issues: DepIssue[] = [];
  for (const [dll, neededBy] of needed) {
    if (dirs.some((d) => exists(path.join(d, dll)))) continue;
    const rule = ctx.libs.get(dll) ?? builtinRule(dll);
    const base = { name: dll, neededBy, modId: '', modName: '', note: rule?.note ?? '' };
    if (DEBUG_DLLS.includes(dll)) {
      issues.push({ ...base, state: 'missing', source: 'unknown', note: rule?.note || t(L, 'depDebug') });
    } else if (rule?.source === 'vcredist') {
      issues.push({ ...base, state: 'auto', source: 'vcredist', note: rule.note || t(L, 'depVcNote') });
    } else if (rule?.source === 'mod') {
      const prov = pickProvider(
        rule.mods.filter((id) => id !== ctx.selfId),
        ctx.mods,
        ctx.port,
        ctx.ports,
      );
      if (prov) issues.push({ ...base, state: 'auto', source: 'mod', modId: prov.id, modName: prov.name });
      else issues.push({ ...base, state: 'missing', source: 'mod', note: rule.note || t(L, 'depNoProvider') });
    } else if (rule?.source === 'host') {
      issues.push({ ...base, state: 'missing', source: 'host', note: rule.note || t(L, 'depHostNote') });
    } else {
      issues.push({ ...base, state: 'missing', source: 'unknown', note: rule?.note || t(L, 'depUnknownNote') });
    }
  }

  // mody, ktoré mod podľa pravidiel potrebuje (napr. loader VISE pre pluginy)
  for (const req of mod?.requires ?? []) {
    const alts = req.split('|').map((x) => x.trim()).filter((x) => x && x !== ctx.selfId);
    if (alts.length === 0 || modPresent(alts, ctx, dirs)) continue;
    if (issues.some((i) => i.source === 'mod' && alts.includes(i.modId))) continue;
    const prov = pickProvider(alts, ctx.mods, ctx.port, ctx.ports);
    const label = prov?.name ?? ctx.mods.find((m) => m.id === alts[0])?.name ?? alts[0] ?? req;
    if (prov) issues.push({ name: label, neededBy: [], state: 'auto', source: 'mod', modId: prov.id, modName: prov.name, note: t(L, 'depRequiredMod') });
    else issues.push({ name: label, neededBy: [], state: 'missing', source: 'mod', modId: '', modName: '', note: t(L, 'depNoProvider') });
  }
  return issues;
}

/** Súbory modu z balíka, ktoré mod sám vypína (mod.toml: enabled = false). */
export async function disabledByAuthor(files: readonly string[]): Promise<boolean> {
  for (const f of files.filter((x) => path.basename(x).toLowerCase() === 'mod.toml')) {
    try {
      if (/^\s*enabled\s*=\s*false\s*$/im.test(await fs.readFile(f, 'utf8'))) return true;
    } catch {
      // nečitateľný mod.toml – ignoruje sa
    }
  }
  return false;
}

// ---------- Visual C++ Redistributable ----------

/** Podpis súboru – musí byť platný a od Microsoftu. */
async function signedByMicrosoft(file: string): Promise<boolean> {
  const ps = `$s = Get-AuthenticodeSignature -LiteralPath '${file.replace(/'/g, "''")}'; "$($s.Status)|$($s.SignerCertificate.Subject)"`;
  try {
    const out = (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])).trim();
    const [status, subject] = out.split('|');
    return status === 'Valid' && /O=Microsoft Corporation/i.test(subject ?? '');
  } catch {
    return false;
  }
}

/**
 * Stiahne a nainštaluje Visual C++ Redistributable x64 (Windows si vyžiada povolenie správcu).
 * Vráti '' pri úspechu, inak text chyby.
 */
export async function installVcRedist(workDir: string, L: Lang, onProgress: ProgressFn): Promise<string> {
  const exe = path.join(workDir, safeName('vc_redist.x64.exe'));
  try {
    await fs.mkdir(workDir, { recursive: true });
    await download(VC_REDIST_URL, exe, 0, onProgress);
  } catch (e) {
    return t(L, 'errDownload', { e: errorText(e) });
  }
  if (!(await signedByMicrosoft(exe))) return t(L, 'depVcBadSig');
  // Start-Process -Verb RunAs: Windows ukáže okno „povoliť zmeny“; /passive = len priebeh, bez otázok
  const ps =
    `try { $p = Start-Process -FilePath '${exe.replace(/'/g, "''")}' -ArgumentList '/install','/passive','/norestart' ` +
    `-Verb RunAs -Wait -PassThru -ErrorAction Stop; $p.ExitCode } catch { 'cancel' }`;
  let out: string;
  try {
    out = (await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps])).trim();
  } catch (e) {
    return t(L, 'depVcFailed', { e: errorText(e) });
  }
  if (out === 'cancel') return t(L, 'depVcCancelled');
  // 0 = OK, 1638 = novšia verzia už je, 3010 = OK, ale treba reštart
  if (out === '0' || out === '1638' || out === '3010') return '';
  return t(L, 'depVcFailed', { e: `exit ${out}` });
}

/** Je Visual C++ runtime už v systéme? */
export function vcRedistPresent(): boolean {
  const sys = systemDirs()[0] ?? '';
  return ['vcruntime140.dll', 'vcruntime140_1.dll', 'msvcp140.dll'].every((f) => exists(path.join(sys, f)));
}
