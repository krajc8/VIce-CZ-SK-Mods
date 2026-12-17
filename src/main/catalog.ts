import { app } from 'electron';
import path from 'node:path';
import { familyOf } from '../shared/compat';
import type { Catalog, CatalogMod, DepSource, InstallKind, InstallRule, Lang, ModRelease, PortRef, WorkReport } from '../shared/types';
import { errorText, isRecord, num, readJson, str, strList, writeJson } from './fsutil';
import { fetchJson } from './net';

/** Verejné dáta PortWatch VI. */
export const PORTWATCH_MODS_PAGE = 'https://portwatch-vi.xyz/mods/';
const MODS_URL = 'https://portwatch-vi.xyz/api/lab/mods';
const COMMUNITY_URL = 'https://portwatch-vi.xyz/data/community.json';

/** Repozitár programu – odtiaľ sa sťahujú preklady popisov, pravidlá inštalácie, čeština a aktualizácie. */
export const APP_REPO = 'krajc8/VIce-CZ-SK-Mods';
const RAW = `https://raw.githubusercontent.com/${APP_REPO}/main/catalog`;

const HIDDEN_STATUS: ReadonlySet<string> = new Set(['gone', 'removed', 'hidden', 'rejected', 'pending']);
const KINDS: readonly InstallKind[] = ['mods', 'plugins', 'scripts', 'root', 'tool', 'script', 'manual'];
const CATEGORY_ORDER: readonly string[] = ['fixes', 'graphics', 'fun', 'menus', 'hooks', 'multiplayer', 'launchers', 'other'];

function cacheDir(): string {
  return path.join(app.getPath('userData'), 'cache');
}

function bundledDir(): string {
  return app.isPackaged ? path.join(process.resourcesPath, 'catalog') : path.join(app.getAppPath(), 'catalog');
}

/** Stiahne JSON a uloží kópiu; pri výpadku vráti uloženú kópiu (a potom pribalenú). */
async function fetchCached(url: string, name: string, bundled: boolean): Promise<{ data: unknown; error: string }> {
  const cache = path.join(cacheDir(), name);
  try {
    const data = await fetchJson(url);
    await writeJson(cache, data);
    return { data, error: '' };
  } catch (e) {
    const cached = await readJson(cache);
    if (cached !== null) return { data: cached, error: errorText(e) };
    if (bundled) {
      const b = await readJson(path.join(bundledDir(), name));
      if (b !== null) return { data: b, error: errorText(e) };
    }
    return { data: null, error: errorText(e) };
  }
}

interface Texts {
  summary: string;
  body: string;
}

interface Translations {
  updated: string;
  mods: Map<string, Partial<Record<Lang, Texts>>>;
  machine: Set<string>;
}

function parseTexts(v: unknown): Texts | undefined {
  if (!isRecord(v)) return undefined;
  const summary = str(v['summary']);
  const body = str(v['body']);
  return summary || body ? { summary, body } : undefined;
}

function parseTranslations(v: unknown): Translations {
  const mods = new Map<string, Partial<Record<Lang, Texts>>>();
  const machine = new Set<string>();
  if (!isRecord(v) || !isRecord(v['mods'])) return { updated: '', mods, machine };
  for (const [id, entry] of Object.entries(v['mods'])) {
    if (!isRecord(entry)) continue;
    const t: Partial<Record<Lang, Texts>> = {};
    const sk = parseTexts(entry['sk']);
    const cs = parseTexts(entry['cs']);
    if (sk) t.sk = sk;
    if (cs) t.cs = cs;
    mods.set(id, t);
    if (str(entry['engine']) === 'google') machine.add(id);
  }
  return { updated: str(v['updated']), mods, machine };
}

function parseRules(v: unknown, lang: Lang): Map<string, InstallRule> {
  const out = new Map<string, InstallRule>();
  if (!isRecord(v) || !isRecord(v['mods'])) return out;
  for (const [id, r] of Object.entries(v['mods'])) {
    if (!isRecord(r)) continue;
    const kind = KINDS.find((k) => k === r['kind']);
    if (!kind) continue;
    const script = strList(r['script']);
    // inštalátor musí byť .cmd/.bat/.ps1 v balíku (relatívna cesta bez ..)
    if (kind === 'script' && !/^(?!.*\.\.)[\w./ -]+\.(cmd|bat|ps1)$/i.test(script[0] ?? '')) continue;
    const okExit = Array.isArray(r['okExit']) ? r['okExit'].filter((x): x is number => Number.isInteger(x)) : [];
    out.set(id, {
      kind,
      asset: str(r['asset']),
      subdir: str(r['subdir']).replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''),
      note: str(r[lang === 'cs' ? 'note_cs' : 'note_sk']),
      script,
      uninstall: strList(r['uninstall']),
      okExit: okExit.length > 0 ? okExit : [0],
    });
  }
  return out;
}

