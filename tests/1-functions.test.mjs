import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTelegramStub, seed, call, db, dbAs, signUpAnonymous, signUpEmail } from './helpers.mjs';

let stub, users, dayKey;
const TEXT = '📋 <b>Synthetic</b>\nline two';
const admins = { kind: 'admins' };
const send = (who, target, text = TEXT, extra = {}) => call('telegramSend', { target, text, ...extra }, who && who.idToken);

before(async () => { stub = await startTelegramStub(); ({ users, dayKey } = await seed()); });
beforeEach(async () => { stub.reset(); await db('DELETE', 'telegramThrottle'); });
after(() => stub.close());

for (const role of ['admin', 'salesman', 'tech']) {
  test(`${role} can message admins, a user and a job's people`, async () => {
    assert.deepEqual(await send(users[role], admins), { result: { sent: 2, failed: 0 } });
    assert.deepEqual(stub.chats(), ['1001', '1002']);
    assert.ok(stub.sent.every(m => m.text === TEXT && m.parse_mode === 'HTML'));

    stub.reset();
    assert.deepEqual(await send(users[role], { kind: 'user', uid: users.salesman.uid }), { result: { sent: 1, failed: 0 } });
    assert.deepEqual(stub.sent, [{ chat_id: '2001', text: TEXT, parse_mode: 'HTML' }]);

    stub.reset();
    const { result } = await send(users[role], { kind: 'jobComment', dayKey, jobIdx: 0 });
    // Terry and Toni share chat 3001: one message, even when Terry is the author. Sam is skipped as author.
    const expected = role === 'salesman' ? ['3001'] : ['2001', '3001'];
    assert.deepEqual(stub.chats(), expected);
    assert.deepEqual(result, { sent: expected.length, failed: 0 });
    assert.ok(stub.sent.every(m => m.text === TEXT));
  });
}

test('excludeUid leaves that admin out', async () => {
  await send(users.salesman, { kind: 'admins', excludeUid: users.admin.uid });
  assert.deepEqual(stub.chats(), ['1002']);
});

test('team stored as a list, author excluded, unrelated technicians left alone', async () => {
  const path = `schedule/schedule/${dayKey}/jobs/1`;
  await db('PUT', path, { customer: 'Example Two', team: ['Terry Tech', 'Taylor Tech'], salesmanUid: users.salesman.uid });
  await send(users.tech, { kind: 'jobComment', dayKey, jobIdx: 1 });
  assert.deepEqual(stub.chats(), ['2001', '3003']);
  await db('DELETE', path);
});

test('missing job, missing user and unusable recipients send nothing', async () => {
  for (const target of [
    { kind: 'jobComment', dayKey, jobIdx: 99 },
    { kind: 'jobComment', dayKey: '1999-01-01', jobIdx: 0 },
    { kind: 'user', uid: 'nobody' },
    { kind: 'user', uid: users.adminNoChat.uid },
    { kind: 'user', uid: users.adminBadChat.uid },
    { kind: 'user', uid: users.pending.uid },
    { kind: 'user', uid: users.odd.uid },
  ]) {
    const { result } = await send(users.admin, target);
    assert.equal(result.sent, 0, JSON.stringify(target));
  }
  assert.equal(stub.requests, 0);
});

test('pending user: admins only', async () => {
  assert.deepEqual(await send(users.pending, admins), { result: { sent: 2, failed: 0 } });
  stub.reset();
  for (const target of [{ kind: 'user', uid: users.admin.uid }, { kind: 'jobComment', dayKey, jobIdx: 0 }, { kind: 'other' }]) {
    assert.deepEqual(await send(users.pending, target), { error: 'PERMISSION_DENIED' });
  }
  assert.equal(stub.requests, 0);
});

test('anonymous user is denied, even with an admin users record', async () => {
  const anon = await signUpAnonymous();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await send(anon, admins), { error: 'PERMISSION_DENIED' });
    assert.deepEqual(await call('telegramFindMyChatId', null, anon.idToken), { error: 'PERMISSION_DENIED' });
    await db('PUT', `users/${anon.uid}`, { name: 'Anon', role: 'admin' });
  }
  await db('DELETE', `users/${anon.uid}`);
  assert.equal(stub.requests, 0);
});

test('signed-out caller is denied', async () => {
  assert.deepEqual(await send(null, admins), { error: 'UNAUTHENTICATED' });
  assert.deepEqual(await call('telegramFindMyChatId'), { error: 'UNAUTHENTICATED' });
  assert.equal(stub.requests, 0);
});

