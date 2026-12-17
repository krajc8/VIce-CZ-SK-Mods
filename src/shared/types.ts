/** Typy zdieľané hlavným procesom, preloadom a UI. */

export type Lang = 'sk' | 'cs';

/** Rodina portu – určuje, kam idú mody a či funguje čeština. */
export type PortFamily = 'vodka' | 'larp' | 'victory' | 'generic';

/** Ako sa mod inštaluje. */
export type InstallKind =
  | 'mods' // súbory do priečinka mods portu
  | 'plugins' // ASI/VISE moduly do priečinka plugins
  | 'scripts' // do priečinka scripts portu
  | 'root' // balík má vlastné priečinky (mods/, plugins/…) – zlúči sa s koreňom portu
  | 'tool' // samostatný program (launcher, trainer) – rozbalí sa do vlastného priečinka
  | 'script' // oficiálny inštalátor modu (len podľa rules.json) – spustí sa bez otázok
  | 'manual'; // automaticky sa nedá – stiahne sa a ukáže návod

export interface ActionResult {
  ok: boolean;
  message: string;
}

export interface PortOverride {
  buildKey: string;
  family: PortFamily;
  modsDir: string;
}

export interface Settings {
  lang: Lang;
  gameDir: string;
  /** Priečinky, v ktorých sa hľadajú porty (priečinok portu alebo priečinok s viacerými portami). */
  portRoots: string[];
  /** Priečinok aktívneho portu. */
  activePort: string;
  /** Ručné nastavenie portov, ktoré program nerozpoznal (kľúč = priečinok portu malými písmenami). */
  portOverrides: Record<string, PortOverride>;
  czechAutoUpdate: boolean;
  /** Priečinok pre samostatné programy (launchery, trainery). Prázdne = predvolený. */
  toolsDir: string;
}

export interface PortInfo {
  dir: string;
  name: string;
  family: PortFamily;
  /** Kľúč portu v PortWatch ('' = nerozpoznaný). */
  buildKey: string;
  buildName: string;
  exe: string;
  modsDir: string;
  pluginsDir: string;
  scriptsDir: string;
  /** Nastavené ručne používateľom. */
  custom: boolean;
  /** Program port nerozpoznal a nemá ani ručné nastavenie. */
  unknown: boolean;
}

/** Port z katalógu PortWatch. */
export interface PortRef {
  key: string;
  name: string;
  repo: string;
  family: PortFamily;
  status: string;
}

export interface WorkReport {
  build: string;
  name: string;
  yes: number;
  n: number;
}

export interface ModRelease {
  version: string;
  url: string;
  publishedAt: number;
  ports: string[];
  sha256: string;
}

export type Compat = 'verified' | 'mixed' | 'related' | 'failed' | 'unknown';

export interface CatalogMod {
  id: string;
  name: string;
  repo: string;
  repoUrl: string;
  forge: string;
  category: string;
  /** Vedľajšie kategórie modu. */
  also: string[];
  summary: string;
  body: string;
  /** Text je preložený do jazyka rozhrania. */
  translated: boolean;
  /** Preklad je len strojový (Google), nie cez AI s kontrolou. */
  machineTranslated: boolean;
  iconUrl: string;
  bannerUrl: string;
  gallery: string[];
  likes: number;
  licence: string;
  devs: string[];
  verified: boolean;
  works: WorkReport[];
  release: ModRelease | null;
  updatedAt: number;
  /** Kedy bol mod pridaný do PortWatch (ms). */
  listedAt: number;
  /** Pravidlo inštalácie z repozitára (null = automatické rozpoznanie). */
  rule: InstallRule | null;
  /** Mody, ktoré tento mod potrebuje (z rules.json); „a|b“ = stačí jeden z nich. */
  requires: string[];
}

export interface InstallRule {
  kind: InstallKind;
  /** Regex názvu súboru vo vydaní, ktorý sa má stiahnuť. */
  asset: string;
  /** Podpriečinok v cieľovom priečinku. */
  subdir: string;
  note: string;
  /** Pri kind = 'script': oficiálny inštalátor modu a jeho argumenty ({port} = priečinok portu). */
  script: string[];
  /** Pri kind = 'script': príkaz na odinštalovanie (ten istý inštalátor s inými argumentmi). */
  uninstall: string[];
  /** Návratové kódy inštalátora, ktoré znamenajú úspech (predvolene 0). */
  okExit: number[];
}

export interface Catalog {
  updated: string;
  mods: CatalogMod[];
  ports: PortRef[];
  categories: string[];
  translationsUpdated: string;
  error: string;
}

/** Odkiaľ sa chýbajúca knižnica dá získať. */
export type DepSource =
  | 'vcredist' // Microsoft Visual C++ Redistributable – program ho stiahne a nainštaluje
  | 'mod' // dodáva ju iný mod (VISE, Kerosene…) – program ho nainštaluje do toho istého portu
  | 'host' // musí ju dodať samotný port (napr. imgui.dll pre ModSDK) – doinštalovať sa nedá
  | 'unknown'; // neznáma knižnica

