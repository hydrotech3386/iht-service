const { onSchedule } = require('firebase-functions/v2/scheduler');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { onValueWritten } = require('firebase-functions/v2/database');
const { initializeApp } = require('firebase-admin/app');
const { getAuth } = require('firebase-admin/auth');
const { getDatabase } = require('firebase-admin/database');
const { getStorage } = require('firebase-admin/storage');
const { promisify } = require('util');
const zlib = require('zlib');

const gzip = promisify(zlib.gzip);

const IN_EMULATOR = process.env.FUNCTIONS_EMULATOR === 'true';

// In the emulator use the emulator's own (demo project) config, never the live database.
if (IN_EMULATOR) {
  initializeApp();
} else {
  initializeApp({
    databaseURL: 'https://service-schedule-2c481-default-rtdb.asia-southeast1.firebasedatabase.app',
    storageBucket: 'service-schedule-2c481.firebasestorage.app',
  });
}

const BACKUP_PREFIX = 'db-backups/';
const RETENTION_DAYS = 60;

exports.scheduledBackup = onSchedule(
  {
    schedule: '0 2 * * *',        // 2:00 AM every night
    timeZone: 'Asia/Kuala_Lumpur',
    memory: '512MiB',
    timeoutSeconds: 300,
    region: 'asia-southeast1',    // Singapore — closest to Malaysia
  },
  async () => {
    const now = new Date();
    const tag = now.toISOString().slice(0, 19).replace(/:/g, '-');
    const fileName = `${BACKUP_PREFIX}backup-${tag}.json.gz`;

    // 1. Read entire Realtime Database
    const snap = await getDatabase().ref('/').once('value');
    const data = snap.val();

    if (!data) {
      console.log('Database is empty — skipping backup');
      return;
    }

    // 2. gzip-compress and upload to Cloud Storage
    const compressed = await gzip(Buffer.from(JSON.stringify(data), 'utf8'));
    const bucket = getStorage().bucket();

    await bucket.file(fileName).save(compressed, {
      metadata: {
        contentType: 'application/json',
        contentEncoding: 'gzip',
        metadata: { backupDate: now.toISOString() },
      },
    });

    const sizeKB = (compressed.length / 1024).toFixed(1);
    console.log(`Backup saved: gs://${bucket.name}/${fileName} (${sizeKB} KB)`);

    // 3. Delete backups older than 60 days
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * 24 * 60 * 60 * 1000);
    const [files] = await bucket.getFiles({ prefix: BACKUP_PREFIX });
    const expired = files.filter(f => new Date(f.metadata.timeCreated) < cutoff);

    if (expired.length > 0) {
      await Promise.all(expired.map(f => f.delete()));
      console.log(`Purged ${expired.length} backup(s) older than ${RETENTION_DAYS} days`);
    }
  }
);

// ---------------------------------------------------------------------------
// Maintenance contract reminders
// Runs every morning. For each active contract whose next service is due within
// REMIND_DAYS_BEFORE days (and has no next visit scheduled yet), Telegram every
// admin and drop an in-app Inbox notification. Overdue contracts are nudged again
// weekly until a visit is scheduled.
// ---------------------------------------------------------------------------
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN;   // @IHTServiceBot — set in functions/.env (not committed)
const REMIND_DAYS_BEFORE = 14;
const OVERDUE_NUDGE_DAYS = 7;

function todayISO_MY() {
  // YYYY-MM-DD in Malaysia time regardless of the function's runtime TZ
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}
function daysBetween(fromIso, toIso) {
  return Math.round((Date.parse(toIso + 'T00:00:00Z') - Date.parse(fromIso + 'T00:00:00Z')) / 86400000);
}
function fmtISO(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
// Tests point this at a local stub; the override is ignored outside the emulator.
const TG_API_BASE = (IN_EMULATOR && process.env.TELEGRAM_API_BASE) || 'https://api.telegram.org';

// Telegram URLs contain the bot token, so error text must be cleaned before logging.
function safeError(e) {
  let msg = String((e && e.message) || e);
  if (TG_TOKEN) msg = msg.split(TG_TOKEN).join('[token]');
  return msg.replace(/https?:\/\/\S+/g, '[url]').replace(/\d{6,}:[A-Za-z0-9_-]{30,}/g, '[token]');
}
// Resolves to Telegram's JSON reply; throws on network error or a non-JSON reply.
async function telegramApi(method, options) {
  const res = await fetch(`${TG_API_BASE}/bot${TG_TOKEN}/${method}`, {
    ...options,
    signal: AbortSignal.timeout(15000),
  });
  return res.json();
}
// Resolves to true only when Telegram accepted the message. Never throws.
async function sendTelegram(chatId, text) {
  if (!TG_TOKEN) { console.warn('TELEGRAM_BOT_TOKEN not set — skipping Telegram'); return false; }
  try {
    const reply = await telegramApi('sendMessage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML' }),
    });
    if (reply && reply.ok === true) return true;
    console.warn('Telegram rejected a message, error code', Number(reply && reply.error_code) || 'unknown');
  } catch (e) {
    console.warn('Telegram send failed:', safeError(e));
  }
  return false;
}

