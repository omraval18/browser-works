// Run all tests. Uses xvfb-run for a headed browser when there is no display.
import { spawnSync, execSync } from 'node:child_process';

const args = ['vitest', 'run', ...process.argv.slice(2)];
let cmd = 'npx';
let full = args;
const hasXvfb = (() => { try { execSync('command -v xvfb-run', { stdio: 'ignore' }); return true; } catch { return false; } })();
if (!process.env.DISPLAY && hasXvfb && process.env.BW_HEADLESS !== '1') {
  cmd = 'xvfb-run';
  full = ['-a', '--server-args=-screen 0 1280x800x24', 'npx', ...args];
} else if (!process.env.DISPLAY) {
  console.log('No display and no xvfb-run: tests run headless.');
}
const r = spawnSync(cmd, full, { stdio: 'inherit' });
process.exit(r.status ?? 1);