/** Mody, ktoré mod potrebuje (pole „requires“ v rules.json; „a|b“ = stačí jeden). */
function parseRequires(v: unknown): Map<string, string[]> {
  const out = new Map<string, string[]>();
  if (!isRecord(v) || !isRecord(v['mods'])) return out;
  for (const [id, r] of Object.entries(v['mods'])) {
    if (!isRecord(r)) continue;
    const req = strList(r['requires']).map((x) => x.trim()).filter(Boolean);
    if (req.length > 0) out.set(id, req);
  }
  return out;
}

/** Pravidlo pre knižnicu (pole „libraries“ v rules.json): odkiaľ sa dá získať. */
export interface LibraryRule {
  source: DepSource;
  /** Pri source = 'mod': mody, ktoré knižnicu dodávajú (v poradí preferencie). */
  mods: string[];
  note: string;
}

const DEP_SOURCES: readonly DepSource[] = ['vcredist', 'mod', 'host', 'unknown'];

function parseLibraries(v: unknown, lang: Lang): Map<string, LibraryRule> {
  const out = new Map<string, LibraryRule>();
  if (!isRecord(v) || !isRecord(v['libraries'])) return out;
  for (const [name, r] of Object.entries(v['libraries'])) {
    if (!isRecord(r)) continue;
    const source = DEP_SOURCES.find((x) => x === r['source']);
    if (!source) continue;
    out.set(name.toLowerCase(), { source, mods: strList(r['mods']), note: str(r[lang === 'cs' ? 'note_cs' : 'note_sk']) });
  }
  return out;
}

let librariesCache = new Map<string, LibraryRule>();

/** Pravidlá knižníc z posledného načítania katalógu. */
export function libraryRules(): ReadonlyMap<string, LibraryRule> {
  return librariesCache;
}

function parseWorks(v: unknown): WorkReport[] {
  if (!Array.isArray(v)) return [];
  const out: WorkReport[] = [];
  for (const w of v) {
    if (isRecord(w)) out.push({ build: str(w['build']), name: str(w['name']) || str(w['build']), yes: num(w['yes']), n: num(w['n']) });
  }
  return out;
}

function parseRelease(v: unknown): ModRelease | null {
  if (!Array.isArray(v)) return null;
  const rels = v.filter(isRecord).filter((r) => str(r['channel']) !== 'beta' || v.length === 1);
  rels.sort((a, b) => num(b['publishedAt']) - num(a['publishedAt']));
  const r = rels[0];
  if (!r) return null;
  return {
    version: str(r['version']),
    url: str(r['externalUrl']),
    publishedAt: num(r['publishedAt']),
    ports: strList(r['ports']),
    sha256: str(r['sha256']).toLowerCase(),
  };
}

function parseMod(
  v: unknown,
  lang: Lang,
  tr: Translations,
  rules: Map<string, InstallRule>,
  requires: Map<string, string[]>,
): CatalogMod | null {
  if (!isRecord(v)) return null;
  const id = str(v['id']);
  if (!id || HIDDEN_STATUS.has(str(v['status']).toLowerCase())) return null;
  const local = tr.mods.get(id)?.[lang];
  const devs = Array.isArray(v['devs']) ? v['devs'].filter(isRecord).map((d) => str(d['name'])).filter(Boolean) : [];
  const repo = str(v['repo']);
  return {
    id,
    name: str(v['name']) || id,
    repo,
    repoUrl: str(v['repoUrl']) || (repo ? `https://github.com/${repo}` : ''),
    forge: str(v['forge']) || 'github',
    category: str(v['category']) || 'other',
    also: strList(v['also']),
    summary: local?.summary || str(v['summary']),
    body: local?.body || str(v['body']),
    translated: local !== undefined,
    machineTranslated: local !== undefined && tr.machine.has(id),
    iconUrl: str(v['iconUrl']),
    bannerUrl: str(v['bannerUrl']),
    gallery: strList(v['gallery']).slice(0, 8),
    likes: num(v['likes']),
    licence: str(v['licence']),
    devs,
    verified: v['verified'] === true,
    works: parseWorks(v['works']),
    release: parseRelease(v['releases']),
    updatedAt: num(v['updatedAt']),
    listedAt: num(v['listedAt']) || num(v['createdAt']),
    rule: rules.get(id) ?? null,
    requires: requires.get(id) ?? [],
  };
}

