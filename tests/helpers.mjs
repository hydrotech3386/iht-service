import http from 'node:http';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const TOKEN_PATTERN = /\d{6,}:[A-Za-z0-9_-]{35}/;
export const PASSWORD = 'synthetic-pass-1';
const PROJECT = 'demo-service-schedule';
const NS = PROJECT; // the namespace the functions emulator gives the Admin SDK
const AUTH = 'http://127.0.0.1:9099';

// ---- Telegram stub ----
export async function startTelegramStub() {
  const stub = { sent: [], requests: 0, mode: 'ok', updates: [], failChats: new Set() };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      stub.requests++;
      if (stub.mode === 'drop') { req.socket.destroy(); return; }
      const reply = (status, json) => {
        res.writeHead(status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(json));
      };
      if (!req.url.startsWith(`/bot${process.env.TELEGRAM_BOT_TOKEN}/`)) return reply(401, { ok: false, error_code: 401 });
      if (req.url.includes('/getUpdates')) return reply(200, { ok: true, result: stub.updates });
      const message = JSON.parse(body);
      stub.sent.push(message);
      if (stub.mode === 'reject' || stub.failChats.has(String(message.chat_id))) return reply(400, { ok: false, error_code: 400 });
      reply(200, { ok: true, result: {} });
    });
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(9797, '127.0.0.1', resolve));
  stub.reset = () => Object.assign(stub, { sent: [], requests: 0, mode: 'ok', updates: [], failChats: new Set() });
  stub.chats = () => stub.sent.map(m => String(m.chat_id)).sort();
  stub.close = () => new Promise(r => { server.close(r); server.closeAllConnections(); });
  return stub;
}

// ---- Emulator access over REST ----
export async function db(method, dbPath, value) {
  const res = await fetch(`http://127.0.0.1:9000/${dbPath}.json?ns=${NS}`, {
    method, headers: { Authorization: 'Bearer owner' },
    body: value === undefined ? undefined : JSON.stringify(value),
  });
  if (!res.ok) throw new Error(`db ${method} ${dbPath}: ${res.status}`);
  return res.json();
}
// Database access as a client, so the security rules apply. No idToken = signed out.
export function dbAs(idToken, method, dbPath, value) {
  return fetch(`http://127.0.0.1:9000/${dbPath}.json?ns=${NS}${idToken ? `&auth=${idToken}` : ''}`, {
    method, body: value === undefined ? undefined : JSON.stringify(value),
  });
}
async function signUp(payload) {
  const res = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-key`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...payload, returnSecureToken: true }),
  });
  if (!res.ok) throw new Error(`signUp: ${res.status}`);
  const { localId, idToken } = await res.json();
  return { uid: localId, idToken };
}
export const signUpAnonymous = () => signUp({});
export const signUpEmail = email => signUp({ email, password: PASSWORD });

// A new ID token, once the functions have brought the account's role claim to the expected value
export async function freshToken({ email }, expectedRole) {
  let idToken;
  await waitFor(async () => {
    const res = await fetch(`${AUTH}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=demo-key`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password: PASSWORD, returnSecureToken: true }),
    });
    ({ idToken } = await res.json());
    return JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url')).role === expectedRole;
  }, `role claim ${expectedRole} for ${email}`);
  return idToken;
}

// Storage as a client, so storage.rules apply. Resolves to the HTTP status.
const BUCKET = `http://127.0.0.1:9199/v0/b/${PROJECT}.appspot.com/o`;
export async function storageAs(idToken, action, file) {
  const headers = idToken ? { Authorization: `Firebase ${idToken}` } : {};
  const object = `${BUCKET}/${encodeURIComponent(file)}`;
  const res = await {
    upload: () => fetch(`${BUCKET}?name=${encodeURIComponent(file)}`, { method: 'POST', headers: { ...headers, 'Content-Type': 'image/jpeg' }, body: 'synthetic' }),
    metadata: () => fetch(object, { headers }),
    download: () => fetch(`${object}?alt=media`, { headers }),
    delete: () => fetch(object, { method: 'DELETE', headers }),
    list: () => fetch(`${BUCKET}?prefix=${encodeURIComponent(file)}&delimiter=%2F`, { headers }),
  }[action]();
  await res.arrayBuffer();
  return res.status;
}
export async function setStorageRules(name) {
  const res = await fetch('http://127.0.0.1:9199/internal/setRules', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rules: { files: [{ name, content: await readFile(path.join(ROOT, name), 'utf8') }] } }),
  });
  if (!res.ok) throw new Error(`storage rules: ${res.status} ${await res.text()}`);
}

