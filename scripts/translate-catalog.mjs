// Preloží popisy modov z PortWatch do slovenčiny a češtiny cez Gemini a uloží ich do catalog/translations.json.
// Prekladá len nové a zmenené mody (podľa SHA-1 anglického textu). Obnoví aj offline kópiu katalógu.
// Použitie: node scripts/translate-catalog.mjs [--limit N] [--only id1,id2] [--force] [--engine auto|gemini|google]
// auto: Gemini; keď nejde (chýba kľúč, minutý kredit), prepne na bezplatný Google Translate.
// Preklady cez Google sa pri ďalšom behu s funkčným Gemini preložia znova (kvalitnejšie).
// Kľúč: premenná GEMINI_API_KEY, lokálne aj ../tools/SubtitleTranslator/gemini-api-key.txt
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { translateMarkdownGoogle } from './google-md.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const catalogDir = join(root, 'catalog');
const outFile = join(catalogDir, 'translations.json');
const MODEL = process.env.GEMINI_MODEL || 'gemini-3.5-flash';
const CONCURRENCY = Number(process.env.TRANSLATE_CONCURRENCY || 4);

const args = process.argv.slice(2);
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const limit = Number(argVal('--limit') || Infinity);
const only = new Set((argVal('--only') || '').split(',').filter(Boolean));
const force = args.includes('--force');
let engine = argVal('--engine') || 'auto';

function apiKey() {
  if (process.env.GEMINI_API_KEY) return process.env.GEMINI_API_KEY.trim();
  const local = join(root, '..', 'tools', 'SubtitleTranslator', 'gemini-api-key.txt');
  if (existsSync(local)) return readFileSync(local, 'utf8').trim();
  return '';
}

class GeminiUnavailable extends Error {}

async function translateGoogle(summary, body) {
  const out = {};
  for (const l of ['sk', 'cs']) {
    out[l] = {
      summary: (await translateMarkdownGoogle(summary, l)).trim(),
      body: (await translateMarkdownGoogle(body, l)).trim(),
    };
  }
  return out;
}

function writeJsonAtomic(file, data) {
  writeFileSync(`${file}.tmp`, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  renameSync(`${file}.tmp`, file);
}

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'VIce-CZ-SK-Mods-translator' }, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

const sha1 = (s) => createHash('sha1').update(s).digest('hex');
const urls = (s) => new Set(s.match(/https?:\/\/[^\s)\]>"']+/g) || []);

const PROMPT = `Si prekladateľ popisov modov pre hru GTA VI. Prelož anglický text do SLOVENČINY (sk) a do ČEŠTINY (cs).
Pravidlá:
- Zachovaj presne formátovanie Markdown (nadpisy, zoznamy, tučné písmo, odkazy, bloky kódu).
- NEPREKLADAJ: názvy modov, portov a programov (VODKA, LarpCity, VISE, Kerosene…), názvy súborov a priečinkov, kód, URL adresy, klávesy (F4, Insert), názvy tlačidiel v cudzích programoch.
- Text v \`spätných apostrofoch\` a v blokoch kódu nechaj bez zmeny.
- Píš prirodzene a stručne, ako pre hráčov; používaj tykanie. Herné pojmy (mod, trainer, hook, loader, port) nechaj.
- Nič nepridávaj ani nevynechávaj.
Vráť len JSON v tvare {"sk":{"summary":"…","body":"…"},"cs":{"summary":"…","body":"…"}}. Prázdny vstup = prázdny výstup.`;

async function translate(key, summary, body) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(MODEL)}:generateContent`;
  const payload = {
    systemInstruction: { parts: [{ text: PROMPT }] },
    contents: [{ role: 'user', parts: [{ text: JSON.stringify({ summary, body }) }] }],
    generationConfig: {
      temperature: 0.2,
      maxOutputTokens: 32768,
      responseMimeType: 'application/json',
      thinkingConfig: MODEL.startsWith('gemini-2.') ? { thinkingBudget: 0 } : { thinkingLevel: 'minimal' },
    },
  };
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(180000),
    });
    if (res.status === 429 || res.status >= 500) {
      if (attempt >= 6) throw new Error(`Gemini HTTP ${res.status}`);
      await new Promise((r) => setTimeout(r, 5000 * attempt));
      continue;
    }
    if (res.status === 400 || res.status === 401 || res.status === 402 || res.status === 403) {
      throw new GeminiUnavailable(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 160).replace(/\s+/g, ' ')}`);
    }
    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('');
    let out;
    try {
      out = JSON.parse(text);
    } catch {
      if (attempt >= 3) throw new Error('neplatný JSON od modelu');
      continue;
    }
    const ok = ['sk', 'cs'].every(
      (l) => typeof out?.[l]?.summary === 'string' && typeof out?.[l]?.body === 'string' && (!body || out[l].body.trim()),
    );
    // odkazy musia ostať (inak model niečo vynechal alebo prepísal)
    const missing = ['sk', 'cs'].flatMap((l) => (ok ? [...urls(body)].filter((u) => !out[l].body.includes(u)) : []));
    if (ok && missing.length === 0) {
      return { sk: { summary: out.sk.summary.trim(), body: out.sk.body.trim() }, cs: { summary: out.cs.summary.trim(), body: out.cs.body.trim() } };
    }
    if (attempt >= 3) throw new Error(ok ? `chýbajú odkazy: ${missing.slice(0, 2).join(', ')}` : 'neúplný preklad');
  }
}