function parsePorts(v: unknown): PortRef[] {
  if (!isRecord(v) || !isRecord(v['builds'])) return [];
  const out: PortRef[] = [];
  for (const [key, b] of Object.entries(v['builds'])) {
    if (!isRecord(b)) continue;
    const name = str(b['name']) || key;
    const repo = str(b['repo']);
    out.push({ key, name, repo, family: familyOf(key, name, repo), status: str(b['status']) });
  }
  // aktívne porty prvé, ukončené (retired) na konci
  out.sort((a, b) => Number(a.status === 'retired') - Number(b.status === 'retired') || a.name.localeCompare(b.name));
  return out;
}

let cache: { at: number; lang: Lang; data: Catalog } | null = null;
let portsCache: PortRef[] = [];

export function knownPorts(): PortRef[] {
  return portsCache;
}

export async function loadCatalog(lang: Lang, force: boolean): Promise<Catalog> {
  if (!force && cache && cache.lang === lang && Date.now() - cache.at < 15 * 60_000) return cache.data;
  const [mods, community, translations, rules] = await Promise.all([
    fetchCached(MODS_URL, 'portwatch-mods.json', true),
    fetchCached(COMMUNITY_URL, 'portwatch-community.json', true),
    fetchCached(`${RAW}/translations.json`, 'translations.json', true),
    fetchCached(`${RAW}/rules.json`, 'rules.json', true),
  ]);
  // preklady a pravidlá: novšia z GitHubu, inak pribalená kópia (repozitár ešte nemusí existovať)
  const trData = translations.data ?? (await readJson(path.join(bundledDir(), 'translations.json')));
  const rulesData = rules.data ?? (await readJson(path.join(bundledDir(), 'rules.json')));
  const tr = parseTranslations(trData);
  // pravidlá: pribalené + z GitHubu, po jednotlivých modoch (z GitHubu majú prednosť) –
  // nová verzia programu tak funguje aj so staršou kópiou pravidiel na GitHube
  const bundledRules = await readJson(path.join(bundledDir(), 'rules.json'));
  const ruleMap = parseRules(bundledRules, lang);
  for (const [k, r] of parseRules(rulesData, lang)) ruleMap.set(k, r);
  const reqMap = parseRequires(bundledRules);
  for (const [k, r] of parseRequires(rulesData)) reqMap.set(k, r);
  const libs = parseLibraries(bundledRules, lang);
  for (const [k, r] of parseLibraries(rulesData, lang)) libs.set(k, r);
  librariesCache = libs;
  const list: CatalogMod[] = [];
  const rawMods = isRecord(mods.data) && Array.isArray(mods.data['mods']) ? mods.data['mods'] : [];
  for (const m of rawMods) {
    const parsed = parseMod(m, lang, tr, ruleMap, reqMap);
    if (parsed) list.push(parsed);
  }
  list.sort((a, b) => b.likes - a.likes || b.updatedAt - a.updatedAt);
  const ports = parsePorts(community.data);
  if (ports.length > 0) portsCache = ports;
  const cats = [...new Set(list.map((m) => m.category))];
  const rank = (c: string): number => {
    const i = CATEGORY_ORDER.indexOf(c);
    return i < 0 ? CATEGORY_ORDER.length : i;
  };
  cats.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
  const data: Catalog = {
    updated: isRecord(community.data) ? str(community.data['updated']) : '',
    mods: list,
    ports,
    categories: cats,
    translationsUpdated: tr.updated,
    error: mods.error,
  };
  if (list.length > 0) cache = { at: Date.now(), lang, data };
  return data;
}

export async function findMod(lang: Lang, id: string): Promise<CatalogMod | null> {
  const c = await loadCatalog(lang, false);
  return c.mods.find((m) => m.id === id) ?? null;
}
