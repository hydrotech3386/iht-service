// Runs last: checks the served files and everything the emulators have logged so far.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { ROOT, TOKEN_PATTERN } from './helpers.mjs';

// assert.ok with a fixed message, so a failure never prints the matching text
const tracked = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf8' })
  .split('\n').filter(f => /\.(html|m?js|json|css|md)$/.test(f) && existsSync(path.join(ROOT, f)));

test('no bot token in any repo file', () => {
  assert.ok(tracked.includes('index.html') && tracked.includes('xmas-theme.js'));
  for (const f of tracked) assert.ok(!TOKEN_PATTERN.test(readFileSync(path.join(ROOT, f), 'utf8')), `token-like string in ${f}`);
});

test('no api.telegram.org in client files', () => {
  for (const f of tracked.filter(f => !/^(functions|tests)\//.test(f))) {
    assert.ok(!readFileSync(path.join(ROOT, f), 'utf8').includes('api.telegram.org'), `Telegram URL in ${f}`);
  }
});

test('no token or Telegram URL in the function logs', () => {
  const log = readFileSync(process.env.EMULATOR_LOG, 'utf8');
  assert.ok(log.includes('telegramSend admins:'), 'function output was not captured');
  assert.ok(log.includes('Telegram send failed:'), 'the failure path was not captured');
  assert.ok(!log.includes(process.env.TELEGRAM_BOT_TOKEN), 'token in logs');
  assert.ok(!TOKEN_PATTERN.test(log), 'token-like string in logs');
  assert.ok(!/\/bot[^\s/]*\/(sendMessage|getUpdates)/.test(log), 'Telegram URL in logs');
});
