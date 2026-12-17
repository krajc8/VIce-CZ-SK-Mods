import type { CatalogMod, Compat, PortFamily, PortRef } from './types';

/** Rodina portu podľa kľúča, názvu a repozitára v PortWatch (väčšina portov sú forky týchto troch). */
export function familyOf(key: string, name: string, repo: string): PortFamily {
  const s = `${key} ${name} ${repo}`.toLowerCase();
  if (s.includes('vodka')) return 'vodka';
  if (s.includes('larp')) return 'larp';
  if (s.includes('victory') || s.includes('revive')) return 'victory';
  return 'generic';
}

/** Hlásenia sa berú ako „funguje“, keď je kladných aspoň 3/4 (napr. 27 z 28 áno, 1 z 2 nie). */
export function mostlyWorks(yes: number, n: number): boolean {
  return n > 0 && yes * 4 >= n * 3;
}

export interface PortLike {
  buildKey: string;
  family: PortFamily;
}

/**
 * Kompatibilita modu s portom podľa hlásení z PortWatch:
 * - verified: na tomto porte hlási „funguje“ aspoň 3/4 ľudí,
 * - mixed: na tomto porte sú kladné aj záporné hlásenia (menej ako 3/4 kladných),
 * - failed: na tomto porte sú len záporné hlásenia,
 * - related: prevažne kladné hlásenia na porte rovnakej rodiny, alebo port/rodina je uvedená vo vydaní modu,
 * - unknown: nič z toho.
 */
export function compatOf(mod: CatalogMod, port: PortLike | null, ports: readonly PortRef[]): Compat {
  if (!port) return 'unknown';
  const key = port.buildKey.toLowerCase();
  if (key) {
    const own = mod.works.filter((w) => w.build.toLowerCase() === key);
    const yes = own.reduce((a, w) => a + w.yes, 0);
    const n = own.reduce((a, w) => a + Math.max(w.n, w.yes), 0);
    if (n > 0) {
      if (mostlyWorks(yes, n)) return 'verified';
      return yes > 0 ? 'mixed' : 'failed';
    }
  }
  if (port.family === 'generic') {
    return key && (mod.release?.ports ?? []).some((p) => p.toLowerCase() === key) ? 'related' : 'unknown';
  }
  const famOf = (build: string): PortFamily => {
    const p = ports.find((x) => x.key === build);
    return p ? p.family : familyOf(build, '', '');
  };
  if (mod.works.some((w) => mostlyWorks(w.yes, Math.max(w.n, w.yes)) && famOf(w.build) === port.family)) return 'related';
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
