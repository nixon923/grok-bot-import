import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const viteBin = path.join(root, 'node_modules', 'vite', 'bin', 'vite.js');

const api = spawn(process.execPath, ['--watch', 'server/index.js'], {
  cwd: root,
  env: { ...process.env, PORT: '4317' },
  stdio: 'inherit',
});

const web = spawn(process.execPath, [viteBin, '--host', '0.0.0.0', '--port', '4318', '--strictPort'], {
  cwd: root,
  env: { ...process.env, PORT: '4318', MOAR_API_PORT: '4317' },
  stdio: 'inherit',
});

console.log('MOAR Import desk  http://127.0.0.1:4318');
console.log('API               http://127.0.0.1:4317');

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  api.kill('SIGTERM');
  web.kill('SIGTERM');
  setTimeout(() => process.exit(0), 400).unref();
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

api.on('exit', (code) => {
  if (!stopping) stop();
  if (code) process.exit(code);
});
web.on('exit', (code) => {
  if (!stopping) stop();
  if (code) process.exit(code);
});
