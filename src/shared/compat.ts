import type { CatalogMod, Compat, PortFamily, PortRef } from './types';

/** Rodina portu podľa kľúča, názvu a repozitára v PortWatch (väčšina portov sú forky týchto troch). */
export function familyOf(key: string, name: string, repo: string): PortFamily {
  const s = `${key} ${name} ${repo}`.toLowerCase();
  if (s.includes('vodka')) return 'vodka';
  if (s.includes('larp')) return 'larp';
  if (s.includes('victory') || s.includes('revive')) return 'victory';
  return 'generic';
}

export interface PortLike {
  buildKey: string;
  family: PortFamily;
}

/**
 * Kompatibilita modu s portom podľa hlásení z PortWatch:
 * - verified: aspoň jedno kladné hlásenie priamo na tomto porte,
 * - failed: na tomto porte sú len záporné hlásenia,
 * - related: kladné hlásenie na porte rovnakej rodiny, alebo port/rodina je uvedená vo vydaní modu,
 * - unknown: nič z toho.
 */
export function compatOf(mod: CatalogMod, port: PortLike | null, ports: readonly PortRef[]): Compat {
  if (!port) return 'unknown';
  const key = port.buildKey.toLowerCase();
  if (key) {
    const own = mod.works.filter((w) => w.build.toLowerCase() === key);
    if (own.some((w) => w.yes > 0)) return 'verified';
    if (own.some((w) => w.n > 0)) return 'failed';
  }
  if (port.family === 'generic') {
    return key && (mod.release?.ports ?? []).some((p) => p.toLowerCase() === key) ? 'related' : 'unknown';
  }
  const famOf = (build: string): PortFamily => {
    const p = ports.find((x) => x.key === build);
    return p ? p.family : familyOf(build, '', '');
  };
  if (mod.works.some((w) => w.yes > 0 && famOf(w.build) === port.family)) return 'related';
  if ((mod.release?.ports ?? []).some((p) => p.toLowerCase() === key || famOf(p.toLowerCase()) === port.family)) return 'related';
  return 'unknown';
}

/** Porovnanie verzií typu v1.2.3 / 1.2.3-beta (kladné, keď je a novšia). */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => (v.match(/\d+/g) ?? []).slice(0, 4).map(Number);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}