exports.maintenanceReminder = onSchedule(
  {
    schedule: '0 8 * * *',        // 8:00 AM every morning
    timeZone: 'Asia/Kuala_Lumpur',
    memory: '256MiB',
    timeoutSeconds: 120,
    region: 'asia-southeast1',
  },
  async () => {
    const db = getDatabase();
    const [contractsSnap, usersSnap] = await Promise.all([
      db.ref('maintenanceContracts').once('value'),
      db.ref('users').once('value'),
    ]);
    const contracts = contractsSnap.val() || {};
    const users = usersSnap.val() || {};
    const admins = Object.entries(users).filter(([, u]) => u && u.role === 'admin');
    if (!admins.length) { console.log('No admins — nothing to notify'); return; }

    const today = todayISO_MY();
    const now = Date.now();
    let sent = 0;

    for (const [id, c] of Object.entries(contracts)) {
      if (!c || c.active === false || !c.nextDue || c.nextJobDay) continue;
      const days = daysBetween(today, c.nextDue);
      if (days > REMIND_DAYS_BEFORE) continue;

      const isOverdue = days < 0;
      const firstReminderPending = c.reminderSentFor !== c.nextDue;
      const nudgeDue = isOverdue && (!c.overdueNudgedAt || now - c.overdueNudgedAt >= OVERDUE_NUDGE_DAYS * 86400000);
      if (!firstReminderPending && !nudgeDue) continue;

      const when = isOverdue
        ? `⚠️ <b>OVERDUE by ${-days} day${days === -1 ? '' : 's'}</b>`
        : days === 0 ? '📅 <b>Due today</b>' : `📅 Due in <b>${days} day${days === 1 ? '' : 's'}</b>`;
      const text =
        `🔧 <b>Maintenance Due</b>\n` +
        `👤 <b>${c.customer || 'Customer'}</b>` +
        (c.address ? `\n📍 ${c.address}` : '') +
        (c.contact ? `\n📞 ${c.contact}` : '') +
        (c.salesman ? `\n🧑‍💼 ${c.salesman}` : '') +
        `\n🔁 Every ${c.intervalMonths} months · Last service ${c.lastServiceDate ? fmtISO(c.lastServiceDate) : '—'}` +
        `\n${when} — ${fmtISO(c.nextDue)}` +
        `\n\nOpen the app → 🔧 Maintenance → Schedule visit.`;

      const notif = {
        type: 'maintenance', contractId: id,
        customer: c.customer || 'Maintenance',
        fromName: 'Maintenance Reminder',
        preview: (isOverdue ? 'OVERDUE — ' : 'Due ') + fmtISO(c.nextDue) + ' (every ' + c.intervalMonths + ' months)',
        ts: now, read: false,
      };
      const key = 'mt_' + id + '_' + now;
      const chatIds = new Set();
      const writes = [];
      for (const [uid, u] of admins) {
        writes.push(db.ref(`notifications/${uid}/${key}`).set(notif));
        if (u.telegramChatId && !chatIds.has(u.telegramChatId)) {
          chatIds.add(u.telegramChatId);
          writes.push(sendTelegram(u.telegramChatId, text));
        }
      }
      const mark = { reminderSentFor: c.nextDue };
      if (isOverdue) mark.overdueNudgedAt = now;
      writes.push(db.ref(`maintenanceContracts/${id}`).update(mark));
      await Promise.all(writes);
      sent++;
      console.log(`Reminder sent: ${c.customer} due ${c.nextDue} (${days}d) → ${admins.length} admin(s), ${chatIds.size} Telegram`);
    }
    console.log(`Maintenance check done — ${sent} reminder(s) sent`);
  }
);

