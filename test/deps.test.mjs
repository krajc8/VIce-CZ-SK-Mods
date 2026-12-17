// Testy zisťovania chýbajúcich knižníc modu (node --test test/ po npm run build:ts).
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { peImports } = require('../dist/main/pe.js');
const { analyzeDeps, disabledByAuthor } = require('../dist/main/deps.js');

/** Minimálny PE32+ súbor (DLL) s tabuľkou importov a voliteľne s oneskorenými importmi. */
function fakeDll(imports, delayed = []) {
  const b = Buffer.alloc(0x800);
  b.write('MZ', 0, 'latin1');
  b.writeUInt32LE(0x40, 0x3c);
  b.write('PE\0\0', 0x40, 'latin1');
  b.writeUInt16LE(0x8664, 0x44); // x64
  b.writeUInt16LE(1, 0x46); // 1 sekcia
  b.writeUInt16LE(0xf0, 0x54); // veľkosť optional header
  const opt = 0x58;
  b.writeUInt16LE(0x20b, opt); // PE32+
  const dirs = opt + 112;
  const sec = opt + 0xf0;
  b.write('.idata\0\0', sec, 'latin1');
  b.writeUInt32LE(0x1000, sec + 8); // VirtualSize
  b.writeUInt32LE(0x1000, sec + 12); // VirtualAddress
  b.writeUInt32LE(0x600, sec + 16); // SizeOfRawData
  b.writeUInt32LE(0x200, sec + 20); // PointerToRawData
  const rva = (raw) => raw - 0x200 + 0x1000;
  let names = 0x500;
  const putName = (n) => {
    const at = names;
    b.write(`${n}\0`, at, 'latin1');
    names += n.length + 1;
    return rva(at);
  };
  // bežné importy na 0x200, oneskorené na 0x380
  b.writeUInt32LE(rva(0x200), dirs + 8);
  imports.forEach((n, i) => b.writeUInt32LE(putName(n), 0x200 + i * 20 + 12));
  if (delayed.length > 0) {
    b.writeUInt32LE(rva(0x380), dirs + 13 * 8);
    delayed.forEach((n, i) => b.writeUInt32LE(putName(n), 0x380 + i * 32 + 4));
  }
  return b;
}

test('peImports prečíta bežné aj oneskorené importy', () => {
  const imps = peImports(fakeDll(['imgui.dll', 'KERNEL32.dll'], ['d3d12.dll']));
  assert.deepEqual(imps, ['imgui.dll', 'KERNEL32.dll', 'd3d12.dll']);
});

test('peImports odmietne súbor, ktorý nie je PE', () => {
  assert.equal(peImports(Buffer.from('ahoj, toto nie je DLL')), null);
  const broken = fakeDll(['a.dll']);
  broken.writeUInt32LE(0xfffff, 0x3c);
  assert.equal(peImports(broken), null);
});

const L = 'sk';

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'vicemods-deps-'));
  const portDir = path.join(root, 'Larp');
  for (const d of ['bin', 'mods', 'plugins']) mkdirSync(path.join(portDir, d), { recursive: true });
  const port = {
    dir: portDir,
    name: 'Larp',
    family: 'larp',
    buildKey: 'cnf',
    buildName: 'LarpCity',
    exe: path.join('bin', 'larp.exe'),
    modsDir: path.join(portDir, 'mods'),
    pluginsDir: path.join(portDir, 'plugins'),
    scriptsDir: path.join(portDir, 'scripts'),
    custom: false,
    unknown: false,
  };
  const pkg = path.join(root, 'pkg');
  mkdirSync(pkg);
  return { root, port, pkg };
}

const catalogMod = (id, extra = {}) => ({
  id,
  name: id.toUpperCase(),
  works: [],
  release: { version: '1.0', url: '', publishedAt: 0, ports: [], sha256: '' },
  requires: [],
  ...extra,
});

