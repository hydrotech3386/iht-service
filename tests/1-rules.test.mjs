// database.rules.json, exercised as real clients.
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { seed, db, dbAs, signUpAnonymous, signUpEmail } from './helpers.mjs';

let users, dayKey;
beforeEach(async () => { ({ users, dayKey } = await seed()); });

const allowed = async (who, method, path, value) =>
  assert.equal((await dbAs(who?.idToken, method, path, value)).status, 200, `${method} ${path} should be allowed`);
const denied = async (who, method, path, value) =>
  assert.equal((await dbAs(who?.idToken, method, path, value)).status, 401, `${method} ${path} should be denied`);
const own = who => `users/${who.uid}`;
const newRecord = (role, extra) => ({ name: 'Nico New', email: 'nico@example.com', role, createdAt: 1, ...extra });

for (const [label, signIn] of [['anonymous', signUpAnonymous], ['signed-out', async () => null]]) {
  test(`${label}: every path is closed`, async () => {
    const who = await signIn();
    const uid = who?.uid ?? 'nobody';
    for (const path of ['schedule', `schedule/schedule/${dayKey}`, 'users', `users/${uid}`, 'requests', `notifications/${uid}`,
      'maxus', 'maintenanceContracts', `telegramThrottle/${uid}`, 'invoices', 'invoiceUsers', '']) await denied(who, 'GET', path);
    for (const path of ['schedule/x', 'requests/x', `notifications/${uid}/x`, `notifications/${users.admin.uid}/x`,
      'maxus/x', 'maintenanceContracts/x', `telegramThrottle/${uid}`, 'invoices/x', 'invoiceUsers/x']) await denied(who, 'PUT', path, { a: 1 });
    await denied(who, 'PUT', `users/${uid}`, newRecord('pending'));
    await denied(who, 'DELETE', own(users.tech));
    // Not even the first-user bootstrap
    await db('DELETE', 'users');
    await denied(who, 'PUT', `users/${uid}`, newRecord('admin'));
  });
}

test('staff keep their access to the app paths', async () => {
  for (const who of [users.admin, users.salesman, users.tech]) {
    for (const path of ['schedule', 'users', 'requests', 'maxus', 'maintenanceContracts', `notifications/${who.uid}`]) await allowed(who, 'GET', path);
    await allowed(who, 'PUT', `schedule/schedule/${dayKey}/holidayLabel`, 'x');
    for (const path of ['requests/x', 'maxus/x', 'maintenanceContracts/x', `notifications/${users.admin2.uid}/x`]) {
      await allowed(who, 'PUT', path, { a: 1 });
      await allowed(who, 'DELETE', path);
    }
    await denied(who, 'GET', `notifications/${users.admin2.uid}`);
    await denied(who, 'GET', 'invoices');
    await denied(who, 'PUT', 'invoiceUsers/x', { a: 1 });
    await denied(who, 'PUT', 'users', {});
  }
});

test('pending user can read their own record', async () => {
  await allowed(users.pending, 'GET', own(users.pending));
});

test('nobody but an admin can change a role', async () => {
  for (const who of [users.pending, users.salesman, users.tech]) {
    for (const role of ['admin', 'salesman', 'technician', 'pending', 'other', null].filter(r => r !== who.role)) {
      await denied(who, 'PUT', `${own(who)}/role`, role);
      await denied(who, 'PATCH', own(who), { name: 'Sneaky', role });
    }
    await denied(who, 'PUT', own(who), newRecord('admin'));
    await denied(who, 'PATCH', 'users', { [`${who.uid}/role`]: 'admin' });
    await denied(who, 'PUT', `${own(users.techOther)}/role`, 'admin');
    await denied(who, 'PUT', `${own(users.techOther)}/name`, 'Sneaky');
    assert.equal(await db('GET', `${own(who)}/role`), who.role);
  }
});

