import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

export function exists(p: string): boolean {
  return existsSync(p);
}

export async function isDir(p: string): Promise<boolean> {
  try {
    return (await fs.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export async function listDirs(root: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => path.join(root, e.name));
  } catch {
    return [];
  }
}

export async function listFiles(root: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

/** Všetky súbory pod priečinkom (relatívne cesty s lomkou /). Symbolické odkazy sa preskočia. */
export async function walkFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile()) out.push(r);
    }
  }
  await walk(root, '');
  return out.sort();
}

export async function readText(p: string): Promise<string | null> {
  try {
    return (await fs.readFile(p, 'utf8')).replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export async function readJson(p: string): Promise<unknown> {
  const t = await readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t) as unknown;
  } catch {
    return null;
  }
}

/** Zápis cez dočasný súbor, aby sa pri páde nepoškodil pôvodný. */
export async function writeJson(p: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp-${process.pid}`;
  await fs.writeFile(tmp, JSON.stringify(data, null, 2), 'utf8');
  await fs.rename(tmp, p);
}

export function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

export function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

export function strList(v: unknown): string[] {
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
}

/** SHA-256 súboru (malými písmenami), null ak súbor neexistuje. */
export async function sha256File(p: string): Promise<string | null> {
  try {
    await fs.access(p);
  } catch {
    return null;
  }
  return new Promise<string>((resolve, reject) => {
    const h = createHash('sha256');
    createReadStream(p)
      .on('data', (c) => h.update(c))
      .on('error', reject)
      .on('end', () => resolve(h.digest('hex')));
  });
}

export function stamp(): string {
  const d = new Date();
  const z = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}`;
}

export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** child leží vnútri parent (alebo je to ten istý priečinok). */
export function isInside(parent: string, child: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function safeName(s: string): string {
  return s.replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(0, 80) || 'mod';
}

export function run(file: string, args: readonly string[], cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, [...args], { windowsHide: true, maxBuffer: 32 * 1024 * 1024, ...(cwd ? { cwd } : {}) }, (err, out, stderr) => {
      if (err) reject(new Error(`${path.basename(file)}: ${String(stderr).trim() || err.message}`));
      else resolve(String(out));
    });
  });
}

const SYSTEM_TAR = path.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');

/** Rozbalí ZIP/7z/RAR systémovým tar.exe (libarchive – odmieta absolútne cesty a ..). */
export async function extractArchive(archive: string, outDir: string): Promise<void> {
  await fs.mkdir(outDir, { recursive: true });
  await run(SYSTEM_TAR, ['-xf', archive, '-C', outDir]);
}

/** Bežiace procesy (názvy .exe malými písmenami). */
export async function runningProcesses(): Promise<Set<string>> {
  try {
    const out = await run('tasklist.exe', ['/fo', 'csv', '/nh']);
    const names = new Set<string>();
    for (const line of out.split(/\r?\n/)) {
      const m = /^"([^"]+)"/.exec(line);
      if (m?.[1]) names.add(m[1].toLowerCase());
    }
    return names;
  } catch {
    return new Set();
  }
}
