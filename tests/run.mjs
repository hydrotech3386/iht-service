// Runs the suite inside the Auth, Database, Functions and Storage emulators (demo project, Telegram stubbed).
import { spawn } from 'node:child_process';
import { createWriteStream, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = mkdtempSync(path.join(tmpdir(), 'iht-service-tests-'));
const logFile = path.join(tmp, 'emulators.log');
const log = createWriteStream(logFile, { flags: 'a' });

const child = spawn(process.env.FIREBASE_BIN || 'firebase', [
  'emulators:exec', '--project', 'demo-service-schedule', '--only', 'auth,database,functions,storage',
  'node --test --test-concurrency=1 --test-reporter=spec "tests/*.test.mjs"',
], {
  cwd: root,
  env: {
    ...process.env,
    // Made-up token with the real shape, assembled here so no token-like string sits in the repo
    TELEGRAM_BOT_TOKEN: ['1234567890', 'FAKE'.padEnd(35, 'x')].join(':'),
    TELEGRAM_API_BASE: 'http://127.0.0.1:9797',
    EMULATOR_LOG: logFile,
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
for (const stream of [child.stdout, child.stderr]) {
  stream.on('data', chunk => { process.stdout.write(chunk); log.write(chunk); });
}
child.on('error', e => { console.error('Could not start the Firebase CLI:', e.message); process.exitCode = 1; });
child.on('close', code => {
  log.end(() => rmSync(tmp, { recursive: true, force: true }));
  process.exitCode = code ?? 1;
});
