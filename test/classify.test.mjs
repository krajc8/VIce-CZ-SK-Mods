// Testy rozhodovania, kam patria súbory modu (node --test test/ po npm run build:ts).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { classify, pickAsset, rootTarget, targetBase, usefulFiles } = require('../dist/main/classify.js');
const { compatOf, familyOf, compareVersions } = require('../dist/shared/compat.js');

const port = (family, dir = 'C:\\Ports\\vodka', exe = 'vodka.exe') => ({
  dir,
  name: path.basename(dir),
  family,
  buildKey: family === 'vodka' ? 'vodka' : family === 'larp' ? 'cnf' : '',
  buildName: '',
  exe: path.join(dir, exe),
  modsDir: path.join(dir, 'mods'),
  pluginsDir: path.join(dir, 'plugins'),
  scriptsDir: path.join(dir, 'scripts'),
  custom: false,
  unknown: false,
});

test('DLL mod ide do mods, README sa preskočí', () => {
  const c = classify(['VicePatch.dll', 'README.md', 'LICENSE'], 'Put it in the `mods` folder', null, port('vodka'));
  assert.equal(c.kind, 'mods');
  assert.deepEqual(c.files, ['VicePatch.dll']);
});

test('ASI s ViceHook ide do mods, nie do plugins', () => {
  const c = classify(['EZKerosene.asi', 'ViceHook.dll'], "Extract it into Vodka's `mods` folder", null, port('vodka'));
  assert.equal(c.kind, 'mods');
});

test('VISE plugin ide do plugins podľa návodu', () => {
  const c = classify(['vault-open.asi', 'vault-open.ini'], "Copy them into VISE's `plugins` folder.", null, port('vodka'));
  assert.equal(c.kind, 'plugins');
});

test('balík s priečinkom mods sa zlúči s koreňom portu', () => {
  const c = classify(['mods/Riptide.asi', 'mods/Riptide/data.json', 'README.txt'], '', null, port('vodka'));
  assert.equal(c.kind, 'root');
  assert.deepEqual(c.files, ['mods/Riptide.asi', 'mods/Riptide/data.json']);
});

test('z balíka s mods/ a priečinkom pre vývojárov sa skopíruje len mods/', () => {
  const c = classify(['mods/ViceLiving.asi', 'mods/ViceLiving/a.txt', 'phone-apps/install.py', 'LICENSE-Kerosene', 'README.md'], '', null, port('vodka'));
  assert.equal(c.kind, 'root');
  assert.deepEqual(c.files, ['mods/ViceLiving.asi', 'mods/ViceLiving/a.txt']);
});

test('proxy DLL ide vedľa .exe portu (LarpCity má exe v bin)', () => {
  const p = port('larp', 'C:\\Ports\\Larp', 'bin\\larp.exe');
  const c = classify(['dxgi.dll', 'menyoo.toml'], '', null, p);
  assert.equal(c.kind, 'root');
  assert.equal(c.subdir, 'bin');
  assert.equal(targetBase(c.kind, p, c.subdir), path.join('C:\\Ports\\Larp', 'bin'));
});

test('balík s .exe je samostatný program', () => {
  const c = classify(['Launcher.exe', 'lib/x.dll'], '', null, port('vodka'));
  assert.equal(c.kind, 'tool');
});

test('pravidlo z repozitára má prednosť', () => {
  const c = classify(['Install.cmd', 'data/a.bin'], '', 'manual', port('vodka'));
  assert.equal(c.kind, 'manual');
});

test('nič použiteľné = ručná inštalácia', () => {
  assert.equal(classify(['README.md', '__MACOSX/x'], '', null, port('vodka')).kind, 'manual');
  assert.deepEqual(usefulFiles(['a.dll', '__MACOSX/a.dll', 'Thumbs.db']), ['a.dll']);
});

