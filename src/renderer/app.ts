import { compareVersions, compatOf } from '../shared/compat.js';
import { isMsgKey, t, type MsgKey } from '../shared/i18n.js';
import type {
  ActionResult,
  AppUpdate,
  Catalog,
  CatalogMod,
  Compat,
  CzechInfo,
  DepIssue,
  InstallPlan,
  InstalledMod,
  Lang,
  ModsApi,
  PortCzech,
  PortFamily,
  PortInfo,
  Progress,
  Settings,
} from '../shared/types.js';
import { renderMarkdown } from './markdown.js';

declare global {
  interface Window {
    api: ModsApi;
  }
}

const api = window.api;

type CompatFilter = 'all' | 'active' | 'any';
type SortKey = 'popular' | 'newest' | 'updated' | 'name';

const COMPAT_FILTERS: readonly CompatFilter[] = ['all', 'active', 'any'];
const SORT_KEYS: readonly SortKey[] = ['popular', 'newest', 'updated', 'name'];

/** Ikona a farba kategórie (karty bez bannera dostanú farebný prechod). */
const CATEGORY_STYLE: Readonly<Record<string, { icon: string; color: string }>> = {
  '': { icon: '✨', color: '#ff3e9a' },
  fun: { icon: '🎉', color: '#ff3e9a' },
  menus: { icon: '🧰', color: '#ff9a3c' },
  launchers: { icon: '🚀', color: '#2de2e6' },
  multiplayer: { icon: '👥', color: '#7c5cff' },
  hooks: { icon: '🔌', color: '#3ee8a1' },
  graphics: { icon: '🎨', color: '#ffd23c' },
  fixes: { icon: '🔧', color: '#5ca8ff' },
  other: { icon: '📦', color: '#9c8fab' },
};

function catStyle(c: string): { icon: string; color: string } {
  return CATEGORY_STYLE[c] ?? { icon: '📦', color: '#9c8fab' };
}

const COMPAT_ICON: Readonly<Record<Compat, string>> = { verified: '✓', mixed: '±', related: '≈', failed: '✗', unknown: '?' };

interface State {
  settings: Settings;
  ports: PortInfo[];
  catalog: Catalog | null;
  installed: InstalledMod[];
  czech: CzechInfo | null;
  czechStates: PortCzech[];
  tab: 'mods' | 'czech' | 'settings';
  search: string;
  category: string;
  compatFilter: CompatFilter;
  sort: SortKey;
  onlyInstalled: boolean;
  openMod: string;
  busy: boolean;
  version: string;
  /** Posledný známy stav aktualizácie programu. */
  update: AppUpdate | null;
  /** Verzia, ktorej pás používateľ skryl tlačidlom „Neskôr“ (len do reštartu programu). */
  updateDismissed: string;
}

const REPO = 'krajc8/VIce-CZ-SK-Mods';

const state: State = {
  settings: { lang: 'sk', gameDir: '', portRoots: [], activePort: '', portOverrides: {}, czechAutoUpdate: true, toolsDir: '' },
  ports: [],
  catalog: null,
  installed: [],
  czech: null,
  czechStates: [],
  tab: 'mods',
  search: '',
  category: '',
  compatFilter: 'all',
  sort: 'popular',
  onlyInstalled: false,
  openMod: '',
  busy: false,
  version: '',
  update: null,
  updateDismissed: '',
};

// ---------- pomocné ----------

function byId<T extends HTMLElement>(id: string, type: new () => T): T {
  const e = document.getElementById(id);
  if (!(e instanceof type)) throw new Error(`#${id}`);
  return e;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = '', text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function tr(key: MsgKey, params: Readonly<Record<string, string | number>> = {}): string {
  return t(state.settings.lang, key, params);
}

function button(label: string, cls: string, onClick: () => void | Promise<void>): HTMLButtonElement {
  const b = el('button', `btn ${cls}`.trim(), label);
  b.addEventListener('click', (ev) => {
    ev.stopPropagation();
    void onClick();
  });
  return b;
}

let toastTimer = 0;
function toast(msg: string, kind: 'ok' | 'bad' | '' = ''): void {
  if (!msg) return;
  const box = byId('toast', HTMLDivElement);
  box.className = `toast ${kind}`;
  box.textContent = msg;
  window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => box.classList.add('hidden'), kind === 'bad' ? 9000 : 5000);
}

function result(r: ActionResult): void {
  if (r.message) toast(r.message, r.ok ? 'ok' : 'bad');
}

function activePort(): PortInfo | null {
  const a = state.settings.activePort.toLowerCase();
  return state.ports.find((p) => p.dir.toLowerCase() === a) ?? state.ports[0] ?? null;
}

function installedOn(modId: string, port: PortInfo | null): InstalledMod | undefined {
  return state.installed.find(
    (m) => m.id === modId && (m.kind === 'tool' || (port !== null && m.port.toLowerCase() === port.dir.toLowerCase())),
  );
}

function installedFor(modId: string): InstalledMod | undefined {
  return installedOn(modId, activePort());
}

/** Kratšie meno portu pre štítky: názov z PortWatch, inak názov priečinka. */
function portLabel(p: PortInfo): string {
  return p.buildName || p.name;
}

function isActive(p: PortInfo): boolean {
  return activePort()?.dir.toLowerCase() === p.dir.toLowerCase();
}

function hasUpdate(mod: CatalogMod, inst: InstalledMod | undefined): boolean {
  const v = mod.release?.version ?? '';
  if (!inst || !v || !inst.version) return false;
  return compareVersions(v, inst.version) > 0;
}

/** Vydanie sa dá hľadať priamo na serveri modu, aj keď ho PortWatch neuvádza. */
function installable(mod: CatalogMod): boolean {
  return ['github', 'gitlab', 'codeberg', 'codefloe', 'gitea', 'forgejo'].includes(mod.forge.toLowerCase()) && mod.repo !== '';
}

function compatOn(mod: CatalogMod, port: PortInfo | null): Compat {
  return compatOf(mod, port, state.catalog?.ports ?? []);
}