test('no users record, or an unknown role, is denied', async () => {
  const stranger = await signUpEmail('stranger@example.com');
  assert.deepEqual(await send(stranger, admins), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(await call('telegramFindMyChatId', null, stranger.idToken), { error: 'PERMISSION_DENIED' });
  assert.deepEqual(await send(users.odd, admins), { error: 'PERMISSION_DENIED' });
  assert.equal(stub.requests, 0);
});

test('bad input is rejected', async () => {
  const cases = [
    [admins, TEXT, { chatId: '999' }],
    [admins, TEXT, { chat_id: 999 }],
    [{ kind: 'admins', chatId: '999' }],
    [{ kind: 'user', uid: users.admin.uid, extra: { chat_id: 999 } }],
    [{ kind: 'everyone' }], [{}], [null], ['admins'],
    [admins, ''], [admins, '   '], [admins, 42], [admins, 'x'.repeat(4097)],
    [{ kind: 'admins', excludeUid: 5 }],
    [{ kind: 'user' }], [{ kind: 'user', uid: '' }], [{ kind: 'user', uid: 'a/b' }], [{ kind: 'user', uid: 'x'.repeat(129) }],
    ...['.', '#', '$', '[', ']'].map(c => [{ kind: 'user', uid: `a${c}b` }]),
    [{ kind: 'jobComment', dayKey: 'a/b', jobIdx: 0 }], [{ kind: 'jobComment', jobIdx: 0 }],
    ...[-1, 1.5, '0', undefined].map(jobIdx => [{ kind: 'jobComment', dayKey, jobIdx }]),
  ];
  for (const [target, text, extra] of cases) {
    assert.deepEqual(await send(users.admin, target, text, extra), { error: 'INVALID_ARGUMENT' }, JSON.stringify([target, extra]));
  }
  assert.equal(stub.requests, 0);
  assert.deepEqual(await send(users.admin, admins, 'x'.repeat(4096)), { result: { sent: 2, failed: 0 } });
});

test('failures are counted', async () => {
  stub.failChats.add('1002');
  assert.deepEqual(await send(users.salesman, admins), { result: { sent: 1, failed: 1 } });
  stub.mode = 'drop';
  assert.deepEqual(await send(users.salesman, admins), { result: { sent: 0, failed: 2 } });
});

test('31st send within the window is refused, per caller', async () => {
  for (let i = 0; i < 30; i++) assert.ok((await send(users.tech, { kind: 'user', uid: users.salesman.uid })).result);
  assert.deepEqual(await send(users.tech, admins), { error: 'RESOURCE_EXHAUSTED' });
  assert.equal(stub.sent.length, 30);
  assert.ok((await send(users.admin, admins)).result);
  await db('PATCH', `telegramThrottle/${users.tech.uid}`, { windowStart: Date.now() - 11 * 60 * 1000 });
  assert.ok((await send(users.tech, admins)).result);
});

test('clients cannot read or write the send counter', async () => {
  const path = `telegramThrottle/${users.admin.uid}`;
  assert.equal((await dbAs(users.admin.idToken, 'GET', path)).status, 401);
  assert.equal((await dbAs(users.admin.idToken, 'PUT', path, { count: 0 })).status, 401);
  assert.equal((await dbAs(users.admin.idToken, 'GET', 'users')).status, 200);
});

test('telegramFindMyChatId returns only the newest recent private chat id', async () => {
  const now = Math.floor(Date.now() / 1000);
  const msg = (id, ageSeconds, type = 'private') => ({
    update_id: id, message: { date: now - ageSeconds, text: 'hello', from: { first_name: 'Synthetic' }, chat: { id, type, first_name: 'Synthetic' } },
  });
  stub.updates = [msg(7001, 60), msg(7002, 10), msg(7003, 30), msg(7004, 500), msg(-7005, 1, 'group'), { update_id: 9 }];
  for (const who of [users.pending, users.tech]) {
    assert.deepEqual(await call('telegramFindMyChatId', null, who.idToken), { result: { chatId: '7002' } });
  }
  stub.updates = [msg(7004, 500)];
  assert.deepEqual(await call('telegramFindMyChatId', null, users.tech.idToken), { result: { chatId: null } });
  stub.updates = [];
  assert.deepEqual(await call('telegramFindMyChatId', null, users.tech.idToken), { result: { chatId: null } });
  stub.mode = 'drop';
  assert.deepEqual(await call('telegramFindMyChatId', null, users.tech.idToken), { error: 'UNAVAILABLE' });
});
