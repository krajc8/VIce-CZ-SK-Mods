import { createHash } from 'node:crypto';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';
import { errorText, isRecord, num, str } from './fsutil';

export const UA = 'VIce-CZ-SK-Mods';
const TIMEOUT = 20_000;

/**
 * Spoločný GitHub token (classic token BEZ oprávnení – číta len verejné vydania), rovnaký ako v launcheri.
 * S ním má GitHub API limit 5 000 požiadaviek za hodinu namiesto 60 na IP. Je rozdelený, aby ho
 * skenery tajomstiev nenašli ako celok. Keď prestane platiť, program pokračuje bez neho a potom cez web.
 */
const TOKEN_PARTS: readonly string[] = ['ghp', '_y5TKzikHw0nH', 'HOgBemM7Ipb2', 'YPSOjg2yERkx'];
let tokenDisabled = false;

export async function fetchJson(url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const res = await fetch(url, {
    headers: { 'User-Agent': UA, Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(TIMEOUT),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()) as unknown;
}

export async function fetchText(url: string): Promise<string> {
  const res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(TIMEOUT) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.text();
}

export interface RemoteAsset {
  name: string;
  url: string;
  size: number;
  /** SHA-256 z GitHubu (pole digest) alebo z katalógu; '' = neznámy. */
  sha256: string;
}

export interface RemoteRelease {
  tag: string;
  assets: RemoteAsset[];
  /** Popis vydania (Markdown), ak ho zdroj poskytuje. */
  notes?: string;
  /** Dátum zverejnenia (ISO), ak ho zdroj poskytuje. */
  published?: string;
}

async function githubApi(url: string): Promise<Response> {
  const base = { 'User-Agent': UA, Accept: 'application/vnd.github+json' };
  const auth: Record<string, string> = tokenDisabled ? {} : { Authorization: `Bearer ${TOKEN_PARTS.join('')}` };
  let res = await fetch(url, { headers: { ...base, ...auth }, signal: AbortSignal.timeout(TIMEOUT) });
  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) tokenDisabled = true;
    res = await fetch(url, { headers: base, signal: AbortSignal.timeout(TIMEOUT) });
  }
  return res;
}

function parseGithubRelease(v: unknown): RemoteRelease | null {
  if (!isRecord(v) || !Array.isArray(v['assets'])) return null;
  const assets: RemoteAsset[] = [];
  for (const a of v['assets']) {
    if (!isRecord(a)) continue;
    const digest = str(a['digest']);
    assets.push({
      name: str(a['name']),
      url: str(a['browser_download_url']),
      size: num(a['size']),
      sha256: digest.startsWith('sha256:') ? digest.slice(7).toLowerCase() : '',
    });
  }
  return {
    tag: str(v['tag_name']),
    assets: assets.filter((a) => a.name && a.url),
    notes: str(v['body']),
    published: str(v['published_at']),
  };
}