// ---------------------------------------------------------------------------
// Telegram callables for the web app
// The browser never sees the bot token or picks a chat ID: it names a target and
// the server works out the recipients from users/<uid>/telegramChatId.
// ---------------------------------------------------------------------------
const STAFF_ROLES = ['admin', 'salesman', 'technician'];
const TG_MAX_TEXT = 4096;                       // Telegram's own limit
const TG_THROTTLE_MAX = 30;                     // sends per caller...
const TG_THROTTLE_WINDOW_MS = 10 * 60 * 1000;   // ...per 10 minutes
const TG_FIND_WINDOW_SECONDS = 120;
const CALLABLE_OPTIONS = { region: 'asia-southeast1', memory: '256MiB', timeoutSeconds: 60 };

const invalid = msg => new HttpsError('invalid-argument', msg);
const denied = () => new HttpsError('permission-denied', 'Not allowed.');

// Safe to use as a single Realtime Database path segment
function isKey(v, maxLength) {
  return typeof v === 'string' && v.length > 0 && v.length <= maxLength && !/[\/.#$\[\]\x00-\x1f\x7f]/.test(v);
}
function isChatId(v) {
  return typeof v === 'number' ? Number.isSafeInteger(v) && v !== 0 : typeof v === 'string' && /^-?\d{1,20}$/.test(v);
}
function containsChatId(v) {
  if (!v || typeof v !== 'object') return false;
  return Object.entries(v).some(([k, child]) => /^chat_?id$/i.test(k) || containsChatId(child));
}
// Same rules as toTeamArr() in index.html
function toTeamArr(team) {
  if (!team) return [];
  if (Array.isArray(team)) return team;
  if (typeof team === 'string') return team.split(',').map(s => s.trim()).filter(Boolean);
  return Object.values(team);
}

// Signed in, not anonymous, and has a users/<uid> record. Returns { uid, role }.
async function requireAppUser(request) {
  if (!request.auth) throw new HttpsError('unauthenticated', 'Sign in first.');
  const { uid, token } = request.auth;
  if (token.firebase && token.firebase.sign_in_provider === 'anonymous') throw denied();
  const user = (await getDatabase().ref(`users/${uid}`).once('value')).val();
  if (!user || typeof user !== 'object') throw denied();
  return { uid, role: user.role };
}

function validateSend(data) {
  if (!data || typeof data !== 'object') throw invalid('Missing input.');
  if (containsChatId(data)) throw invalid('Chat IDs are not accepted.');
  const { target, text } = data;
  if (typeof text !== 'string' || !text.trim()) throw invalid('text is required.');
  if (text.length > TG_MAX_TEXT) throw invalid(`text is longer than ${TG_MAX_TEXT} characters.`);
  if (!target || typeof target !== 'object') throw invalid('target is required.');
  if (target.kind === 'admins') {
    if (target.excludeUid != null && !isKey(target.excludeUid, 128)) throw invalid('Bad excludeUid.');
  } else if (target.kind === 'user') {
    if (!isKey(target.uid, 128)) throw invalid('Bad uid.');
  } else if (target.kind === 'jobComment') {
    if (!isKey(target.dayKey, 32)) throw invalid('Bad dayKey.');
    if (!Number.isSafeInteger(target.jobIdx) || target.jobIdx < 0) throw invalid('Bad jobIdx.');
  } else {
    throw invalid('Unknown target kind.');
  }
  return { target, text };
}

async function resolveChatIds(target, callerUid) {
  const db = getDatabase();
  const usable = u => !!u && STAFF_ROLES.includes(u.role) && isChatId(u.telegramChatId);

  if (target.kind === 'user') {
    const u = (await db.ref(`users/${target.uid}`).once('value')).val();
    return usable(u) ? [u.telegramChatId] : [];
  }
  if (target.kind === 'admins') {
    const users = (await db.ref('users').once('value')).val() || {};
    return Object.entries(users)
      .filter(([uid, u]) => usable(u) && u.role === 'admin' && uid !== target.excludeUid)
      .map(([, u]) => u.telegramChatId);
  }
  // jobComment: the job's salesman + technicians in its team, minus the author, one message per
  // Telegram account. The web app keeps its whole state under /schedule, so the day map really
  // is at /schedule/schedule/<dayKey>.
  const job = (await db.ref(`schedule/schedule/${target.dayKey}/jobs/${target.jobIdx}`).once('value')).val();
  if (!job) return [];
  const team = toTeamArr(job.team);
  const users = (await db.ref('users').once('value')).val() || {};
  const byChat = new Map();
  for (const [uid, u] of Object.entries(users)) {
    if (uid === callerUid || !usable(u)) continue;
    if (uid === job.salesmanUid || (u.role === 'technician' && team.includes(u.name))) {
      byChat.set(String(u.telegramChatId), u.telegramChatId);
    }
  }
  return [...byChat.values()];
}

// Fixed window counter in /telegramThrottle/<uid> (closed to clients in database.rules.json)
async function countSend(uid) {
  const now = Date.now();
  const result = await getDatabase().ref(`telegramThrottle/${uid}`).transaction(cur => {
    if (!cur || now - cur.windowStart >= TG_THROTTLE_WINDOW_MS) return { windowStart: now, count: 1 };
    if (cur.count >= TG_THROTTLE_MAX) return undefined;   // abort
    return { windowStart: cur.windowStart, count: cur.count + 1 };
  });
  if (!result.committed) throw new HttpsError('resource-exhausted', 'Too many notifications. Try again later.');
}

exports.telegramSend = onCall(CALLABLE_OPTIONS, async request => {
  const caller = await requireAppUser(request);
  if (caller.role === 'pending') {
    // New registrations may only tell the admins they are waiting
    const kind = request.data && request.data.target && request.data.target.kind;
    if (kind !== 'admins') throw denied();
  } else if (!STAFF_ROLES.includes(caller.role)) {
    throw denied();
  }
  const { target, text } = validateSend(request.data);
  await countSend(caller.uid);

  const chatIds = await resolveChatIds(target, caller.uid);
  if (!TG_TOKEN) {
    console.warn('TELEGRAM_BOT_TOKEN not set — skipping Telegram');
    return { sent: 0, failed: chatIds.length };
  }
  const results = await Promise.all(chatIds.map(id => sendTelegram(id, text)));
  const sent = results.filter(Boolean).length;
  console.log(`telegramSend ${target.kind}: ${sent} sent, ${results.length - sent} failed`);
  return { sent, failed: results.length - sent };
});

exports.telegramFindMyChatId = onCall(CALLABLE_OPTIONS, async request => {
  await requireAppUser(request);
  let reply = null;
  if (TG_TOKEN) {
    try {
      reply = await telegramApi('getUpdates?limit=100');
    } catch (e) {
      console.warn('Telegram getUpdates failed:', safeError(e));
    }
  } else {
    console.warn('TELEGRAM_BOT_TOKEN not set — cannot look up chat IDs');
  }
  if (!reply || reply.ok !== true || !Array.isArray(reply.result)) {
    throw new HttpsError('unavailable', 'Could not reach Telegram.');
  }
  const now = Math.floor(Date.now() / 1000);
  const recent = reply.result
    .map(u => u && u.message)
    .filter(m => m && m.chat && m.chat.type === 'private' && now - m.date <= TG_FIND_WINDOW_SECONDS)
    .sort((a, b) => b.date - a.date);
  return { chatId: recent.length ? String(recent[0].chat.id) : null };
});

// ---------------------------------------------------------------------------
// Role claims for Storage
// Storage rules cannot read the Realtime Database, so an approved user's role is copied into a
// "role" custom claim on their account, which storage.rules checks. Not approved = no claim.
// ---------------------------------------------------------------------------
async function applyRoleClaim(uid) {
  // Read the role now rather than trusting the event: events can arrive out of order
  const readRole = async () => {
    const stored = (await getDatabase().ref(`users/${uid}/role`).once('value')).val();
    return STAFF_ROLES.includes(stored) ? stored : null;
  };
  const role = await readRole();
  let account;
  try {
    account = await getAuth().getUser(uid);
  } catch (e) {
    if (e.code === 'auth/user-not-found') return null;
    throw e;
  }
  const { role: current = null, ...claims } = account.customClaims || {};
  if (current === role) return role;
  await getAuth().setCustomUserClaims(uid, role ? { ...claims, role } : claims);
  // Changed again meanwhile? Go round once more, so an old role can't overwrite a newer one
  return (await readRole()) === role ? role : applyRoleClaim(uid);
}

// Runs on approval, role change and removal. A token already issued keeps its old claim for up to an hour.
exports.syncRoleClaim = onValueWritten(
  // Must match the database's region, which the emulator fixes at us-central1
  { ref: '/users/{uid}/role', region: IN_EMULATOR ? 'us-central1' : 'asia-southeast1', memory: '256MiB', retry: true },
  event => applyRoleClaim(event.params.uid)
);

// The page calls this when its token is behind, which also covers users approved before claims existed.
exports.syncMyRole = onCall(CALLABLE_OPTIONS, async request => {
  const { uid } = await requireAppUser(request);
  return { role: await applyRoleClaim(uid) };
});
