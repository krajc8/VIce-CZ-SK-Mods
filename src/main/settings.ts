import { app } from 'electron';
import path from 'node:path';
import type { Lang, PortFamily, PortOverride, Settings } from '../shared/types';
import { exists, isRecord, readJson, str, strList, writeJson } from './fsutil';

const FAMILIES: readonly PortFamily[] = ['vodka', 'larp', 'victory', 'generic'];

function file(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

export function defaultLang(): Lang {
  return app.getLocale().toLowerCase().startsWith('cs') ? 'cs' : 'sk';
}

export function defaults(): Settings {
  return {
    lang: defaultLang(),
    gameDir: '',
    portRoots: [],
    activePort: '',
    portOverrides: {},
    czechAutoUpdate: true,
    toolsDir: '',
  };
}

function parseOverrides(v: unknown): Record<string, PortOverride> {
  const out: Record<string, PortOverride> = {};
  if (!isRecord(v)) return out;
  for (const [k, o] of Object.entries(v)) {
    if (!isRecord(o)) continue;
    const family = FAMILIES.find((f) => f === o['family']) ?? 'generic';
    out[k.toLowerCase()] = { buildKey: str(o['buildKey']), family, modsDir: str(o['modsDir']) };
  }
  return out;
}

export function sanitize(v: unknown): Settings {
  const d = defaults();
  if (!isRecord(v)) return d;
  const lang: Lang = v['lang'] === 'cs' ? 'cs' : v['lang'] === 'sk' ? 'sk' : d.lang;
  return {
    lang,
    gameDir: str(v['gameDir']).trim(),
    portRoots: [...new Set(strList(v['portRoots']).map((p) => p.trim()).filter(Boolean))],
    activePort: str(v['activePort']),
    portOverrides: parseOverrides(v['portOverrides']),
    czechAutoUpdate: v['czechAutoUpdate'] !== false,
    toolsDir: str(v['toolsDir']).trim(),
  };
}

let cached: Settings | null = null;

export async function loadSettings(): Promise<Settings> {
  cached ??= sanitize(await readJson(file()));
  return cached;
}

export async function saveSettings(s: Settings): Promise<Settings> {
  cached = sanitize(s);
  await writeJson(file(), cached);
  return cached;
}

/** Program beží prvý raz (ešte nemá uložené nastavenia). */
export function isFirstRun(): boolean {
  return !exists(file());
}

/** Priečinok pre samostatné programy (launchery, trainery). */
export function toolsDir(s: Settings): string {
  return s.toolsDir || path.join(app.getPath('documents'), 'VIce-CZ-SK Mods', 'programy');
}

export function dataDir(): string {
  return app.getPath('userData');
}
