// Drives the real page in headless Chrome against the emulators.
// Set SCREENSHOT_DIR to also save screenshots.
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { readFile, writeFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { ROOT, PASSWORD, startTelegramStub, seed, db, setDatabaseRules, waitFor } from './helpers.mjs';

const SHOTS = process.env.SCREENSHOT_DIR;
const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1280, height: 800 };
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.png': 'image/png' };
let stub, users, dayKey, server, base, browser, context, page, calls, telegramRequests, dialogs;

before(async () => {
  stub = await startTelegramStub();
  server = http.createServer(async (req, res) => {
    const name = path.basename(new URL(req.url, 'http://x').pathname) || 'index.html';
    try {
      const body = await readFile(path.join(ROOT, name));
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(name)] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome', headless: true });
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
  await stub?.close();
});
beforeEach(async () => { stub.reset(); ({ users, dayKey } = await seed()); });

async function open(query = '?emulator=1&xmas=0', viewport = PHONE) {
  await context?.close();
  context = await browser.newContext({ viewport });
  context.setDefaultTimeout(8000);
  calls = []; telegramRequests = []; dialogs = [];
  // Nothing may leave the machine except the SDK/library CDNs
  await context.route(url => url.hostname !== '127.0.0.1', route => {
    const { hostname } = new URL(route.request().url());
    if (hostname.endsWith('telegram.org')) telegramRequests.push(hostname);
    return ['www.gstatic.com', 'cdnjs.cloudflare.com'].includes(hostname) ? route.continue() : route.abort();
  });
  page = await context.newPage();
  page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
  page.on('request', r => {
    if (r.method() === 'POST' && /\/telegram\w+$/.test(r.url())) calls.push({ name: r.url().split('/').pop(), data: r.postDataJSON().data });
  });
  await page.goto(base + query);
}
async function signIn(who) {
  await page.waitForSelector('#loginCard', { state: 'visible' });
  await page.fill('#loginEmail', who.email);
  await page.fill('#loginPass', PASSWORD);
  await page.evaluate(() => loginUser());
}
async function login(who, viewport) {
  await open(undefined, viewport);
  await signIn(who);
  await page.waitForFunction(() => currentUser && currentRole !== 'view-only' && !document.getElementById('authOverlay').classList.contains('open'));
  await page.waitForFunction(day => getDayData(day).jobs.length > 0, dayKey);
}
async function register(name, email) {
  await open();
  await fillRegistration(name, email);
}
async function fillRegistration(name, email) {
  await page.waitForSelector('#authOverlay.open'); // the auth listener shows the login card first
  await page.evaluate(() => showRegister());
  await page.fill('#regName', name);
  await page.fill('#regEmail', email);
  await page.fill('#regPass', PASSWORD);
  await page.fill('#regPassConfirm', PASSWORD);
  await page.evaluate(() => registerUser());
}
async function newRequest(customer) {
  await page.click('.btn-request');
  await page.fill('#srCustomer', customer);
  await page.fill('#srAddress', '2 Example Street');
  await page.fill('#srDesc', 'Synthetic request');
  await page.click('#svcReqBg .btn-confirm');
}
const toastShown = () => page.locator('#tgToast.show').isVisible();
const shot = async name => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: path.join(SHOTS, name) }); } };

test('new request calls telegramSend and saves', async () => {
  for (const [viewport, suffix] of [[PHONE, ''], [DESKTOP, '-desktop']]) {
    stub.reset();
    await login(users.salesman, viewport);
    await newRequest('Example Pumps');
    await waitFor(() => stub.sent.length === 2, 'both admin messages');
    assert.deepEqual(stub.chats(), ['1001', '1002']);
    assert.equal(stub.sent[0].text, '📋 <b>New Service Request</b>\n👤 <b>Example Pumps</b>\n📍 2 Example Street\n📝 Synthetic request\n🙋 By: Sam Sales');
    assert.deepEqual(calls.map(c => [c.name, c.data.target]), [['telegramSend', { kind: 'admins' }]]);
    await page.waitForTimeout(500);
    assert.equal(await toastShown(), false);
    if (SHOTS) {
      await page.evaluate(() => openRequestsPanel());
      await page.waitForFunction(() => /Example Pumps/.test(document.getElementById('requestsBg').textContent));
      await shot(`tg-send-ok${suffix}.png`);
      await writeFile(path.join(SHOTS, 'tg-send-ok-stub.json'), JSON.stringify(stub.sent, null, 2));
    }
    assert.deepEqual(telegramRequests, []);
  }
  assert.equal(Object.keys(await db('GET', 'requests')).length, 2);
});

