/**
 * Čítanie tabuľky importov z PE súborov (.dll, .asi, .exe) – zistí, ktoré knižnice mod potrebuje.
 * Bez závislostí, so strážením hraníc (poškodený alebo cudzí súbor vráti null, nikdy nespadne).
 */

interface Section {
  va: number;
  size: number;
  raw: number;
}

function u16(b: Buffer, o: number): number {
  return o >= 0 && o + 2 <= b.length ? b.readUInt16LE(o) : -1;
}

function u32(b: Buffer, o: number): number {
  return o >= 0 && o + 4 <= b.length ? b.readUInt32LE(o) : -1;
}

function cstr(b: Buffer, o: number): string {
  if (o < 0 || o >= b.length) return '';
  const end = b.indexOf(0, o);
  const stop = end < 0 ? Math.min(b.length, o + 260) : Math.min(end, o + 260);
  const s = b.toString('latin1', o, stop);
  return /^[\x20-\x7e]+$/.test(s) ? s : '';
}

/** Mená DLL, ktoré súbor importuje (bežné aj oneskorené importy), alebo null, ak to nie je platný PE súbor. */
export function peImports(b: Buffer): string[] | null {
  if (b.length < 0x40 || b.toString('latin1', 0, 2) !== 'MZ') return null;
  const pe = u32(b, 0x3c);
  if (pe < 0 || pe + 24 > b.length || b.toString('latin1', pe, pe + 4) !== 'PE\0\0') return null;
  const nsec = u16(b, pe + 6);
  const optSize = u16(b, pe + 20);
  const opt = pe + 24;
  const magic = u16(b, opt);
  if (nsec <= 0 || nsec > 96 || (magic !== 0x10b && magic !== 0x20b)) return null;
  const dirs = opt + (magic === 0x20b ? 112 : 96);
  const secs: Section[] = [];
  for (let i = 0; i < nsec; i++) {
    const s = opt + optSize + i * 40;
    const vsize = u32(b, s + 8);
    const va = u32(b, s + 12);
    const rsize = u32(b, s + 16);
    const raw = u32(b, s + 20);
    if (va < 0 || raw < 0) return null;
    secs.push({ va, size: Math.max(vsize, rsize), raw });
  }
  const off = (rva: number): number => {
    for (const s of secs) if (rva >= s.va && rva < s.va + s.size) return rva - s.va + s.raw;
    return -1;
  };
  const out: string[] = [];
  // 1 = import directory (20 B na záznam, meno na +12), 13 = delay-load (32 B, meno na +4)
  for (const [idx, step, nameAt] of [
    [1, 20, 12],
    [13, 32, 4],
  ] as const) {
    const rva = u32(b, dirs + idx * 8);
    if (rva <= 0) continue;
    let o = off(rva);
    for (let n = 0; o >= 0 && n < 512; n++, o += step) {
      const nameRva = u32(b, o + nameAt);
      if (nameRva <= 0) break;
      const name = cstr(b, off(nameRva));
      if (name && !out.some((x) => x.toLowerCase() === name.toLowerCase())) out.push(name);
    }
  }
  return out;
}
