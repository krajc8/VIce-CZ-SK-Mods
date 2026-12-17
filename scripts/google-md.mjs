// Záložný bezplatný preklad Markdownu cez Google Translate (client=gtx), keď Gemini nie je k dispozícii.
// Kód, URL, odkazy a značky Markdownu sa chránia zástupnými tokenmi, bloky kódu sa neposielajú vôbec.

const ENDPOINT = 'https://translate.googleapis.com/translate_a/single';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// všetky požiadavky idú za sebou s odstupom (bezplatné rozhranie pri náporu vracia HTTP 429)
let chain = Promise.resolve();
let gap = 1200;

function googleRaw(text, tl) {
  const job = chain.then(() => googleOnce(text, tl));
  chain = job.then(
    () => sleep(gap),
    () => sleep(gap),
  );
  return job;
}

async function googleOnce(text, tl) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${ENDPOINT}?client=gtx&sl=en&tl=${tl}&dt=t`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8', 'User-Agent': 'Mozilla/5.0' },
      body: new URLSearchParams({ q: text }).toString(),
      signal: AbortSignal.timeout(30000),
    });
    if (res.ok) {
      const data = await res.json();
      return (data?.[0] || []).map((c) => (Array.isArray(c) && typeof c[0] === 'string' ? c[0] : '')).join('');
    }
    if (attempt >= 6) throw new Error(`Google HTTP ${res.status}`);
    if (res.status === 429) gap = Math.min(5000, gap + 500);
    await sleep(res.status === 429 ? 30000 * attempt : 3000 * attempt);
  }
}

const ATOM = /(`[^`]*`|!\[[^\]]*\]\([^)]*\)|https?:\/\/[^\s)>\]]+|<[^>]+>|\b[\w.-]+\.(?:dll|asi|exe|ini|zip|json|toml|lua|txt|cmd|bat|bin|ps1)\b|%\w+%|\b[A-Z]:\\[^\s`]*)/g;

/**
 * Nahradí chránené časti tokenmi ZQXnXQZ. Tučné písmo a text odkazov sa prekladá, chránia sa len
 * ich značky: otváracia (medzera za ňou sa pri obnove zmaže) a zatváracia (medzera pred ňou sa zmaže).
 */
function protect(line, tokens) {
  const tok = (value, kind) => {
    tokens.push({ value, kind });
    return kind === 'open' ? ` ZQX${tokens.length - 1}XQZ ` : kind === 'close' ? ` ZQX${tokens.length - 1}XQZ ` : `ZQX${tokens.length - 1}XQZ`;
  };
  let out = line.replace(/\[([^\]`]+)\]\(([^)]*)\)/g, (_m, text, url) => `${tok('[', 'open')}${text}${tok(`](${url})`, 'close')}`);
  out = out.replace(/(\*\*|__)(?=\S)(.+?)(?<=\S)\1/g, (_m, mark, text) => `${tok(mark, 'open')}${text}${tok(mark, 'close')}`);
  out = out.replace(ATOM, (m) => (/^ZQX\d+XQZ$/.test(m) ? m : tok(m, 'atom')));
  return out.replace(/\s{2,}/g, ' ').trim();
}

function restore(text, tokens) {
  let s = text.replace(/ZQX\s*(\d+)\s*XQZ/gi, (_m, i) => `\u0001${i}\u0002`);
  s = s.replace(/\u0001(\d+)\u0002\s*/g, (m, i) => (tokens[Number(i)]?.kind === 'open' ? `\u0001${i}\u0002` : m));
  s = s.replace(/\s*\u0001(\d+)\u0002/g, (m, i) => (tokens[Number(i)]?.kind === 'close' ? `\u0001${i}\u0002` : m));
  s = s.replace(/\u0001(\d+)\u0002/g, (_m, i) => tokens[Number(i)]?.value ?? '');
  // prázdne tučné (Google presunul slovo von) a medzera pred interpunkciou
  return s.replace(/(\*\*|__)\s*\1/g, '').replace(/ +([.,:;!?)])/g, '$1').replace(/\( +/g, '(').replace(/ {2,}/g, ' ');
}

const PREFIX = /^(\s*(?:#{1,6}\s+|[-*+•]\s+|\d+[.)]\s+|>\s*)*)(.*)$/;

/** Preloží Markdown po riadkoch (dávkovo), štruktúru a kód zachová. */
export async function translateMarkdownGoogle(md, tl) {
  if (!md.trim()) return md;
  const lines = md.replace(/\r\n?/g, '\n').split('\n');
  const jobs = []; // { idx, prefix, text, tokens }
  let inFence = false;
  lines.forEach((line, idx) => {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (inFence || !line.trim() || /^\s*\|/.test(line) || /^\s*(---+|\*\*\*+)\s*$/.test(line)) return;
    const m = PREFIX.exec(line);
    const tokens = [];
    const text = protect(m[2], tokens);
    if (!/[A-Za-z]{2}/.test(text.replace(/ZQX\d+XQZ/g, ''))) return;
    jobs.push({ idx, prefix: m[1], text, tokens });
  });
  // dávky do ~3500 znakov, oddelené prázdnym riadkom (Google ich zachová)
  let i = 0;
  while (i < jobs.length) {
    const batch = [];
    let size = 0;
    while (i < jobs.length && (batch.length === 0 || size + jobs[i].text.length < 3500)) {
      batch.push(jobs[i]);
      size += jobs[i].text.length + 2;
      i++;
    }
    const out = await googleRaw(batch.map((j) => j.text).join('\n\n'), tl);
    let parts = out.split(/\n\s*\n/);
    if (parts.length !== batch.length) {
      parts = [];
      for (const j of batch) parts.push(await googleRaw(j.text, tl));
    }
    batch.forEach((j, k) => {
      lines[j.idx] = j.prefix + restore((parts[k] ?? j.text).trim(), j.tokens);
    });

  }
  return lines.join('\n');
}