test('failed send shows a passing toast and still saves', async () => {
  for (const [viewport, suffix] of [[PHONE, ''], [DESKTOP, '-desktop']]) {
    await login(users.salesman, viewport);
    stub.mode = 'reject';
    dialogs = [];
    await newRequest('Example Valves');
    await page.waitForSelector('#tgToast.show');
    assert.match(await page.textContent('#tgToast'), /Telegram notification not sent/);
    await shot(`tg-send-failed${suffix}.png`);
    assert.ok(!dialogs.some(d => /telegram/i.test(d)));
    await page.waitForSelector('#tgToast.show', { state: 'detached', timeout: 8000 });
    stub.reset();
  }
  assert.equal(Object.keys(await db('GET', 'requests')).length, 2);
});

test('job comment calls telegramSend once, keeps in-app notifications', async () => {
  await login(users.admin);
  await page.evaluate(day => openComments(day, 0), dayKey);
  await page.fill('#commentInput', 'Synthetic comment');
  await page.click('.comment-send');
  await waitFor(() => stub.sent.length === 2, 'comment messages');
  assert.deepEqual(stub.chats(), ['2001', '3001']);
  assert.equal(stub.sent[0].text, `💬 <b>New Comment on Your Job</b>\n👤 <b>Example Customer</b>\n📍 1 Example Street\n📅 ${dayKey}\n✍️ Alex Admin: Synthetic comment`);
  assert.deepEqual(calls.map(c => c.data.target), [{ kind: 'jobComment', dayKey, jobIdx: 0 }]);
  await waitFor(async () => Object.keys(await db('GET', 'notifications') || {}).length === 3, 'in-app notifications');
  assert.deepEqual(Object.keys(await db('GET', 'notifications')).sort(), [users.salesman.uid, users.tech.uid, users.techShared.uid].sort());
  assert.equal((await db('GET', `schedule/schedule/${dayKey}/jobs/0/comments`))[0].text, 'Synthetic comment');
  assert.deepEqual(telegramRequests, []);
});

test('date change request, cancellation notice and IB comment reach the right people', async () => {
  await login(users.salesman);
  await page.evaluate(day => { openJobChangeRequest(day, 0); document.getElementById('jobChangeDate').value = '2030-01-02'; submitJobChangeRequest(); }, dayKey);
  await waitFor(() => stub.sent.length === 2, 'date change messages');
  assert.deepEqual(stub.chats(), ['1001', '1002']);
  assert.match(stub.sent[0].text, /Date Change Request/);

  await login(users.admin);
  stub.reset();
  await page.evaluate(day => {
    const job = getDayData(day).jobs[0];
    notifySalesmanJobChange(job, day, 0, 'cancelled', '❌ <b>Job Cancelled</b>', 'Job cancelled');
  }, dayKey);
  await waitFor(() => stub.sent.length === 1, 'cancel message');
  assert.deepEqual(stub.sent[0], { chat_id: '2001', text: '❌ <b>Job Cancelled</b>\n✍️ By: Alex Admin', parse_mode: 'HTML' });

  stub.reset();
  await page.evaluate(day => { openIBComment(day, 0, 'Example Customer', ''); document.getElementById('ibCommentText').value = 'Synthetic IB'; submitIBComment(); }, dayKey);
  await waitFor(() => stub.sent.length === 1, 'IB message');
  assert.deepEqual(stub.chats(), ['2001']);
  assert.deepEqual(telegramRequests, []);
});