test('self-delete and recreate is denied', async () => {
  for (const who of [users.pending, users.salesman]) {
    await denied(who, 'DELETE', own(who));
    await denied(who, 'PUT', own(who), null);
    assert.equal(await db('GET', `${own(who)}/role`), who.role);
    // Removed by an admin: may only come back as pending
    await db('DELETE', own(who));
    for (const role of ['admin', 'salesman', 'technician']) await denied(who, 'PUT', own(who), newRecord(role));
    await denied(who, 'PUT', `${own(who)}/role`, 'admin');
    await denied(who, 'PUT', `${own(who)}/name`, 'Ghost');
    await allowed(who, 'PUT', own(who), newRecord('pending'));
  }
});

test('own scheduleName is admin-only', async () => {
  await denied(users.tech, 'PUT', `${own(users.tech)}/scheduleName`, 'Toni Tech');
  await db('PUT', `${own(users.tech)}/scheduleName`, 'Terry Tech');
  await denied(users.tech, 'PUT', `${own(users.tech)}/scheduleName`, 'Toni Tech');
  await denied(users.tech, 'DELETE', `${own(users.tech)}/scheduleName`);
  await allowed(users.tech, 'PUT', `${own(users.tech)}/name`, 'Terry Renamed');
});

test('registration: pending only while other users exist', async () => {
  const nico = await signUpEmail('nico@example.com');
  for (const role of ['admin', 'salesman', 'technician', 'other', null]) await denied(nico, 'PUT', own(nico), newRecord(role));
  await denied(nico, 'PUT', own(nico), newRecord('pending', { scheduleName: 'Sam Sales' }));
  await denied(nico, 'PUT', own(nico), newRecord('pending', { name: { a: 1 } }));
  await denied(nico, 'PUT', own(nico), newRecord('pending', { email: 5 }));
  await denied(nico, 'PUT', 'users/someone-else', newRecord('pending'));
  await allowed(nico, 'PUT', own(nico), newRecord('pending'));
  await denied(nico, 'PUT', own(nico), newRecord('admin'));
});

test('registration: the first user may be admin, the second may not', async () => {
  await db('DELETE', 'users');
  const first = await signUpEmail('first@example.com');
  const second = await signUpEmail('second@example.com');
  await denied(first, 'PUT', own(first), newRecord('salesman'));
  await denied(first, 'PUT', own(second), newRecord('admin'));
  await allowed(first, 'PUT', own(first), newRecord('admin'));
  await denied(second, 'PUT', own(second), newRecord('admin'));
});

test('self name and Telegram chat ID edits work', async () => {
  for (const who of [users.pending, users.salesman, users.tech, users.admin]) {
    await allowed(who, 'PUT', `${own(who)}/name`, 'New Name');
    await allowed(who, 'PATCH', own(who), { telegramChatId: '700000001' });
    const record = await db('GET', own(who));
    assert.deepEqual([record.name, record.telegramChatId, record.role], ['New Name', '700000001', who.role]);
  }
});

test('admin manages roles, schedule names and records', async () => {
  const { admin, pending, tech } = users;
  for (const role of ['technician', 'salesman', 'admin', 'pending']) await allowed(admin, 'PUT', `${own(pending)}/role`, role);
  for (const role of ['other', 'Admin', 'admin ', '', 5, true, { a: 1 }]) await denied(admin, 'PUT', `${own(pending)}/role`, role);
  assert.equal(await db('GET', `${own(pending)}/role`), 'pending');
  await allowed(admin, 'PUT', `${own(tech)}/scheduleName`, 'Terry Tech');
  await allowed(admin, 'DELETE', `${own(tech)}/scheduleName`);
  await allowed(admin, 'DELETE', own(tech));
  await allowed(admin, 'PUT', 'users/created-by-admin', newRecord('technician'));
  await allowed(admin, 'PUT', `${own(admin)}/role`, 'salesman');
  await denied(admin, 'PUT', `${own(admin)}/role`, 'admin');
});