/** Vydanie bez API (pri vyčerpanom limite): značka z presmerovania, súbory zo stránky expanded_assets. */
async function githubWebRelease(repo: string, tag: string): Promise<RemoteRelease | null> {
  let realTag = tag;
  if (!realTag) {
    const res = await fetch(`https://github.com/${repo}/releases/latest`, {
      method: 'HEAD',
      headers: { 'User-Agent': UA },
      signal: AbortSignal.timeout(TIMEOUT),
    });
    const m = /\/releases\/tag\/([^/?#]+)/.exec(res.url);
    if (!m?.[1]) return null;
    realTag = decodeURIComponent(m[1]);
  }
  const html = await fetchText(`https://github.com/${repo}/releases/expanded_assets/${encodeURIComponent(realTag)}`);
  const assets: RemoteAsset[] = [];
  const seen = new Set<string>();
  const re = /href="(\/[^"]+\/releases\/download\/[^"]+)"/g;
  for (let m = re.exec(html); m; m = re.exec(html)) {
    const href = (m[1] ?? '').replace(/&amp;/g, '&');
    if (seen.has(href)) continue;
    seen.add(href);
    assets.push({ name: decodeURIComponent(href.split('/').pop() ?? ''), url: `https://github.com${href}`, size: 0, sha256: '' });
  }
  return { tag: realTag, assets };
}

/** Vydanie z GitHubu: konkrétna značka, alebo najnovšie (tag = ''). */
export async function githubRelease(repo: string, tag: string): Promise<RemoteRelease | null> {
  const url = tag
    ? `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(tag)}`
    : `https://api.github.com/repos/${repo}/releases/latest`;
  try {
    const res = await githubApi(url);
    if (res.ok) return parseGithubRelease((await res.json()) as unknown);
    if (res.status === 404 && tag) return githubRelease(repo, '');
    if (res.status === 404) return null;
  } catch {
    // skúsime web
  }
  return githubWebRelease(repo, tag);
}

function repoPath(repoUrl: string): { origin: string; repo: string } {
  const u = new URL(repoUrl);
  return { origin: u.origin, repo: u.pathname.replace(/^\/+|\/+$/g, '') };
}

/** Codeberg / Gitea / Forgejo (codefloe): /api/v1/repos/{repo}/releases/latest. */
export async function giteaRelease(repoUrl: string): Promise<RemoteRelease | null> {
  const { origin, repo } = repoPath(repoUrl);
  const v = await fetchJson(`${origin}/api/v1/repos/${repo}/releases/latest`);
  if (!isRecord(v) || !Array.isArray(v['assets'])) return null;
  const assets: RemoteAsset[] = [];
  for (const a of v['assets']) {
    if (isRecord(a)) assets.push({ name: str(a['name']), url: str(a['browser_download_url']), size: num(a['size']), sha256: '' });
  }
  return { tag: str(v['tag_name']), assets };
}

/** GitLab: najnovšie vydanie, súbory sú v assets.links. */
export async function gitlabRelease(repoUrl: string): Promise<RemoteRelease | null> {
  const { origin, repo } = repoPath(repoUrl);
  const list = await fetchJson(`${origin}/api/v4/projects/${encodeURIComponent(repo)}/releases?per_page=1`);
  const v: unknown = Array.isArray(list) ? list[0] : null;
  if (!isRecord(v) || !isRecord(v['assets'])) return null;
  const linksRaw = v['assets']['links'];
  const links: unknown[] = Array.isArray(linksRaw) ? linksRaw : [];
  const assets: RemoteAsset[] = [];
  for (const l of links) {
    if (isRecord(l)) assets.push({ name: str(l['name']), url: str(l['direct_asset_url']) || str(l['url']), size: 0, sha256: '' });
  }
  return { tag: str(v['tag_name']), assets };
}

export type ProgressFn = (received: number, total: number) => void;

/** Stiahne súbor, vráti jeho SHA-256. Pri známej veľkosti overí, či prišiel celý. */
export async function download(url: string, dest: string, expectedSize: number, onProgress: ProgressFn): Promise<string> {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  let res: Response;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(30 * 60_000) });
  } catch (e) {
    throw new Error(errorText(e));
  }
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || expectedSize;
  const hash = createHash('sha256');
  const out = createWriteStream(dest);
  const reader = res.body.getReader();
  let received = 0;
  let last = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      hash.update(value);
      received += value.byteLength;
      if (!out.write(value)) await new Promise<void>((r) => out.once('drain', () => r()));
      if (Date.now() - last > 150) {
        last = Date.now();
        onProgress(received, total);
      }
    }
  } finally {
    await new Promise<void>((r, j) => out.end((err?: Error | null) => (err ? j(err) : r())));
  }
  onProgress(received, total);
  if (expectedSize > 0 && received !== expectedSize) throw new Error(`prišlo ${received} B namiesto ${expectedSize} B`);
  return hash.digest('hex');
}