test('registration by a new (pending) user tells the admins', async () => {
  await register('Nico New', 'nico@example.com');
  await waitFor(() => stub.sent.length === 2, 'registration messages');
  assert.deepEqual(stub.chats(), ['1001', '1002']);
  assert.equal(Object.values(await db('GET', 'users')).find(u => u.email === 'nico@example.com').role, 'pending');
  assert.match(stub.sent[0].text, /New User Registration.*Nico New.*nico@example\.com/s);
});

test('Find My Chat ID: found, none, connection failed', async () => {
  const found = [{ update_id: 1, message: { date: Math.floor(Date.now() / 1000), chat: { id: 700000001, type: 'private' } } }];
  for (const [viewport, suffix] of [[DESKTOP, '-desktop'], [PHONE, '']]) {
    await login(users.salesman, viewport);
    stub.updates = found;
    await page.click('.btn-tg');
    await page.click('#tgFindBtn');
    await page.waitForFunction(() => /Found your Chat ID: 700000001/.test(document.getElementById('tgFindMsg').textContent));
    assert.equal(await page.inputValue('#tgChatIdInput'), '700000001');
    await shot(`tg-settings${suffix}.png`);
  }
  stub.updates = [];
  await page.click('#tgFindBtn');
  await page.waitForFunction(() => /No recent message found/.test(document.getElementById('tgFindMsg').textContent));
  stub.mode = 'drop';
  await page.click('#tgFindBtn');
  await page.waitForFunction(() => /Connection failed/.test(document.getElementById('tgFindMsg').textContent));
  assert.deepEqual(telegramRequests, []);
});

test('?view shows only the login screen and does not sign in', async () => {
  for (const [viewport, suffix] of [[PHONE, ''], [DESKTOP, '-desktop']]) {
    await open('?view&emulator=1&xmas=0', viewport);
    const signUps = [];
    page.on('request', r => { if (r.url().includes('accounts:signUp')) signUps.push(r.url()); });
    await page.reload(); // so the listener sees the whole page load
    await page.waitForSelector('#authOverlay.open');
    await page.waitForTimeout(500);
    assert.ok(await page.locator('#loginCard').isVisible());
    assert.equal(await page.evaluate(() => firebase.auth().currentUser), null);
    assert.deepEqual(signUps, []);
    assert.doesNotMatch(await page.evaluate(() => document.body.textContent), /VIEW ONLY/);
    await shot(`login-no-view-only${suffix}.png`);
  }
});

test('a leftover anonymous session is signed out and its cached schedule dropped', async () => {
  await open();
  await page.waitForSelector('#authOverlay.open');
  await page.evaluate(async () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ schedule: {}, tzMigrated: true }));
    await firebase.auth().signInAnonymously();
  });
  await page.waitForFunction(() => firebase.auth().currentUser === null);
  assert.equal(await page.evaluate(() => localStorage.getItem(STORAGE_KEY)), null);
  assert.ok(await page.locator('#loginCard').isVisible());
});

