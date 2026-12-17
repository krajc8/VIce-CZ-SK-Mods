/**
 * Malý a bezpečný prevod Markdownu z popisov modov na DOM (bez innerHTML).
 * Podporuje nadpisy, odseky, zoznamy, bloky kódu, `kód`, **tučné**, *kurzívu*, odkazy a obrázky (len https).
 */

export type LinkHandler = (url: string) => void;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (text !== undefined) e.textContent = text;
  return e;
}

const INLINE = /(`[^`]+`)|(!\[[^\]]*\]\([^)\s]+\))|(\[[^\]]+\]\([^)\s]+\))|(\*\*[^*]+\*\*)|(__[^_]+__)|(\*[^*\s][^*]*\*)|(https:\/\/[^\s)<>]+)/g;

function absolute(url: string, base: string): string {
  if (/^https:\/\//i.test(url)) return url;
  if (base && !/^[a-z]+:/i.test(url) && !url.startsWith('#')) {
    try {
      return new URL(url, `${base.replace(/\/?$/, '/')}blob/HEAD/`).toString();
    } catch {
      return '';
    }
  }
  return '';
}

function inline(parent: HTMLElement, text: string, onLink: LinkHandler, base: string): void {
  let last = 0;
  INLINE.lastIndex = 0;
  for (let m = INLINE.exec(text); m; m = INLINE.exec(text)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const tok = m[0];
    if (m[1]) parent.append(el('code', tok.slice(1, -1)));
    else if (m[2]) {
      const mm = /^!\[([^\]]*)\]\(([^)\s]+)\)$/.exec(tok);
      const src = absolute(mm?.[2] ?? '', base).replace('/blob/HEAD/', '/raw/HEAD/');
      if (src) {
        const img = el('img');
        img.src = src;
        img.alt = mm?.[1] ?? '';
        img.loading = 'lazy';
        parent.append(img);
      }
    } else if (m[3]) {
      const mm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
      const href = absolute(mm?.[2] ?? '', base);
      const label = mm?.[1] ?? '';
      if (href) {
        const a = el('a');
        inline(a, label, onLink, base);
        a.href = '#';
        a.title = href;
        a.addEventListener('click', (ev) => {
          ev.preventDefault();
          onLink(href);
        });
        parent.append(a);
      } else inline(parent, label, onLink, base);
    } else if (m[4] || m[5]) {
      const b = el('strong');
      inline(b, tok.slice(2, -2), onLink, base);
      parent.append(b);
    } else if (m[6]) {
      const i = el('em');
      inline(i, tok.slice(1, -1), onLink, base);
      parent.append(i);
    } else if (m[7]) {
      const a = el('a', tok);
      a.href = '#';
      a.addEventListener('click', (ev) => {
        ev.preventDefault();
        onLink(tok);
      });
      parent.append(a);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

/** Vykreslí Markdown do kontajnera. `base` = URL repozitára pre relatívne odkazy. */
export function renderMarkdown(target: HTMLElement, md: string, onLink: LinkHandler, base = ''): void {
  target.replaceChildren();
  const lines = md.replace(/\r\n?/g, '\n').replace(/<[^>]+>/g, '').split('\n');
  let para: string[] = [];
  let list: HTMLUListElement | HTMLOListElement | null = null;
  const flush = (): void => {
    if (para.length > 0) {
      const p = el('p');
      inline(p, para.join(' '), onLink, base);
      target.append(p);
      para = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = /^\s*(```|~~~)/.exec(line);
    if (fence) {
      flush();
      list = null;
      const code: string[] = [];
      for (i++; i < lines.length && !(lines[i] ?? '').trim().startsWith(fence[1] ?? '```'); i++) code.push(lines[i] ?? '');
      const pre = el('pre');
      pre.append(el('code', code.join('\n')));
      target.append(pre);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      list = null;
      const level = Math.min(4, (h[1] ?? '#').length + 1);
      const tag = (['h2', 'h3', 'h4'] as const)[Math.max(0, level - 2)] ?? 'h4';
      const e = el(tag);
      inline(e, (h[2] ?? '').replace(/#+\s*$/, ''), onLink, base);
      target.append(e);
      continue;
    }
    const ul = /^\s*[-*•+]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ul || ol) {
      flush();
      const want = ul ? 'UL' : 'OL';
      if (!list || list.tagName !== want) {
        list = ul ? el('ul') : el('ol');
        target.append(list);
      }
      const li = el('li');
      inline(li, (ul ? ul[1] : ol?.[1]) ?? '', onLink, base);
      list.append(li);
      continue;
    }
    if (/^\s*(---+|\*\*\*+)\s*$/.test(line)) {
      flush();
      list = null;
      target.append(el('hr'));
      continue;
    }
    if (line.trim() === '') {
      flush();
      list = null;
      continue;
    }
    if (list && /^\s{2,}\S/.test(line)) {
      const li = list.lastElementChild;
      if (li instanceof HTMLElement) {
        li.append(' ');
        inline(li, line.trim(), onLink, base);
        continue;
      }
    }
    list = null;
    para.push(line.trim().replace(/^>\s?/, ''));
  }
  flush();
}