// Calls a callable function. Returns { result } or { error: 'STATUS' }.
export async function call(name, data, idToken) {
  const res = await fetch(`http://127.0.0.1:5001/${PROJECT}/asia-southeast1/${name}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}) },
    body: JSON.stringify({ data: data ?? null }),
  });
  const json = await res.json();
  return json.error ? { error: json.error.status } : { result: json.result };
}

export function isoToday() {
  const d = new Date();
  if (d.getDay() === 0) d.setDate(d.getDate() + 1); // the app shows Monday–Saturday
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

// The CLI loads the rules into another namespace, so the tests load them into this one
export async function setDatabaseRules(rules) {
  const res = await fetch(`http://127.0.0.1:9000/.settings/rules.json?ns=${NS}`, {
    method: 'PUT', headers: { Authorization: 'Bearer owner' }, body: rules ?? await readFile(path.join(ROOT, 'database.rules.json')),
  });
  if (!res.ok) throw new Error(`rules: ${res.status} ${await res.text()}`);
}

// Synthetic users and one job. Two technicians share a Telegram account to exercise the dedupe.
export async function seed() {
  await fetch(`${AUTH}/emulator/v1/projects/${PROJECT}/accounts`, { method: 'DELETE', headers: { Authorization: 'Bearer owner' } });
  const people = {
    admin: { name: 'Alex Admin', role: 'admin', telegramChatId: '1001' },
    admin2: { name: 'Avery Admin', role: 'admin', telegramChatId: 1002 },
    adminNoChat: { name: 'Ash Admin', role: 'admin' },
    adminBadChat: { name: 'Ari Admin', role: 'admin', telegramChatId: '@somewhere' },
    salesman: { name: 'Sam Sales', role: 'salesman', telegramChatId: '2001' },
    tech: { name: 'Terry Tech', role: 'technician', telegramChatId: '3001' },
    techShared: { name: 'Toni Tech', role: 'technician', telegramChatId: '3001' },
    techOther: { name: 'Taylor Tech', role: 'technician', telegramChatId: '3003' },
    pending: { name: 'Pat Pending', role: 'pending', telegramChatId: '4001' },
    odd: { name: 'Oli Odd', role: 'visitor', telegramChatId: '5001' },
  };
  const users = {};
  const records = {};
  for (const [key, person] of Object.entries(people)) {
    const email = `${key.toLowerCase()}@example.com`;
    users[key] = { ...(await signUpEmail(email)), email, ...person };
    records[users[key].uid] = { ...person, email, createdAt: 1 };
  }
  await setDatabaseRules();
  const dayKey = isoToday();
  await db('PUT', '', {
    users: records,
    schedule: {
      tzMigrated: true, // otherwise the app shifts the day keys once
      lastModified: Date.now() + 60000, // newer than the browser's empty local copy
      members: ['Terry Tech', 'Toni Tech', 'Taylor Tech'], // replaces the app's built-in name lists
      salesmen: ['Sam Sales'],
      schedule: {
        [dayKey]: {
          holiday: false,
          jobs: [{
            jobId: 'synthetic-job-1', customer: 'Example Customer', address: '1 Example Street', contact: '000-0000000',
            desc: 'Synthetic pump check', team: 'Terry Tech,Toni Tech', salesman: 'Sam Sales',
            salesmanUid: users.salesman.uid, status: 'pending',
          }],
        },
      },
    },
  });
  return { users, dayKey };
}

export async function waitFor(check, what, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${what}`);
}