test('výber súboru z vydania podľa portu, zdrojáky sa ignorujú', () => {
  const assets = [{ name: 'Source code.zip' }, { name: 'Riptide-LarpCity.zip' }, { name: 'Riptide-VODKA.zip' }, { name: 'Riptide.pdb' }];
  assert.equal(pickAsset(assets, '', port('vodka'))?.name, 'Riptide-VODKA.zip');
  assert.equal(pickAsset(assets, '', port('larp', 'C:\\L', 'bin\\larp.exe'))?.name, 'Riptide-LarpCity.zip');
  assert.equal(pickAsset(assets, 'larpcity', port('vodka'))?.name, 'Riptide-LarpCity.zip');
  assert.equal(pickAsset([{ name: 'app.AppImage' }], '', null), null);
  assert.equal(pickAsset([{ name: 'CharacterCreator.zip' }, { name: 'ViceLiving.zip' }], '', port('vodka'), 'Vice Living')?.name, 'ViceLiving.zip');
});

test('rodina portu a kompatibilita', () => {
  assert.equal(familyOf('vodka-rdna', 'vodka-rdna', 'VGLALALA/vodka-rdna'), 'vodka');
  assert.equal(familyOf('cnf', 'LarpCity', 'larpcity/larp'), 'larp');
  assert.equal(familyOf('victoryx', 'ReVive', 'VictoryX-dev/Revive'), 'victory');
  const ports = [{ key: 'vodka-rdna', name: 'vodka-rdna', repo: '', family: 'vodka', status: 'testing' }];
  const mod = { works: [{ build: 'vodka-rdna', name: 'vodka-rdna', yes: 1, n: 1 }], release: { ports: [] } };
  assert.equal(compatOf(mod, { buildKey: 'vodka-rdna', family: 'vodka' }, ports), 'verified');
  assert.equal(compatOf(mod, { buildKey: 'vodka', family: 'vodka' }, ports), 'related');
  assert.equal(compatOf(mod, { buildKey: 'cnf', family: 'larp' }, ports), 'unknown');
  const bad = { works: [{ build: 'cnf', name: 'LarpCity', yes: 0, n: 2 }], release: null };
  assert.equal(compatOf(bad, { buildKey: 'cnf', family: 'larp' }, ports), 'failed');
  const half = { works: [{ build: 'cnf', name: 'LarpCity', yes: 1, n: 2 }], release: null };
  assert.equal(compatOf(half, { buildKey: 'cnf', family: 'larp' }, ports), 'mixed');
  assert.equal(compatOf(half, { buildKey: 'larp-x', family: 'larp' }, ports), 'unknown');
  const most = { works: [{ build: 'cnf', name: 'LarpCity', yes: 27, n: 28 }], release: null };
  assert.equal(compatOf(most, { buildKey: 'cnf', family: 'larp' }, ports), 'verified');
  assert.ok(compareVersions('v1.10.0', 'v1.9.9') > 0);
  assert.equal(compareVersions('1.0', 'v1.0.0'), 0);
});

test('rootTarget: mods/plugins/scripts z balíka idú tam, kde ich port hľadá', () => {
  const dir = 'C:\Ports\Larp';
  const larp = { ...port('larp', dir, 'bin\larp.exe'), pluginsDir: path.join(dir, 'bin', 'plugins'), scriptsDir: path.join(dir, 'bin', 'scripts') };
  assert.equal(rootTarget('plugins/x.asi', larp), path.join(dir, 'bin', 'plugins', 'x.asi'));
  assert.equal(rootTarget('scripts/a/b.luau', larp), path.join(dir, 'bin', 'scripts', 'a', 'b.luau'));
  assert.equal(rootTarget('mods/M.asi', larp), path.join(dir, 'mods', 'M.asi'));
  assert.equal(rootTarget('xinput1_4.dll', larp), path.join(dir, 'xinput1_4.dll'));
  assert.equal(rootTarget('plugins', larp), path.join(dir, 'plugins'));
});