function compat(mod: CatalogMod): Compat {
  return compatOn(mod, activePort());
}

function catLabel(c: string): string {
  const key = `cat_${c}`;
  return isMsgKey(key) ? tr(key) : c;
}

function familyLabel(f: PortFamily): string {
  return tr(`family_${f}`);
}

function fmtDate(iso: string | number): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(state.settings.lang === 'cs' ? 'cs-CZ' : 'sk-SK');
}

// ---------- progres ----------

const progressBars = new Map<string, HTMLDivElement>();

function progressBar(taskId: string): HTMLDivElement {
  const wrap = el('div', 'progress');
  const bar = el('div');
  wrap.append(bar);
  progressBars.set(taskId, bar);
  return wrap;
}

function onProgress(p: Progress): void {
  const bar = progressBars.get(p.taskId);
  if (bar) bar.style.width = p.total > 0 ? `${Math.min(100, (p.received / p.total) * 100)}%` : '100%';
  const label = document.querySelector(`[data-task="${p.taskId}"]`);
  if (label) label.textContent = p.total > 0 ? `${p.message} ${Math.round((p.received / p.total) * 100)} %` : p.message;
}

// ---------- mody ----------

function iconFor(mod: CatalogMod): HTMLElement {
  if (mod.iconUrl.startsWith('https://')) {
    const img = el('img', 'icon');
    img.src = mod.iconUrl;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => img.replaceWith(el('div', 'icon', mod.name.slice(0, 1).toUpperCase())));
    return img;
  }
  return el('div', 'icon', mod.name.slice(0, 1).toUpperCase());
}

function tagsFor(mod: CatalogMod): HTMLElement {
  const tags = el('div', 'tags');
  const c = compat(mod);
  tags.append(el('span', `tag ${c}`, tr(`compat_${c}`)));
  tags.append(el('span', 'tag', catLabel(mod.category)));
  const inst = installedFor(mod.id);
  if (inst) tags.append(el('span', 'tag installed', `${tr('installed')} ${inst.version}`));
  if (hasUpdate(mod, inst)) tags.append(el('span', 'tag update', tr('updateAvailable', { v: mod.release?.version ?? '' })));
  if (mod.release?.version && !inst) tags.append(el('span', 'tag', mod.release.version));
  return tags;
}

function inCategory(m: CatalogMod, c: string): boolean {
  return c === '' || m.category === c || m.also.includes(c);
}

