// storage.rules and the role claims they rely on.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { seed, db, call, storageAs, setStorageRules, freshToken, signUpAnonymous, signUpEmail } from './helpers.mjs';

const FILES = ['job-photos/2030-01-02_0/1.jpg', 'request-photos/req1/1.jpg', 'request-files/req1/1_a.pdf', 'job-files/2030-01-02_0/1_a.pdf', 'videos/2030-01-02/0/1.mp4'];
const BACKUP = 'db-backups/backup-synthetic.json.gz';
const STAFF = { admin: 'admin', salesman: 'salesman', tech: 'technician' };
let users;
before(async () => { ({ users } = await seed()); await setStorageRules('storage.rules'); });
after(() => setStorageRules('storage.rules'));

const expect = async (status, token, action, file) => assert.equal(await storageAs(token, action, file), status, `${action} ${file}`);

test('approved roles can upload, open and delete in every app folder', async () => {
  for (const [key, role] of Object.entries(STAFF)) {
    const token = await freshToken(users[key], role);
    for (const file of FILES) {
      for (const action of ['upload', 'metadata', 'download']) await expect(200, token, action, file);
      await expect(204, token, 'delete', file);
    }
    for (const action of ['upload', 'metadata', 'download', 'delete']) await expect(403, token, action, BACKUP);
    await expect(403, token, 'upload', 'elsewhere/1.jpg');
    // Listing is only used by the admin's photo recovery
    await expect(role === 'admin' ? 200 : 403, token, 'list', 'job-photos/');
    await expect(role === 'admin' ? 200 : 403, token, 'list', 'job-photos/2030-01-02_0/');
    await expect(403, token, 'list', 'db-backups/');
    await expect(403, token, 'list', '');
  }
});

test('everyone else is refused everything', async () => {
  const admin = await freshToken(users.admin, 'admin');
  for (const file of FILES) await expect(200, admin, 'upload', file);
  const others = {
    pending: await freshToken(users.pending, undefined),
    'unknown role': await freshToken(users.odd, undefined),
    'no record': (await signUpEmail('nobody@example.com')).idToken,
    anonymous: (await signUpAnonymous()).idToken,
    'signed out': null,
  };
  for (const [who, token] of Object.entries(others)) {
    for (const file of [...FILES, BACKUP]) {
      for (const action of ['upload', 'metadata', 'download', 'delete']) {
        assert.equal(await storageAs(token, action, file), 403, `${who}: ${action} ${file}`);
      }
    }
    for (const folder of ['', 'job-photos/', 'db-backups/']) assert.equal(await storageAs(token, 'list', folder), 403, `${who}: list ${folder}`);
  }
  for (const file of FILES) await expect(204, admin, 'delete', file);
});

test('the role claim follows approval, role change and removal', async () => {
  const role = `users/${users.pending.uid}/role`;
  await db('PUT', role, 'technician');
  await expect(200, await freshToken(users.pending, 'technician'), 'upload', FILES[0]);
  await db('PUT', role, 'admin');
  await freshToken(users.pending, 'admin');
  await db('PUT', role, 'pending');
  await expect(403, await freshToken(users.pending, undefined), 'metadata', FILES[0]);
  await db('PUT', role, 'salesman');
  await freshToken(users.pending, 'salesman');
  await db('DELETE', `users/${users.pending.uid}`);
  await expect(403, await freshToken(users.pending, undefined), 'metadata', FILES[0]);
  await db('PUT', `users/${users.pending.uid}`, { name: 'Pat Pending', email: users.pending.email, role: 'pending', createdAt: 1 });
});

test('syncMyRole reports the stored role and gives nothing to others', async () => {
  assert.deepEqual(await call('syncMyRole', { role: 'admin' }, users.tech.idToken), { result: { role: 'technician' } });
  assert.deepEqual(await call('syncMyRole', { role: 'admin' }, users.pending.idToken), { result: { role: null } });
  assert.deepEqual(await call('syncMyRole', null, (await signUpEmail('nobody2@example.com')).idToken), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(await call('syncMyRole', null, (await signUpAnonymous()).idToken), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(await call('syncMyRole'), { error: 'UNAUTHENTICATED' });
});

test('storage.interim.rules: works without claims, closes backups and anonymous access', async () => {
  await setStorageRules('storage.interim.rules');
  const staff = users.tech.idToken; // issued before any claim was set
  for (const file of FILES) {
    for (const action of ['upload', 'metadata', 'download']) await expect(200, staff, action, file);
    await expect(204, staff, 'delete', file);
  }
  await expect(200, staff, 'list', 'job-photos/');
  await expect(200, staff, 'list', 'job-photos/2030-01-02_0/');
  for (const token of [staff, (await signUpAnonymous()).idToken, null]) {
    for (const action of ['upload', 'metadata', 'download', 'delete']) await expect(403, token, action, BACKUP);
    await expect(403, token, 'list', 'db-backups/');
    if (token !== staff) await expect(403, token, 'upload', FILES[0]);
  }
});