const pendingShown = () => page.locator('#pendingCard').isVisible();
// Nothing from the schedule in the page, in memory or in the browser's storage
async function assertNoAppData() {
  const found = await page.evaluate(() => ({
    html: document.body.innerText + document.body.textContent.replace(/<script[^]*/, ''),
    days: Object.values(state.schedule).filter(d => (d.jobs || []).length).length,
    stored: JSON.stringify(localStorage),
    listeners: [fbReqRef, maxusRef, notifRef, maintRef].filter(Boolean).length,
  }));
  for (const text of ['Example Customer', '1 Example Street', 'Terry Tech', 'Sam Sales']) {
    assert.ok(!found.html.includes(text), `${text} is in the page`);
    assert.ok(!found.stored.includes(text), `${text} is in localStorage`);
  }
  assert.deepEqual([found.days, found.listeners], [0, 0]);
}
// Every database path the page asks for, from the SDK's websocket
function watchReads() {
  const paths = [];
  page.on('websocket', ws => ws.on('framesent', f => {
    for (const m of String(f.payload).matchAll(/"a":"[qg]","b":\{"p":"([^"]*)"/g)) paths.push(m[1]);
  }));
  return paths;
}

test('registration makes a pending record without reading other data, even as the first user', async () => {
  await db('DELETE', 'users');
  await open();
  const reads = watchReads();
  await page.reload();
  await fillRegistration('Fran First', 'fran@example.com');
  await page.waitForSelector('#pendingCard', { state: 'visible' });
  const [[uid, record]] = Object.entries(await db('GET', 'users'));
  assert.deepEqual([record.name, record.email, record.role], ['Fran First', 'fran@example.com', 'pending']);
  assert.match(await page.textContent('#pendingMsg'), /Fran First.*waiting for admin approval/);
  await page.waitForTimeout(500);
  assert.deepEqual([...new Set(reads)], [`/users/${uid}`]);
  await assertNoAppData();
});

test('failed registration shows an error and can be retried', async () => {
  await setDatabaseRules('{"rules":{".read":false,".write":false}}');
  await register('Nico New', 'nico@example.com');
  await page.waitForFunction(() => /could not be saved/.test(document.getElementById('regError').textContent));
  await page.waitForFunction(() => firebase.auth().currentUser === null);
  await page.waitForTimeout(300);
  assert.ok(await page.locator('#registerCard').isVisible());
  assert.equal(stub.requests, 0);
  await setDatabaseRules();
  await page.evaluate(() => registerUser());
  await page.waitForSelector('#pendingCard', { state: 'visible' });
  assert.equal(await page.textContent('#regError'), '');
});

test('pending user: only the pending card, cached schedule removed, then approved live', async () => {
  for (const [viewport, suffix] of [[DESKTOP, '-desktop'], [PHONE, '']]) {
    await login(users.salesman, viewport); // leaves a cached schedule in this browser
    assert.ok(await page.evaluate(() => localStorage.getItem(STORAGE_KEY)));
    await page.evaluate(() => logoutUser());
    await page.waitForFunction(() => !currentUser);
    const reads = watchReads();
    await signIn(users.pending);
    await page.waitForSelector('#pendingCard', { state: 'visible' });
    await assertNoAppData();
    await shot(`pending-screen${suffix}.png`);
    await page.reload();
    await page.waitForSelector('#pendingCard', { state: 'visible' });
    await assertNoAppData();
    assert.deepEqual([...new Set(reads)], [`/users/${users.pending.uid}`]);
  }
  await db('PUT', `users/${users.pending.uid}/role`, 'technician');
  await page.waitForFunction(() => currentRole === 'technician' && !document.getElementById('authOverlay').classList.contains('open'));
  await page.waitForFunction(day => getDayData(day).jobs.length === 1, dayKey);

  // ...and back out again
  await db('PUT', `users/${users.pending.uid}/role`, 'pending');
  await page.waitForSelector('#pendingCard', { state: 'visible' });
  await assertNoAppData();
  await page.click('#pendingCard button');
  await page.waitForSelector('#loginCard', { state: 'visible' });
});

test('signed-in user without a record sees only the pending card', async () => {
  await db('DELETE', `users/${users.techOther.uid}`);
  await open();
  await signIn(users.techOther);
  await page.waitForSelector('#pendingCard', { state: 'visible' });
  assert.match(await page.textContent('#pendingMsg'), /waiting for admin approval/);
  await assertNoAppData();
});

test('admin sees the waiting user, technician sees the schedule', async () => {
  await db('DELETE', `users/${users.odd.uid}`);
  for (const [viewport, suffix] of [[DESKTOP, '-desktop'], [PHONE, '']]) {
    await login(users.admin, viewport);
    await page.evaluate(() => openManageUsers());
    const row = page.locator('.user-row', { hasText: users.pending.email });
    await row.waitFor();
    assert.equal(await row.locator('.user-row-role').inputValue(), 'pending');
    await shot(`pending-admin-view${suffix}.png`);
    await login(users.tech, viewport);
    assert.equal(await pendingShown(), false);
    assert.ok(await page.getByText('Example Customer').first().isVisible());
    await shot(`pending-technician-view${suffix}.png`);
  }
});

test('photo upload, download link and delete work through the page for each role', async () => {
  for (const [who, role] of [[users.admin, 'admin'], [users.salesman, 'salesman'], [users.tech, 'technician']]) {
    await login(who);
    // The page refreshes its token by itself until the claim is there
    await waitFor(() => page.evaluate(async r => (await firebase.auth().currentUser.getIdTokenResult()).claims.role === r, role), 'role claim in the page');
    const url = await page.evaluate(async r => {
      const ref = fbStorage.ref(`job-photos/2030-01-02_0/${r}.jpg`);
      await ref.put(new Blob(['synthetic'], { type: 'image/jpeg' }));
      return ref.getDownloadURL();
    }, role);
    // The link carries its own token: it opens with no sign-in at all, whatever the rules say
    assert.match(url, /[?&]token=/);
    assert.equal((await fetch(url)).status, 200);
    assert.equal((await fetch(url.replace(/&token=[^&]*/, ''))).status, 403);
    if (role === 'admin') {
      const listed = await page.evaluate(async () => (await fbStorage.ref('job-photos').listAll()).prefixes.map(p => p.name));
      assert.deepEqual(listed, ['2030-01-02_0']);
    }
    await page.evaluate(r => fbStorage.ref(`job-photos/2030-01-02_0/${r}.jpg`).delete(), role);
    assert.notEqual((await fetch(url)).status, 200);
  }
});

test('Manage Users: approve, set schedule name, delete', async () => {
  await db('DELETE', `users/${users.odd.uid}`);
  const row = who => page.locator('.user-row', { hasText: who.email });
  const record = who => db('GET', `users/${who.uid}`);
  for (const [viewport, suffix] of [[DESKTOP, '-desktop'], [PHONE, '']]) {
    await login(users.admin, viewport);
    await page.evaluate(() => openManageUsers());
    await row(users.pending).waitFor();
    await shot(`admin-role-edit${suffix}.png`);
  }
  await row(users.pending).locator('.user-row-role').selectOption('salesman');
  await waitFor(async () => (await record(users.pending)).role === 'salesman', 'approved role');
  await row(users.pending).locator('.sched-name-sel').selectOption('Sam Sales');
  await waitFor(async () => (await record(users.pending)).scheduleName === 'Sam Sales', 'schedule name');
  await row(users.techOther).locator('button').click();
  await waitFor(async () => await record(users.techOther) === null, 'deleted user');

  // An admin lowering their own role, with a schedule name to clear
  await db('PATCH', `users/${users.admin.uid}`, { scheduleName: 'Alex' });
  await row(users.admin).locator('.user-row-role').selectOption('technician');
  await waitFor(async () => (await record(users.admin)).role === 'technician', 'own role');
  assert.equal((await record(users.admin)).scheduleName, undefined);
  assert.ok(!dialogs.some(d => /failed/i.test(d)), dialogs.join());
});

test('staff can edit their own name and save a Telegram chat ID', async () => {
  await login(users.tech);
  await page.click('#userName');
  await page.keyboard.press('Control+A');
  await page.keyboard.type('Terry Renamed');
  await page.keyboard.press('Enter');
  await page.click('.btn-tg');
  await page.waitForSelector('#tgSettingsBg.open');
  await page.fill('#tgChatIdInput', '700000009');
  await page.click('#tgSettingsBg .btn-confirm');
  await page.waitForFunction(() => /Connected/.test(document.getElementById('tgSaveMsg').textContent));
  await waitFor(async () => (await db('GET', `users/${users.tech.uid}/name`)) === 'Terry Renamed', 'new name');
  assert.equal(await db('GET', `users/${users.tech.uid}/telegramChatId`), '700000009');
  assert.deepEqual(dialogs, []);
});

test('the emulators are used only on localhost with ?emulator=1', async () => {
  const project = () => page.evaluate(() => firebase.app().options.projectId);
  await open('?xmas=0');
  assert.equal(await project(), 'service-schedule-2c481');
  assert.equal(await page.evaluate(() => USE_EMULATOR), false);

  // Same page on another hostname, served from disk by the interceptor
  await context.route('https://app.example.com/**', async route => route.fulfill({
    contentType: 'text/html; charset=utf-8', body: await readFile(path.join(ROOT, 'index.html'), 'utf8'),
  }));
  await page.goto('https://app.example.com/?emulator=1');
  assert.equal(await page.evaluate(() => USE_EMULATOR), false);
  assert.equal(await project(), 'service-schedule-2c481');
});