/** Mody po všetkých filtroch okrem kategórie (z nich sa počítajú čísla na tlačidlách kategórií). */
function modsBeforeCategory(): CatalogMod[] {
  const mods = state.catalog?.mods ?? [];
  const q = state.search.trim().toLowerCase();
  return mods.filter((m) => {
    if (state.onlyInstalled && !state.installed.some((x) => x.id === m.id)) return false;
    if (state.compatFilter === 'active' && compat(m) !== 'verified') return false;
    if (state.compatFilter === 'any' && !state.ports.some((p) => compatOn(m, p) === 'verified')) return false;
    if (q && !`${m.name} ${m.summary} ${m.repo} ${m.devs.join(' ')}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

function sortMods(list: CatalogMod[]): CatalogMod[] {
  const by: Record<SortKey, (a: CatalogMod, b: CatalogMod) => number> = {
    popular: (a, b) => b.likes - a.likes || a.name.localeCompare(b.name),
    newest: (a, b) => b.listedAt - a.listedAt,
    updated: (a, b) => Math.max(b.updatedAt, b.release?.publishedAt ?? 0) - Math.max(a.updatedAt, a.release?.publishedAt ?? 0),
    name: (a, b) => a.name.localeCompare(b.name, state.settings.lang),
  };
  return [...list].sort(by[state.sort]);
}

function bannerFor(mod: CatalogMod): HTMLElement {
  const st = catStyle(mod.category);
  const box = el('div', 'banner-box');
  box.style.setProperty('--cat', st.color);
  const src = [mod.bannerUrl, ...mod.gallery].find((u) => u.startsWith('https://'));
  const fallback = (): void => {
    box.classList.add('no-img');
    box.append(el('span', 'banner-glyph', mod.name.slice(0, 1).toUpperCase()));
  };
  if (src) {
    const img = el('img', 'banner-cover');
    img.src = src;
    img.alt = '';
    img.loading = 'lazy';
    img.addEventListener('error', () => {
      img.remove();
      fallback();
    });
    box.append(img);
  } else {
    fallback();
  }
  box.append(el('span', 'pill pill-left', `${st.icon} ${catLabel(mod.category)}`));
  if (mod.release?.version) box.append(el('span', 'pill pill-right', mod.release.version));
  return box;
}

/** Pásik so všetkými portmi používateľa – pri každom je vidieť, či na ňom mod funguje. */
function portStrip(mod: CatalogMod): HTMLElement {
  const strip = el('div', 'port-strip');
  if (state.ports.length === 0) {
    strip.append(el('span', 'pchip unknown', `? ${tr('compat_unknown')}`));
    return strip;
  }
  for (const p of state.ports) {
    const c = compatOn(mod, p);
    const inst = installedOn(mod.id, p);
    const chip = el('span', `pchip ${c}${isActive(p) ? ' active' : ''}${inst ? ' inst' : ''}`, `${COMPAT_ICON[c]} ${portLabel(p)}`);
    chip.title = `${p.name} – ${tr(`compatShort_${c}`)}${inst ? ` · ${tr('installed')} ${inst.version}` : ''}\n${p.dir}`;
    strip.append(chip);
  }
  return strip;
}

function renderMods(): void {
  const grid = byId('modGrid', HTMLDivElement);
  grid.replaceChildren();
  const cat = state.catalog;
  renderCategories();
  if (!cat) {
    grid.append(el('div', 'muted', tr('loading')));
    return;
  }
  const errBox = byId('catalogError', HTMLDivElement);
  errBox.classList.toggle('hidden', !cat.error);
  errBox.textContent = cat.error ? tr('catalogOffline', { e: cat.error }) : '';
  const list = sortMods(modsBeforeCategory().filter((m) => inCategory(m, state.category)));
  byId('modsCount', HTMLSpanElement).textContent = tr('modsCount', { n: list.length });
  if (list.length === 0) grid.append(el('div', 'muted empty', tr('noMods')));
  for (const mod of list) {
    const card = el('div', 'mod');
    const inst = installedFor(mod.id);
    if (inst) card.classList.add('is-installed');
    const body = el('div', 'mod-body');
    const head = el('div', 'mod-head');
    const titles = el('div', 'grow');
    titles.append(el('h3', '', mod.name), el('div', 'muted small', mod.devs.join(', ') || mod.repo));
    head.append(iconFor(mod), titles);
    body.append(head, el('p', '', mod.summary));
    const flags = el('div', 'tags');
    if (inst) flags.append(el('span', 'tag installed', `${tr('installed')} ${inst.version}`));
    if (hasUpdate(mod, inst)) flags.append(el('span', 'tag update', tr('updateAvailable', { v: mod.release?.version ?? '' })));
    if (mod.verified) flags.append(el('span', 'tag', tr('verifiedDev')));
    if (flags.childElementCount > 0) body.append(flags);
    const foot = el('div', 'mod-foot');
    foot.append(portStrip(mod), el('span', 'likes', `♥ ${mod.likes}`));
    body.append(foot);
    card.append(bannerFor(mod), body);
    card.addEventListener('click', () => openDetail(mod.id));
    grid.append(card);
  }
}

function renderCategories(): void {
  const box = byId('catChips', HTMLDivElement);
  box.replaceChildren();
  const base = modsBeforeCategory();
  const cats = ['', ...(state.catalog?.categories ?? [])];
  for (const c of cats) {
    const st = catStyle(c);
    const n = base.filter((m) => inCategory(m, c)).length;
    const b = el('button', `chip${state.category === c ? ' active' : ''}`);
    b.style.setProperty('--cat', st.color);
    b.append(el('span', 'chip-icon', st.icon), el('span', '', c === '' ? tr('allCategories') : catLabel(c)), el('span', 'chip-n', String(n)));
    b.addEventListener('click', () => {
      state.category = c;
      renderMods();
    });
    box.append(b);
  }
}

function renderFilterSelects(): void {
  const cf = byId('compatFilter', HTMLSelectElement);
  cf.replaceChildren(...COMPAT_FILTERS.map((f) => new Option(tr(`compatFilter_${f}`), f)));
  cf.value = state.compatFilter;
  const so = byId('sort', HTMLSelectElement);
  so.replaceChildren(...SORT_KEYS.map((k) => new Option(tr(`sort_${k}`), k)));
  so.value = state.sort;
  const legend = byId('legend', HTMLDivElement);
  legend.replaceChildren(el('span', 'muted', tr('legendTitle')));
  for (const c of ['verified', 'mixed', 'related', 'failed', 'unknown'] as const) {
    legend.append(el('span', `pchip ${c}`, `${COMPAT_ICON[c]} ${tr(`compatShort_${c}`)}`));
  }
  legend.append(el('span', 'pchip active legend-active', tr('legendActive')));
}

/** Tabuľka v detaile modu: kompatibilita a inštalácia pre každý port zvlášť. */
function portsTable(mod: CatalogMod): HTMLElement {
  const wrap = el('div', 'ports-box');
  wrap.append(el('h3', '', tr('yourPorts')));
  if (state.ports.length === 0) {
    wrap.append(el('div', 'note warn', tr('noPort')));
    return wrap;
  }
  const canInstall = mod.release !== null || installable(mod);
  for (const p of state.ports) {
    const c = compatOn(mod, p);
    const inst = installedOn(mod.id, p);
    const row = el('div', `prow ${c}${isActive(p) ? ' active' : ''}`);
    const g = el('div', 'grow');
    const title = el('div', 'title', portLabel(p));
    if (isActive(p)) title.append(el('span', 'tag', tr('activePortTag')));
    g.append(title, el('div', 'muted path', p.dir));
    const rep = mod.works.find((w) => w.build.toLowerCase() === p.buildKey.toLowerCase() && p.buildKey !== '');
    if (rep) g.append(el('div', 'muted small', tr('reportLine', { y: rep.yes, n: rep.n })));
    row.append(el('span', `pbadge ${c}`, COMPAT_ICON[c]), g, el('span', `tag ${c}`, tr(`compatShort_${c}`)));
    if (inst) row.append(el('span', 'tag installed', `${tr('installed')} ${inst.version}`));
    if (canInstall && mod.rule?.kind !== 'tool') {
      const label = inst ? (hasUpdate(mod, inst) ? tr('update') : tr('reinstall')) : tr('installHere');
      row.append(
        button(label, inst ? 'ghost small' : 'small', async () => {
          if (!isActive(p)) {
            await save({ activePort: p.dir });
            renderPortSelect();
          }
          await startInstall(mod);
        }),
      );
    }
    if (inst && inst.kind !== 'tool') row.append(button(tr('uninstall'), 'danger small', () => doUninstall(mod, inst)));
    if (inst && inst.kind !== 'tool' && inst.kind !== 'manual') void installedDeps(mod, p, g, row);
    wrap.append(row);
  }
  return wrap;
}

/** Nainštalovaný mod: chýbajú mu knižnice? Ak sa dajú doinštalovať, pridá tlačidlo. */
async function installedDeps(mod: CatalogMod, p: PortInfo, info: HTMLElement, row: HTMLElement): Promise<void> {
  const issues = await api.checkDeps(mod.id, p.dir);
  if (issues.length === 0 || state.openMod !== mod.id || !row.isConnected) return;
  const warn = el('div', 'note bad small', tr('depInstalledWarn', { list: issues.map((i) => i.name).join(', ') }));
  info.append(warn);
  for (const i of issues.filter((x) => x.state === 'missing' && x.note)) info.append(el('div', 'muted small', `${i.name}: ${i.note}`));
  if (!issues.some((i) => i.state === 'auto')) return;
  const fix = button(tr('depFix'), 'small', async () => {
    if (state.busy) return;
    state.busy = true;
    fix.disabled = true;
    const taskId = `deps-${Date.now()}`;
    const label = el('div', 'muted small', tr('loading'));
    label.dataset['task'] = taskId;
    info.append(label, progressBar(taskId));
    try {
      result(await api.fixDeps(mod.id, p.dir, taskId));
      await refreshInstalled();
    } finally {
      progressBars.delete(taskId);
      state.busy = false;
    }
  });
  row.append(fix);
}

function openDetail(modId: string): void {
  const mod = state.catalog?.mods.find((m) => m.id === modId);
  if (!mod) return;
  state.openMod = modId;
  const panel = byId('drawerPanel', HTMLDivElement);
  panel.replaceChildren();
  if (mod.bannerUrl.startsWith('https://')) {
    const b = el('img', 'banner-img');
    b.src = mod.bannerUrl;
    b.alt = '';
    b.addEventListener('error', () => b.remove());
    panel.append(b);
  }
  const d = el('div', 'detail');
  const head = el('div', 'detail-head');
  const titles = el('div', 'grow');
  titles.append(el('h2', '', mod.name), el('div', 'muted', `${mod.devs.join(', ') || mod.repo} · ${catLabel(mod.category)}`));
  head.append(iconFor(mod), titles, button(tr('close'), 'ghost small', closeDetail));
  d.append(head);
  d.append(tagsFor(mod));

  const actions = el('div', 'actions');
  const inst = installedFor(mod.id);
  if (mod.release || installable(mod)) {
    const label = inst ? (hasUpdate(mod, inst) ? tr('update') : tr('reinstall')) : tr('install');
    actions.append(button(label, '', () => startInstall(mod)));
  } else {
    actions.append(el('span', 'muted', tr('noRelease')));
  }
  if (inst) {
    if (inst.kind === 'tool') {
      actions.append(button(tr('runTool'), 'ghost', async () => result(await api.runTool(mod.id))));
      actions.append(button(tr('openFolder'), 'ghost', () => api.openFolder(inst.toolDir)));
    }
    actions.append(button(tr('uninstall'), 'danger', () => doUninstall(mod, inst)));
  }
  if (mod.repoUrl) actions.append(button(tr('openRepo'), 'ghost', () => api.openUrl(mod.repoUrl)));
  d.append(actions);
  d.append(portsTable(mod));
  if (mod.rule) d.append(el('div', 'note', `${tr(`kind_${mod.rule.kind}`)}${mod.rule.note ? ` – ${mod.rule.note}` : ''}`));

  if (!mod.translated && mod.body) d.append(el('div', 'note warn', tr('notTranslated')));
  else if (mod.machineTranslated) d.append(el('div', 'note', tr('machineTranslated')));
  const md = el('div', 'md');
  renderMarkdown(md, mod.body || mod.summary, (url) => void api.openUrl(url), mod.repoUrl);
  d.append(md);

  if (mod.gallery.length > 0) {
    const g = el('div', 'gallery');
    for (const src of mod.gallery.filter((x) => x.startsWith('https://'))) {
      const img = el('img');
      img.src = src;
      img.alt = '';
      img.loading = 'lazy';
      img.addEventListener('click', () => void api.openUrl(src));
      g.append(img);
    }
    d.append(g);
  }

  const info = el('table');
  const row = (k: string, v: string): void => {
    if (!v) return;
    const r = el('tr');
    r.append(el('th', '', k), el('td', '', v));
    info.append(r);
  };
  row(tr('version'), mod.release ? `${mod.release.version} (${fmtDate(mod.release.publishedAt)})` : '');
  row(tr('author'), mod.devs.join(', '));
  row(tr('licence'), mod.licence);
  row('♥', String(mod.likes));
  row(tr('reports'), mod.works.map((w) => `${w.name}: ${w.yes}/${w.n}`).join(' · '));
  d.append(info);
  panel.append(d);
  byId('drawer', HTMLDivElement).classList.remove('hidden');
}

function closeDetail(): void {
  state.openMod = '';
  byId('drawer', HTMLDivElement).classList.add('hidden');
}

// ---------- inštalácia ----------

function openModal(): HTMLDivElement {
  const panel = byId('modalPanel', HTMLDivElement);
  panel.replaceChildren();
  byId('modal', HTMLDivElement).classList.remove('hidden');
  return panel;
}

function closeModal(): void {
  byId('modal', HTMLDivElement).classList.add('hidden');
}

function isPlan(v: InstallPlan | ActionResult): v is InstallPlan {
  return 'planId' in v;
}

async function refreshInstalled(): Promise<void> {
  state.installed = await api.installed();
  renderMods();
  if (state.openMod) openDetail(state.openMod);
}

async function startInstall(mod: CatalogMod): Promise<void> {
  if (state.busy) return;
  if (!activePort()) {
    toast(tr('warnNoPort'), 'bad');
    return;
  }
  state.busy = true;
  const taskId = `mod-${Date.now()}`;
  const panel = openModal();
  panel.append(el('h2', '', tr('planTitle', { name: mod.name, v: mod.release?.version ?? '' })));
  const label = el('div', 'muted', tr('loading'));
  label.dataset['task'] = taskId;
  panel.append(label, progressBar(taskId));
  try {
    const r = await api.planInstall(mod.id, taskId);
    if (!isPlan(r)) {
      closeModal();
      result(r);
      return;
    }
    showPlan(r);
  } finally {
    progressBars.delete(taskId);
    state.busy = false;
  }
}

function showPlan(plan: InstallPlan): void {
  const panel = openModal();
  panel.append(el('h2', '', tr('planTitle', { name: plan.modName, v: plan.version })));
  panel.append(el('div', 'muted', `${plan.assetName} · ${tr(`kind_${plan.kind}`)}`));
  panel.append(el('div', `note ${plan.checksum === 'verified' ? 'ok' : 'warn'}`, tr(plan.checksum === 'verified' ? 'checksumOk' : 'checksumNone')));
  for (const w of plan.warnings) panel.append(el('div', 'note warn', w));
  if (plan.kind !== 'manual' && plan.kind !== 'script') panel.append(depsBox(plan.deps));
  if (plan.kind === 'manual') {
    panel.append(el('p', '', tr('planManual')));
  } else if (plan.kind === 'script') {
    panel.append(el('p', '', tr('planScript')), el('div', 'note path', plan.script));
  } else {
    if (plan.kind === 'tool') panel.append(el('p', '', tr('planTool', { dir: plan.targetDir })));
    panel.append(el('p', '', tr('planFiles', { n: plan.entries.length })));
    const table = el('table');
    const head = el('tr');
    head.append(el('th', '', tr('planFile')), el('th', '', tr('planTarget')));
    table.append(head);
    for (const e of plan.entries.slice(0, 400)) {
      const r = el('tr');
      const target = el('td', 'path', e.to);
      if (e.overwrite) target.append(el('div', 'tag related', tr('planOverwrite')));
      r.append(el('td', 'path', e.from), target);
      table.append(r);
    }
    panel.append(table);
    if (plan.entries.length > 400) panel.append(el('div', 'muted', `… +${plan.entries.length - 400}`));
  }
  const actions = el('div', 'actions');
  const hasAuto = plan.deps.some((d) => d.state === 'auto');
  const label = plan.kind === 'manual' ? tr('openFolder') : hasAuto ? tr('depConfirmAuto') : tr('planConfirm');
  const cancel = button(tr('cancel'), 'ghost', async () => {
    closeModal();
    await api.cancelPlan(plan.planId);
  });
  const ok = button(label, '', async () => {
    ok.disabled = true;
    cancel.disabled = true;
    // priebeh doinštalovania knižníc a potrebných modov
    const status = el('div', 'muted', tr('loading'));
    status.dataset['task'] = plan.taskId;
    actions.before(status, progressBar(plan.taskId));
    try {
      const r = await api.applyPlan(plan.planId);
      closeModal();
      result(r);
      await refreshInstalled();
    } finally {
      progressBars.delete(plan.taskId);
    }
  });
  actions.append(ok, cancel);
  panel.append(actions);
}

/** Popis jednej chýbajúcej knižnice alebo potrebného modu. */
function depLine(d: DepIssue): HTMLElement {
  const row = el('div', `dep ${d.state}`);
  const name = d.source === 'vcredist' ? `${d.name} – ${tr('depVcName')}` : d.name;
  const head = el('div', 'dep-head');
  head.append(el('span', `pbadge ${d.state === 'auto' ? 'verified' : 'failed'}`, d.state === 'auto' ? '⬇' : '✗'), el('b', '', name));
  head.append(el('span', `tag ${d.state === 'auto' ? 'verified' : 'failed'}`, tr(d.state === 'auto' ? 'depAuto' : 'depMissing')));
  row.append(head);
  if (d.source === 'mod' && d.modName && d.modName !== d.name) row.append(el('div', 'muted small', tr('depViaMod', { name: d.modName })));
  if (d.neededBy.length > 0) row.append(el('div', 'muted small', tr('depNeededBy', { list: d.neededBy.join(', ') })));
  if (d.note) row.append(el('div', 'small', d.note));
  return row;
}

function depsBox(deps: readonly DepIssue[]): HTMLElement {
  const box = el('div', 'deps-box');
  box.append(el('h3', '', tr('depTitle')));
  if (deps.length === 0) {
    box.append(el('div', 'note ok', tr('depAllOk')));
    return box;
  }
  for (const d of deps) box.append(depLine(d));
  if (deps.some((d) => d.state === 'missing')) box.append(el('div', 'note bad', tr('depMissingWarn')));
  return box;
}

async function doUninstall(mod: CatalogMod, inst: InstalledMod): Promise<void> {
  const r = await api.uninstall(mod.id, inst.port);
  result(r);
  await refreshInstalled();
}

// ---------- čeština ----------

async function loadCzech(force: boolean): Promise<void> {
  const [info, states] = await Promise.all([api.czechInfo(force), api.czechStates()]);
  state.czech = info;
  state.czechStates = states;
  renderCzech();
}

/** Ukazovateľ postupu opravy: ručne opravené + skontrolované bez zmeny = hotovo, zvyšok strojový preklad. */
function czechProgress(total: number, fixedRaw: number, checkedRaw: number): HTMLElement {
  const fixed = Math.min(Math.max(fixedRaw, 0), total);
  // checkedKeys = všetky skontrolované texty (opravené sú ich podmnožina)
  const done = Math.min(Math.max(checkedRaw, fixed), total);
  const checkedOnly = done - fixed;
  const nf = new Intl.NumberFormat(state.settings.lang === 'cs' ? 'cs-CZ' : 'sk-SK');
  const pctNum = (n: number): number => (n / total) * 100;
  const pct = (n: number): string => pctNum(n).toFixed(1).replace('.', ',');
  const box = el('div', 'czprog');
  const head = el('div', 'czprog-head');
  head.append(el('span', '', tr('czechProgressDone', { d: nf.format(done), t: nf.format(total) })), el('strong', 'czprog-pct', `${pct(done)} %`));
  const bar = el('div', 'czprog-bar');
  const segFixed = el('div', 'seg fixed');
  segFixed.style.width = `${pctNum(fixed)}%`;
  segFixed.title = `${tr('czechLegendFixed', { f: nf.format(fixed) })} (${pct(fixed)} %)`;
  const segChecked = el('div', 'seg checked');
  segChecked.style.width = `${pctNum(checkedOnly)}%`;
  segChecked.title = `${tr('czechLegendChecked', { c: nf.format(checkedOnly) })} (${pct(checkedOnly)} %)`;
  bar.append(segFixed, segChecked);
  const legend = el('div', 'czprog-legend');
  const item = (cls: string, text: string): HTMLElement => {
    const i = el('span', 'item');
    i.append(el('i', `dot ${cls}`), document.createTextNode(text));
    return i;
  };
  legend.append(
    item('fixed', `${tr('czechLegendFixed', { f: nf.format(fixed) })} (${pct(fixed)} %)`),
    item('checked', `${tr('czechLegendChecked', { c: nf.format(checkedOnly) })} (${pct(checkedOnly)} %)`),
    item('rest', `${tr('czechLegendRest', { r: nf.format(total - done) })}`),
  );
  box.append(head, bar, legend);
  return box;
}

function renderCzech(): void {
  byId('czechTitle', HTMLHeadingElement).textContent = tr('czechTitle');
  byId('czechIntro', HTMLParagraphElement).textContent = tr('czechIntro');
  byId('czechAutoLabel', HTMLSpanElement).textContent = tr('czechAuto');
  byId('czechAuto', HTMLInputElement).checked = state.settings.czechAutoUpdate;
  const info = byId('czechInfo', HTMLDivElement);
  info.replaceChildren();
  const c = state.czech;
  if (!c) info.append(el('div', 'muted', tr('loading')));
  else if (!c.available) info.append(el('div', 'note warn', tr('czechNotPublished')));
  else {
    info.append(el('div', '', tr('czechVersion', { v: c.version, d: fmtDate(c.date) })));
    if (c.totalTexts > 0) info.append(czechProgress(c.totalTexts, c.fixedTexts, c.checkedKeys));
  }
  const list = byId('czechPorts', HTMLDivElement);
  list.replaceChildren();
  if (state.ports.length === 0) list.append(el('div', 'note warn', tr('noPort')));
  for (const p of state.ports) {
    const st = state.czechStates.find((x) => x.port.toLowerCase() === p.dir.toLowerCase())?.state ?? 'none';
    const row = el('div', 'row');
    const g = el('div', 'grow');
    g.append(el('div', 'title', `${p.name} (${p.buildName || familyLabel(p.family)})`), el('div', 'muted path', p.dir));
    const taskId = `cz-${p.dir}`;
    const label = el('div', 'muted');
    label.dataset['task'] = taskId;
    g.append(label);
    const tagCls = st === 'current' ? 'verified' : st === 'outdated' ? 'update' : st === 'foreign' || st === 'unsupported' ? 'failed' : '';
    row.append(g, el('span', `tag ${tagCls}`, tr(`czech_${st}`)));
    if (st !== 'unsupported' && c?.available) {
      const canInstall = st !== 'current';
      if (canInstall) {
        row.append(
          button(st === 'outdated' ? tr('czechUpdate') : tr('czechInstall'), '', async () => {
            g.append(progressBar(taskId));
            result(await api.installCzech(p.dir, taskId));
            progressBars.delete(taskId);
            await loadCzech(false);
          }),
        );
      }
      if (st === 'current' || st === 'outdated') {
        row.append(
          button(tr('czechDisable'), 'ghost', async () => {
            result(await api.disableCzech(p.dir));
            await loadCzech(false);
          }),
        );
      }
    }
    list.append(row);
  }
}

// ---------- nastavenia ----------

async function save(patch: Partial<Settings>): Promise<void> {
  state.settings = await api.saveSettings({ ...state.settings, ...patch });
}

async function reloadPorts(): Promise<void> {
  state.ports = await api.ports();
  renderPortSelect();
}

function folderLine(label: string, value: string, onPick: (dir: string) => Promise<void>): HTMLElement {
  const wrap = el('div');
  wrap.append(el('label', 'field', label));
  const line = el('div', 'line');
  const input = el('input');
  input.type = 'text';
  input.value = value;
  input.readOnly = true;
  line.append(
    input,
    button(tr('choose'), 'ghost', async () => {
      const dir = await api.pickFolder(label, value);
      if (dir) await onPick(dir);
    }),
  );
  wrap.append(line);
  return wrap;
}

function portForm(p: PortInfo, host: HTMLElement): void {
  host.querySelector('.port-form')?.remove();
  const form = el('div', 'port-form');
  const which = el('select');
  which.append(new Option(tr('portOther'), ''));
  for (const ref of state.catalog?.ports ?? []) which.append(new Option(`${ref.name}${ref.status === 'retired' ? ' †' : ''}`, ref.key));
  which.value = p.buildKey;
  const fam = el('select');
  for (const f of ['vodka', 'larp', 'victory', 'generic'] as const) fam.append(new Option(familyLabel(f), f));
  fam.value = p.family;
  which.addEventListener('change', () => {
    const ref = state.catalog?.ports.find((x) => x.key === which.value);
    if (ref) fam.value = ref.family;
  });
  const mods = el('input');
  mods.type = 'text';
  mods.value = p.modsDir;
  form.append(el('span', '', tr('portWhich')), which, el('span', '', tr('portFamily')), fam, el('span', '', tr('portModsDir')), mods);
  const actions = el('div', 'actions');
  actions.append(
    button(tr('save'), '', async () => {
      const family = (['vodka', 'larp', 'victory', 'generic'] as const).find((f) => f === fam.value) ?? 'generic';
      const overrides = { ...state.settings.portOverrides, [p.dir.toLowerCase()]: { buildKey: which.value, family, modsDir: mods.value.trim() } };
      await save({ portOverrides: overrides });
      await reloadPorts();
      renderSettings();
      renderMods();
      toast(tr('saved'), 'ok');
    }),
  );
  form.append(el('span'), actions);
  host.append(form);
}

function renderSettings(): void {
  const box = byId('settingsBox', HTMLDivElement);
  box.replaceChildren();
  const s = state.settings;
  box.append(el('h2', '', tr('tabSettings')));

  box.append(el('label', 'field', tr('settingsLang')));
  const lang = el('select');
  lang.append(new Option('Slovenčina', 'sk'), new Option('Čeština', 'cs'));
  lang.value = s.lang;
  lang.addEventListener('change', () => void setLang(lang.value === 'cs' ? 'cs' : 'sk'));
  box.append(lang);

  box.append(
    folderLine(tr('settingsGame'), s.gameDir, async (dir) => {
      await save({ gameDir: dir });
      renderSettings();
    }),
  );

  box.append(el('label', 'field', tr('settingsPorts')));
  box.append(el('div', 'muted', tr('settingsPortsHelp')));
  for (const root of s.portRoots) {
    const line = el('div', 'line');
    const input = el('input');
    input.type = 'text';
    input.readOnly = true;
    input.value = root;
    line.append(
      input,
      button(tr('settingsRemove'), 'ghost', async () => {
        await save({ portRoots: s.portRoots.filter((r) => r !== root) });
        await reloadPorts();
        renderSettings();
      }),
    );
    box.append(line);
  }
  box.append(
    button(tr('settingsAddPorts'), 'ghost', async () => {
      const dir = await api.pickFolder(tr('settingsPorts'), s.portRoots[0] ?? s.gameDir);
      if (!dir) return;
      await save({ portRoots: [...s.portRoots, dir] });
      await reloadPorts();
      if (!state.settings.activePort && state.ports[0]) await save({ activePort: state.ports[0].dir });
      renderPortSelect();
      renderSettings();
      renderMods();
    }),
  );

  box.append(el('label', 'field', tr('detectedPorts')));
  if (state.ports.length === 0) box.append(el('div', 'note warn', tr('noPortsFound')));
  const list = el('div', 'list');
  for (const p of state.ports) {
    const row = el('div', 'row');
    const g = el('div', 'grow');
    g.append(el('div', 'title', `${p.name} – ${p.buildName || familyLabel(p.family)}`), el('div', 'muted path', p.dir));
    if (p.unknown) g.append(el('div', 'tag failed', tr('portUnknown')));
    row.append(g, el('span', 'tag', familyLabel(p.family)));
    row.append(button(tr('portSetup'), 'ghost small', () => portForm(p, row)));
    row.append(button(tr('openFolder'), 'ghost small', () => api.openFolder(p.dir)));
    list.append(row);
  }
  box.append(list);

  box.append(
    folderLine(tr('settingsTools'), s.toolsDir, async (dir) => {
      await save({ toolsDir: dir });
      renderSettings();
    }),
  );

  box.append(updateSection());
}

// ---------- hlavička, jazyk, aktualizácia programu ----------

function renderPortSelect(): void {
  const sel = byId('portSelect', HTMLSelectElement);
  sel.replaceChildren();
  if (state.ports.length === 0) sel.append(new Option(tr('noPort'), ''));
  for (const p of state.ports) sel.append(new Option(`${p.name} (${p.buildName || familyLabel(p.family)})`, p.dir));
  sel.value = activePort()?.dir ?? '';
}

function applyStaticTexts(): void {
  document.documentElement.lang = state.settings.lang;
  byId('tabMods', HTMLButtonElement).textContent = tr('tabMods');
  byId('tabCzech', HTMLButtonElement).textContent = tr('tabCzech');
  byId('tabSettings', HTMLButtonElement).textContent = tr('tabSettings');
  byId('portLabel', HTMLSpanElement).textContent = tr('port');
  byId('search', HTMLInputElement).placeholder = tr('search');
  renderFilterSelects();
  byId('onlyInstalledLabel', HTMLSpanElement).textContent = tr('onlyInstalled');
  byId('refresh', HTMLButtonElement).textContent = tr('refresh');
  byId('langSelect', HTMLSelectElement).value = state.settings.lang;
  byId('footer', HTMLElement).textContent = `v${state.version} · ${tr('source')} · github.com/krajc8/VIce-CZ-SK-Mods`;
}

async function setLang(lang: Lang): Promise<void> {
  await save({ lang });
  applyStaticTexts();
  renderPortSelect();
  state.catalog = await api.catalog(false);
  renderCategories();
  renderMods();
  renderCzech();
  if (state.tab === 'settings') renderSettings();
  if (state.openMod) openDetail(state.openMod);
}

function showTab(tab: State['tab']): void {
  state.tab = tab;
  for (const b of document.querySelectorAll<HTMLButtonElement>('.tab')) b.classList.toggle('active', b.dataset['tab'] === tab);
  for (const v of ['mods', 'czech', 'settings'] as const) byId(`view-${v}`, HTMLElement).classList.toggle('hidden', v !== tab);
  if (tab === 'czech') void loadCzech(false);
  if (tab === 'settings') renderSettings();
}

function renderUpdate(u: AppUpdate): void {
  state.update = u;
  renderUpdateBanner(u);
  const box = document.getElementById('updateBox');
  if (box) box.replaceWith(updateSection());
}

function renderUpdateBanner(u: AppUpdate): void {
  const banner = byId('banner', HTMLDivElement);
  const show =
    u.phase === 'downloading' || u.phase === 'ready' || (u.phase === 'available' && state.updateDismissed !== u.latest);
  banner.classList.toggle('hidden', !show);
  if (!show) return;
  banner.replaceChildren();
  if (u.phase === 'downloading' || u.phase === 'ready') {
    banner.append(el('span', '', tr('appUpdateDownloading', { p: u.percent })), updateBar(u.percent));
    return;
  }
  banner.append(el('span', '', tr('appUpdateAvail', { v: u.latest })));
  banner.append(button(u.hasInstaller ? tr('appUpdateInstall') : tr('appUpdateOpenPage'), 'small', installUpdate));
  banner.append(button(tr('appUpdateWhatsNew'), 'ghost small', () => showTab('settings')));
  banner.append(
    button(tr('appUpdateLater'), 'ghost small', () => {
      state.updateDismissed = u.latest;
      renderUpdateBanner(u);
    }),
  );
  if (u.message) banner.append(el('span', 'muted', u.message));
}

function updateBar(percent: number): HTMLElement {
  const bar = el('div', 'progress update-bar');
  const fill = el('div');
  fill.style.width = `${Math.max(0, Math.min(100, percent))}%`;
  bar.append(fill);
  return bar;
}

/** Stiahne a spustí inštalačku novej verzie (po potvrdení); bez inštalačky otvorí stránku vydania. */
async function installUpdate(): Promise<void> {
  const u = state.update;
  if (!u || (u.phase !== 'available' && u.phase !== 'ready')) return;
  if (!u.hasInstaller) {
    await api.openUrl(u.url);
    return;
  }
  if (!window.confirm(tr('appUpdateConfirm', { v: u.latest }))) return;
  const r = await api.installAppUpdate();
  if (!r.ok && /^https:\/\//i.test(r.message)) await api.openUrl(r.message);
  else result(r);
}

function locale(): string {
  return state.settings.lang === 'cs' ? 'cs-CZ' : 'sk-SK';
}

function formatDate(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(locale());
}

/** Sekcia „Aktualizácia programu“ v Nastaveniach. */
function updateSection(): HTMLElement {
  const box = el('div', 'update-box');
  box.id = 'updateBox';
  const u = state.update;
  box.append(el('label', 'field', tr('appUpdateTitle')));
  box.append(el('div', '', tr('appUpdateCurrent', { v: state.version })));

  let note: HTMLElement | null = null;
  if (u) {
    switch (u.phase) {
      case 'checking':
        note = el('div', 'note small', tr('appUpdateChecking'));
        break;
      case 'current':
        note = el('div', 'note small ok', tr('appUpdateUpToDate'));
        break;
      case 'available':
        note = el('div', 'note small warn', tr('appUpdateAvail', { v: u.latest }));
        break;
      case 'downloading':
      case 'ready':
        note = el('div', 'note small', tr('appUpdateDownloading', { p: u.percent }));
        note.append(updateBar(u.percent));
        break;
      case 'unpublished':
        note = el('div', 'note small', tr('appUpdateUnpublished'));
        break;
      case 'error':
        note = el('div', 'note small bad', tr('appUpdateError', { e: u.message }));
        break;
      case 'idle':
        break;
    }
  }
  if (note) box.append(note);
  if (u && u.checkedAt > 0) {
    box.append(el('div', 'muted', tr('appUpdateChecked', { t: new Date(u.checkedAt).toLocaleString(locale()) })));
  }

  const line = el('div', 'actions');
  const check = button(tr('appUpdateCheck'), 'ghost', async () => {
    renderUpdate(await api.checkAppUpdate());
  });
  check.disabled = u?.phase === 'checking' || u?.phase === 'downloading';
  line.append(check);
  if (u && (u.phase === 'available' || u.phase === 'ready')) {
    line.append(button(u.hasInstaller ? tr('appUpdateInstall') : tr('appUpdateOpenPage'), '', installUpdate));
  }
  line.append(button(tr('appUpdateReleases'), 'ghost', () => api.openUrl(u?.url || `https://github.com/${REPO}/releases`)));
  box.append(line);

  if (u && u.notes && (u.phase === 'available' || u.phase === 'ready' || u.phase === 'downloading')) {
    const date = u.published ? formatDate(u.published) : '';
    box.append(el('div', 'title', tr('appUpdateNotes', { v: u.latest }) + (date ? ` (${date})` : '')));
    const md = el('div', 'md update-notes');
    renderMarkdown(md, u.notes, (url) => void api.openUrl(url), `https://github.com/${REPO}`);
    box.append(md);
  }
  return box;
}

// ---------- štart ----------

async function loadCatalog(force: boolean): Promise<void> {
  state.catalog = await api.catalog(force);
  renderCategories();
  renderMods();
}

function bindEvents(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>('.tab')) {
    b.addEventListener('click', () => {
      const tab = b.dataset['tab'];
      if (tab === 'mods' || tab === 'czech' || tab === 'settings') showTab(tab);
    });
  }
  byId('langSelect', HTMLSelectElement).addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    void setLang(v === 'cs' ? 'cs' : 'sk');
  });
  byId('portSelect', HTMLSelectElement).addEventListener('change', async (e) => {
    await save({ activePort: (e.target as HTMLSelectElement).value });
    renderMods();
    if (state.openMod) openDetail(state.openMod);
  });
  byId('search', HTMLInputElement).addEventListener('input', (e) => {
    state.search = (e.target as HTMLInputElement).value;
    renderMods();
  });
  byId('compatFilter', HTMLSelectElement).addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    state.compatFilter = COMPAT_FILTERS.find((f) => f === v) ?? 'all';
    renderMods();
  });
  byId('sort', HTMLSelectElement).addEventListener('change', (e) => {
    const v = (e.target as HTMLSelectElement).value;
    state.sort = SORT_KEYS.find((k) => k === v) ?? 'popular';
    renderMods();
  });
  byId('onlyInstalled', HTMLInputElement).addEventListener('change', (e) => {
    state.onlyInstalled = (e.target as HTMLInputElement).checked;
    renderMods();
  });
  byId('refresh', HTMLButtonElement).addEventListener('click', () => void loadCatalog(true));
  byId('czechAuto', HTMLInputElement).addEventListener('change', (e) => void save({ czechAutoUpdate: (e.target as HTMLInputElement).checked }));
  byId('drawer', HTMLDivElement).addEventListener('click', (e) => {
    if (e.target === e.currentTarget) closeDetail();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && byId('modal', HTMLDivElement).classList.contains('hidden')) closeDetail();
  });
  api.onProgress(onProgress);
  api.onAppUpdate(renderUpdate);
  api.onNotice((msg) => {
    toast(msg, 'ok');
    void loadCzech(false);
  });
}

async function init(): Promise<void> {
  const [info, settings] = await Promise.all([api.appInfo(), api.getSettings()]);
  state.version = info.version;
  state.settings = settings;
  applyStaticTexts();
  bindEvents();
  renderMods();
  await loadCatalog(false);
  state.ports = await api.ports();
  renderPortSelect();
  state.installed = await api.installed();
  renderMods();
  renderUpdate(await api.appUpdate());
  if (info.firstRun || settings.portRoots.length === 0) {
    showTab('settings');
    toast(tr('welcome'));
  }
}

void init();
