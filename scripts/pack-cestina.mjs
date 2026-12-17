// Pripraví vydanie češtiny do cestina-release/ (lt_ui.bin, lt_hook.dll, cestina.json so SHA-256 a štatistikou).
// S --publish ho nahrá na GitHub ako vydanie so značkou `cestina` (prerelease, súbory sa prepíšu) cez GitHub API.
// Program si odtiaľ češtinu sťahuje: https://github.com/<repo>/releases/download/cestina/cestina.json
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const project = join(root, '..');
const tool = join(project, 'tools', 'SubtitleTranslator');
const out = join(root, 'cestina-release');
const repo = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).repository.url.replace(/^.*github\.com\//, '').replace(/\.git$/, '');
mkdirSync(out, { recursive: true });

const pack = join(tool, 'czpack', 'lt_ui.bin');
if (!existsSync(pack)) throw new Error(`Chýba ${pack} – spusti najprv relocalize.py build.`);
const hook = [
  join(project, 'launcher', 'resources', 'cestina', 'lt_hook.dll'),
  join(project, 'Larp-1.4', 'mods', 'lt_hook.dll'),
  join(homedir(), 'Downloads', 'GTA VI CZ', 'GTA VI CZ', 'mods', 'lt_hook.dll'),
].find((p) => existsSync(p));
if (!hook) throw new Error('Nenašiel sa lt_hook.dll.');

copyFileSync(pack, join(out, 'lt_ui.bin'));
copyFileSync(hook, join(out, 'lt_hook.dll'));
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex');

// štatistiku spočíta Python modul larpack (ten istý, ktorý balík vyrába)
const py = join(tool, '.venv', 'Scripts', 'python.exe');
const code = [
  'import json',
  'from pathlib import Path as P',
  'from larpack import LarPack',
  "a=LarPack.load(P('czpack/cz-original.bin')).texts",
  "b=LarPack.load(P('czpack/lt_ui.bin')).texts",
  "s=json.load(open('czpack/cz-gemini.json',encoding='utf-8'))",
  'f={k for k,v in b.items() if a.get(k)!=v}',
  "c={int(k,16) for k in s if k.startswith('0x')}&set(b)",
  'print(json.dumps({"total":len(b),"fixed":len(f),"checked":len(f|c)}))',
].join('\n');
const stats = JSON.parse(execFileSync(py, ['-X', 'utf8', '-c', code], { cwd: tool, encoding: 'utf8' }).trim());

const mtime = statSync(pack).mtime;
const z = (n) => String(n).padStart(2, '0');
const version = `${mtime.getFullYear()}.${z(mtime.getMonth() + 1)}.${z(mtime.getDate())}-${z(mtime.getHours())}${z(mtime.getMinutes())}`;
const manifest = {
  version,
  date: mtime.toISOString(),
  totalTexts: stats.total,
  fixedTexts: stats.fixed,
  checkedKeys: stats.checked,
  ltUiSha256: sha(join(out, 'lt_ui.bin')),
  ltUiSize: statSync(join(out, 'lt_ui.bin')).size,
  hookSha256: sha(join(out, 'lt_hook.dll')),
  hookSize: statSync(join(out, 'lt_hook.dll')).size,
};
writeFileSync(join(out, 'cestina.json'), JSON.stringify(manifest, null, 2));
console.log('čeština pripravená v cestina-release:', manifest);

if (process.argv.includes('--publish')) {
  const pct = ((stats.fixed / stats.total) * 100).toFixed(1);
  const donePct = ((stats.checked / stats.total) * 100).toFixed(1);
  const notes = `Čeština ${version}: hotovo (opravené + skontrolované) ${stats.checked} z ${stats.total} textov (${donePct} %), z toho ručne opravených ${stats.fixed} (${pct} %).\nInštaluje sa programom VIce-CZ-SK Mods (záložka Čeština).`;
  const token = readToken();
  if (!token) throw new Error('Chýba GitHub token: nastav $env:GH_TOKEN, ulož ho do mods-manager\\.github-token alebo sa prihlás v Gite (git credential).');
  const api = async (method, url, body, type) => {
    const res = await fetch(url.startsWith('http') ? url : `https://api.github.com${url}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'User-Agent': 'VIce-CZ-SK-Mods-publish',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body === undefined ? {} : { 'Content-Type': type ?? 'application/json' }),
      },
      body: body === undefined ? undefined : type ? body : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok && res.status !== 404) throw new Error(`GitHub ${method} ${url}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const meta = { name: 'Čeština pre GTA VI', body: notes, prerelease: true, make_latest: 'false' };
  let rel = await api('GET', `/repos/${repo}/releases/tags/cestina`);
  if (rel.status === 404) rel = await api('POST', `/repos/${repo}/releases`, { tag_name: 'cestina', ...meta });
  else rel = await api('PATCH', `/repos/${repo}/releases/${rel.json.id}`, meta);
  const release = rel.json;
  const upload = async (name, type) => {
    const old = (await api('GET', `/repos/${repo}/releases/${release.id}/assets?per_page=100`)).json.find((a) => a.name === name);
    if (old) await api('DELETE', `/repos/${repo}/releases/assets/${old.id}`);
    const url = release.upload_url.replace(/\{.*$/, '') + `?name=${encodeURIComponent(name)}`;
    await api('POST', url, readFileSync(join(out, name)), type);
    console.log(`  nahraté: ${name}`);
  };
  // manifest až nakoniec, aby program nikdy nevidel novú verziu so starými súbormi
  await upload('lt_ui.bin', 'application/octet-stream');
  await upload('lt_hook.dll', 'application/octet-stream');
  await upload('cestina.json', 'application/json');
  console.log(`zverejnené: https://github.com/${repo}/releases/tag/cestina`);
}

/** Token na zápis: GH_TOKEN / GITHUB_TOKEN, súbor .github-token (v .gitignore) alebo prihlásenie uložené v Gite. */
function readToken() {
  const env = process.env['GH_TOKEN'] ?? process.env['GITHUB_TOKEN'];
  if (env && env.trim()) return env.trim();
  const file = join(root, '.github-token');
  if (existsSync(file)) return readFileSync(file, 'utf8').trim();
  try {
    const outp = execFileSync('git', ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    return /^password=(.+)$/m.exec(outp)?.[1]?.trim() ?? '';
  } catch {
    return '';
  }
}