async function main() {
  let mods;
  try {
    const data = await fetchJson('https://portwatch-vi.xyz/api/lab/mods');
    writeJsonAtomic(join(catalogDir, 'portwatch-mods.json'), data);
    mods = data.mods;
    const community = await fetchJson('https://portwatch-vi.xyz/data/community.json').catch(() => null);
    if (community) writeJsonAtomic(join(catalogDir, 'portwatch-community.json'), community);
  } catch (e) {
    console.warn(`PortWatch nedostupný (${e.message}), používam offline kópiu.`);
    mods = JSON.parse(readFileSync(join(catalogDir, 'portwatch-mods.json'), 'utf8')).mods;
  }
  const store = existsSync(outFile) ? JSON.parse(readFileSync(outFile, 'utf8')) : { mods: {} };
  store.mods ||= {};
  const todo = mods
    .filter((m) => m.id && (m.summary || m.body) && (only.size === 0 || only.has(m.id)))
    .map((m) => ({ id: m.id, summary: m.summary || '', body: m.body || '', src: sha1(`${m.summary || ''}\n\u0000\n${m.body || ''}`) }))
    .filter((m) => force || store.mods[m.id]?.src !== m.src || (engine !== 'google' && store.mods[m.id]?.engine === 'google'))
    .slice(0, limit);
  const key = apiKey();
  if (!key && engine === 'auto') engine = 'google';
  console.log(`Modov v katalógu: ${mods.length}, na preklad: ${todo.length} (${engine === 'google' ? 'Google Translate' : `Gemini ${MODEL}`}).`);
  if (todo.length === 0) return;
  let done = 0;
  let failed = 0;
  const queue = [...todo];
  const save = () => {
    store.updated = new Date().toISOString();
    store.mods = Object.fromEntries(Object.entries(store.mods).sort(([a], [b]) => a.localeCompare(b)));
    writeJsonAtomic(outFile, store);
  };
  async function worker() {
    for (let m = queue.shift(); m; m = queue.shift()) {
      try {
        let t;
        let used = engine;
        if (engine !== 'google') {
          try {
            t = await translate(key, m.summary, m.body);
            used = 'gemini';
          } catch (e) {
            if (!(e instanceof GeminiUnavailable) || engine === 'gemini') throw e;
            if (engine !== 'google') console.warn(`Gemini nedostupný (${e.message}) – prepínam na Google Translate.`);
            engine = 'google';
          }
        }
        if (!t) {
          // už preložené cez Google a text sa nezmenil – nie je čo zlepšiť
          if (store.mods[m.id]?.src === m.src && store.mods[m.id]?.engine === 'google' && !force) continue;
          t = await translateGoogle(m.summary, m.body);
          used = 'google';
        }
        store.mods[m.id] = { src: m.src, engine: used, ...t };
        done++;
        save();
        console.log(`[${done + failed}/${todo.length}] ${m.id}`);
      } catch (e) {
        failed++;
        console.warn(`[${done + failed}/${todo.length}] ${m.id}: ${e.message}`);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, CONCURRENCY) }, worker));
  console.log(`Hotovo: preložených ${done}, zlyhalo ${failed}.`);
  if (failed > 0 && done === 0) process.exitCode = 1;
}

await main();
