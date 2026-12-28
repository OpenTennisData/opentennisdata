// Refreshes the copies in plugin/ (skills, license, icon) from their originals, and with
// --zip <file> packs the ChatGPT upload. The Claude directory reads the plugin/ folder itself.
// The directories accept no symbolic links, so plugin/ holds copies; a test keeps them equal.
import { execFileSync } from 'node:child_process';
import { cpSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const plugin = resolve(root, 'plugin');
rmSync(resolve(plugin, 'skills'), { recursive: true, force: true });
cpSync(resolve(root, 'skills'), resolve(plugin, 'skills'), { recursive: true, filter: f => !f.endsWith('.DS_Store') });
cpSync(resolve(root, 'LICENSE'), resolve(plugin, 'LICENSE'));
cpSync(resolve(root, 'site/icon.png'), resolve(plugin, 'assets/icon.png'));

const at = process.argv.indexOf('--zip');
if (at > 0) {
  const file = resolve(process.argv[at + 1] ?? 'opentennisdata-plugin.zip');
  rmSync(file, { force: true });
  execFileSync('zip', ['-q', '-r', '-X', file, 'plugin.json', 'mcp.json', 'skills', 'assets', 'LICENSE', 'README.md'], { cwd: plugin });
  console.log(file);
}
