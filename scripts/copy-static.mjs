// Skopíruje HTML, CSS a ikonu UI do dist/r/renderer (TypeScript ich neprenáša).
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(root, 'src', 'renderer');
const out = join(root, 'dist', 'r', 'renderer');
mkdirSync(out, { recursive: true });
for (const f of ['index.html', 'styles.css']) cpSync(join(src, f), join(out, f));
const icon = join(root, 'build', 'icon.ico');
if (existsSync(icon)) cpSync(icon, join(out, 'icon.ico'));
console.log('statické súbory -> dist/r/renderer');
