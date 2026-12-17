// Spustí program v skúšobnom režime (dočasný priečinok, falošné porty) a vypíše výsledok.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const electron = createRequire(import.meta.url)('electron');
const dir = mkdtempSync(join(tmpdir(), 'vicemods-smoke-'));
const shot = process.env.VICEMODS_SMOKE_SHOT || join(root, 'smoke-shots', 'smoke.png');
mkdirSync(dirname(shot), { recursive: true });
const exe = process.env.VICEMODS_SMOKE_EXE || electron;
const r = spawnSync(exe, exe === electron ? ['.'] : [], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, VICEMODS_SMOKE: dir, VICEMODS_SMOKE_SHOT: shot },
  timeout: 300000,
});
rmSync(dir, { recursive: true, force: true });
process.exit(r.status ?? 1);