test('analyzeDeps: čo chýba, čo sa doinštaluje a čo je v poriadku', async () => {
  const { root, port, pkg } = setup();
  try {
    // knižnica pribalená v porte (vedľa larp.exe) a knižnica v balíku modu
    writeFileSync(path.join(port.dir, 'bin', 'portlib.dll'), 'x');
    writeFileSync(path.join(pkg, 'helper.dll'), fakeDll(['KERNEL32.dll']));
    const modDll = path.join(pkg, 'Speedo.dll');
    writeFileSync(
      modDll,
      fakeDll(['imgui.dll', 'KERNEL32.dll', 'helper.dll', 'portlib.dll', 'vise_core.dll', 'vcruntime140_1d.dll', 'zahadna.dll', 'api-ms-win-crt-heap-l1-1-0.dll']),
    );
    const libs = new Map([
      ['imgui.dll', { source: 'host', mods: [], note: 'dodáva port' }],
      ['vise_core.dll', { source: 'mod', mods: ['vise'], note: '' }],
      ['kerosene.asi', { source: 'mod', mods: ['kerosene', 'ez-kerosene'], note: '' }],
    ]);
    const mod = catalogMod('speedo', { requires: ['kerosene|ez-kerosene'] });
    const ctx = {
      port,
      lang: L,
      mods: [mod, catalogMod('vise'), catalogMod('kerosene')],
      ports: [],
      libs,
      installed: [],
      selfId: 'speedo',
    };
    const issues = await analyzeDeps([modDll, path.join(pkg, 'helper.dll')], [port.modsDir], mod, ctx);
    const by = new Map(issues.map((i) => [i.name, i]));

    assert.equal(by.get('imgui.dll')?.state, 'missing');
    assert.equal(by.get('imgui.dll')?.source, 'host');
    assert.equal(by.get('imgui.dll')?.note, 'dodáva port');
    assert.deepEqual(by.get('imgui.dll')?.neededBy, ['Speedo.dll']);
    assert.equal(by.get('vise_core.dll')?.state, 'auto');
    assert.equal(by.get('vise_core.dll')?.modId, 'vise');
    // ladiaca knižnica: na PC s Visual Studiom je vo Windows, inak chýba a nedá sa doinštalovať
    const dbgInWindows = existsSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'vcruntime140_1d.dll'));
    assert.equal(by.get('vcruntime140_1d.dll')?.state, dbgInWindows ? undefined : 'missing');
    assert.equal(by.get('zahadna.dll')?.source, 'unknown');
    // potrebný mod podľa pravidiel
    assert.equal(by.get('KEROSENE')?.state, 'auto');
    assert.equal(by.get('KEROSENE')?.modId, 'kerosene');
    // v poriadku: systémové, pribalené v module, v porte, API sety
    for (const ok of ['kernel32.dll', 'helper.dll', 'portlib.dll', 'api-ms-win-crt-heap-l1-1-0.dll']) assert.equal(by.has(ok), false, ok);

    // potrebný mod už v porte je (jeho súbor kerosene.asi v mods) → nič sa nežiada
    writeFileSync(path.join(port.modsDir, 'Kerosene.asi'), 'x');
    const again = await analyzeDeps([modDll], [port.modsDir], mod, ctx);
    assert.equal(
      again.some((i) => i.name === 'KEROSENE'),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('analyzeDeps: VC++ runtime sa doinštaluje, ak nie je vo Windows', async () => {
  const { root, port, pkg } = setup();
  try {
    const dll = path.join(pkg, 'm.dll');
    writeFileSync(dll, fakeDll(['mfc140u.dll']));
    const issues = await analyzeDeps([dll], [port.modsDir], null, {
      port,
      lang: L,
      mods: [],
      ports: [],
      libs: new Map(),
      installed: [],
      selfId: 'm',
    });
    const sys = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'mfc140u.dll');
    if (existsSync(sys)) assert.equal(issues.length, 0);
    else assert.equal(issues[0]?.source, 'vcredist');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('disabledByAuthor rozpozná mod.toml s enabled = false', async () => {
  const { root, pkg } = setup();
  try {
    const toml = path.join(pkg, 'mod.toml');
    writeFileSync(toml, 'id = "x"\nentry = "x.dll"\nenabled = false\n');
    assert.equal(await disabledByAuthor([toml]), true);
    writeFileSync(toml, 'id = "x"\nenabled = true\n');
    assert.equal(await disabledByAuthor([toml]), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