/** Chýbajúca knižnica alebo potrebný mod. */
export interface DepIssue {
  /** Meno knižnice (imgui.dll) alebo potrebného modu. */
  name: string;
  /** Súbory modu, ktoré ju potrebujú. */
  neededBy: string[];
  /** auto = program ju doinštaluje sám; missing = automaticky sa nedá. */
  state: 'auto' | 'missing';
  source: DepSource;
  /** Pri source = 'mod': mod, ktorý sa doinštaluje. */
  modId: string;
  modName: string;
  note: string;
}

export interface PlanEntry {
  /** Relatívna cesta v balíku. */
  from: string;
  /** Absolútna cieľová cesta. */
  to: string;
  /** Cieľ už existuje a nepatrí tomuto modu (zálohuje sa). */
  overwrite: boolean;
}

export interface InstallPlan {
  planId: string;
  modId: string;
  modName: string;
  version: string;
  assetName: string;
  kind: InstallKind;
  targetDir: string;
  entries: PlanEntry[];
  warnings: string[];
  /** Pri 'manual' – priečinok so stiahnutými súbormi. */
  downloadDir: string;
  checksum: 'verified' | 'none';
  /** Pri kind = 'script': príkaz, ktorý sa spustí (na zobrazenie). */
  script: string;
  /** Chýbajúce knižnice a mody, ktoré mod potrebuje. */
  deps: DepIssue[];
  /** Úloha pre priebeh sťahovania počas inštalácie (knižnice, potrebné mody). */
  taskId: string;
}

export interface InstalledFile {
  path: string;
  sha256: string;
  backup: string;
}

export interface InstalledMod {
  id: string;
  name: string;
  version: string;
  kind: InstallKind;
  port: string;
  installedAt: string;
  files: InstalledFile[];
  toolDir: string;
  /** Pri kind = 'script': príkaz na odinštalovanie (relatívne k toolDir) a kódy úspechu. */
  uninstallCmd: string[];
  uninstallOk: number[];
}

export type CzechState = 'none' | 'current' | 'outdated' | 'disabled' | 'foreign' | 'unsupported';

export interface CzechInfo {
  available: boolean;
  version: string;
  date: string;
  totalTexts: number;
  fixedTexts: number;
  checkedKeys: number;
  error: string;
}

export interface PortCzech {
  port: string;
  state: CzechState;
}

export interface Progress {
  taskId: string;
  message: string;
  received: number;
  total: number;
}

export type UpdatePhase = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'unpublished' | 'error';

export interface AppUpdate {
  phase: UpdatePhase;
  current: string;
  latest: string;
  notes: string;
  url: string;
  percent: number;
  message: string;
  /** Dátum zverejnenia novej verzie (ISO) alebo ''. */
  published: string;
  /** Čas poslednej kontroly (ms od epochy), 0 = ešte nekontrolované. */
  checkedAt: number;
  /** Vydanie má inštalačku (inak sa dá len otvoriť stránka vydania). */
  hasInstaller: boolean;
}

export interface AppInfo {
  version: string;
  repo: string;
  dataDir: string;
  firstRun: boolean;
}

export interface ModsApi {
  appInfo(): Promise<AppInfo>;
  getSettings(): Promise<Settings>;
  saveSettings(s: Settings): Promise<Settings>;
  pickFolder(title: string, current: string): Promise<string | null>;
  ports(): Promise<PortInfo[]>;
  catalog(force: boolean): Promise<Catalog>;
  installed(): Promise<InstalledMod[]>;
  planInstall(modId: string, taskId: string): Promise<InstallPlan | ActionResult>;
  applyPlan(planId: string): Promise<ActionResult>;
  cancelPlan(planId: string): Promise<void>;
  uninstall(modId: string, port: string): Promise<ActionResult>;
  /** Chýbajúce knižnice nainštalovaného modu v danom porte. */
  checkDeps(modId: string, port: string): Promise<DepIssue[]>;
  /** Doinštaluje knižnice a mody, ktoré nainštalovanému modu chýbajú. */
  fixDeps(modId: string, port: string, taskId: string): Promise<ActionResult>;
  czechInfo(force: boolean): Promise<CzechInfo>;
  czechStates(): Promise<PortCzech[]>;
  installCzech(port: string, taskId: string): Promise<ActionResult>;
  disableCzech(port: string): Promise<ActionResult>;
  appUpdate(): Promise<AppUpdate>;
  checkAppUpdate(): Promise<AppUpdate>;
  installAppUpdate(): Promise<ActionResult>;
  onAppUpdate(cb: (u: AppUpdate) => void): () => void;
  onProgress(cb: (p: Progress) => void): () => void;
  onNotice(cb: (msg: string) => void): () => void;
  openFolder(dir: string): Promise<void>;
  openUrl(url: string): Promise<void>;
  runTool(modId: string): Promise<ActionResult>;
}
