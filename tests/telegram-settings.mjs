import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import vm from 'node:vm';
import { once } from 'node:events';
import { migrateTelegramSettings, migrateGagarinaAccess, createSettingsHandler, userRevision, settingsSnapshot,
  closedSalesAccess, disabledMailing } from '../telegram-settings-server.mjs';

const admins = new Set([1]);
let state = {
  users: {
    1: { id: 1, status: 'approved' },
    2: { id: 2, status: 'approved' },
    3: { id: 3, status: 'approved', salesAccess: { mode: 'limited', restaurants: [], warehouseIds: ['k1'] } },
    4: { id: 4, status: 'pending' },
    5: { id: 5, status: 'revoked' },
  },
  mailing: { time: '08:00', users: { 2: { enabled: true, kind: 'kitchen', excludedRestaurants: ['Excluded'] } } },
};
assert.equal(migrateTelegramSettings(state, new Set([1, 2, 5, 6]), admins), true);
assert.equal(state.users[2].salesAccess.mode, 'all');
assert.deepEqual(state.users[3].salesAccess.warehouseIds, ['k1']);
assert.deepEqual(state.users[4].salesAccess, closedSalesAccess());
assert.equal(state.users[5].status, 'revoked');
assert.equal(state.users[6].salesAccess.mode, 'all');
assert.equal(state.mailing.users[2].enabled, true);
assert.deepEqual(state.mailing.users[4], disabledMailing());
assert.equal(migrateTelegramSettings(state, new Set([99]), admins), false);
assert.equal(state.users[99], undefined);

let writes = 0, authCalls = 0;
const server = http.createServer(createSettingsHandler({
  supabaseUrl: 'https://auth.example', serviceKey: 'PRIVATE_TEST_SECRET', adminIds: admins,
  defaultTime: '09:00', readState: () => structuredClone(state),
  writeState: (next) => { state = structuredClone(next); writes++; },
  catalog: async () => ({ restaurants: ['A'], warehouses: [{ id: 'k1', name: 'A Kitchen', restaurant: 'A' }] }),
  fetchImpl: async (url, options) => {
    authCalls++;
    assert.equal(url, 'https://auth.example/auth/v1/user');
    const token = options.headers.authorization;
    if (token === 'Bearer forged') return new Response('{}', { status: 401 });
    return new Response(JSON.stringify({
      id: 'owner-auth-id', email: token === 'Bearer owner' || token === 'Bearer unconfirmed' ? 'soltnar@gmail.com' : 'viewer@example.test',
      email_confirmed_at: token === 'Bearer unconfirmed' ? null : '2026-01-01', identities: [{ provider: 'google' }],
      user_metadata: { role: 'admin', email: 'soltnar@gmail.com' },
    }));
  },
}));
server.listen(0, '127.0.0.1'); await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}/api/telegram-settings`;
const req = (token = 'owner', body, origin) => fetch(base, {
  method: body ? 'POST' : 'GET', headers: { ...(token ? { authorization: `Bearer ${token}` } : {}),
    ...(origin ? { origin } : {}), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
});
try {
  assert.equal((await req(null)).status, 401);
  assert.equal((await req('forged')).status, 401);
  assert.equal((await req('unconfirmed')).status, 403);
  for (const action of [undefined, { action: 'time', time: '11:00', previousTime: '08:00' }]) assert.equal((await req('viewer', action)).status, 403);
  const calls = authCalls;
  assert.equal((await req('owner', undefined, 'https://evil.example')).status, 403);
  assert.equal(authCalls, calls);
  const read = await req('owner', undefined, 'https://soltnar.github.io');
  assert.equal(read.headers.get('access-control-allow-origin'), 'https://soltnar.github.io');
  const snapshot = await read.json();
  assert.equal(snapshot.users.length, 6);
  assert.ok(!JSON.stringify(snapshot).includes('PRIVATE_TEST_SECRET'));
  assert.equal(snapshot.newUserRevision, userRevision(state, 100));
  const update = { action: 'user', id: 4, revision: userRevision(state, 4), status: 'approved',
    salesAccess: closedSalesAccess(), mailing: disabledMailing() };
  assert.equal((await req('owner', { ...update, mailing: { ...disabledMailing(), enabled: true } })).status, 400);
  assert.equal(writes, 0);
  assert.equal((await req('owner', update)).status, 200);
  assert.equal(state.users[4].status, 'approved');
  assert.deepEqual(state.users[4].salesAccess, closedSalesAccess());
  assert.equal((await req('owner', update)).status, 409);
  update.revision = userRevision(state, 4);
  update.salesAccess.warehouseIds = ['k1'];
  update.mailing.enabled = true;
  assert.equal((await req('owner', update)).status, 200);
  assert.equal(state.users[4].salesAccess.warehouseIds[0], 'k1');
  assert.equal(state.mailing.users[2].enabled, true);
  const oldFirstName = state.users[4].firstName;
  const rename = { ...update, revision: userRevision(state, 4), displayName: '  Шеф — Швейцария  ' };
  assert.equal((await req('owner', rename)).status, 200);
  assert.equal(state.users[4].displayName, 'Шеф — Швейцария');
  assert.equal(state.users[4].firstName, oldFirstName);
  assert.equal(settingsSnapshot(state, admins, '09:00').users.find((user) => user.id === 4).displayName, 'Шеф — Швейцария');
  assert.equal((await req('owner', { ...rename, revision: userRevision(state, 4), displayName: 'bad\nname' })).status, 400);
  assert.equal((await req('owner', { ...update, revision: userRevision(state, 4) })).status, 200);
  assert.equal(state.users[4].displayName, 'Шеф — Швейцария');
  const adminSnapshot = settingsSnapshot(state, admins, '09:00').users.find((user) => user.id === 1);
  assert.equal((await req('owner', { ...update, id: 1, revision: adminSnapshot.revision, status: 'revoked' })).status, 400);
  assert.equal((await req('owner', { action: 'time', time: '25:00', previousTime: '08:00' })).status, 400);
  assert.equal((await req('owner', { action: 'time', time: '07:00', previousTime: '08:00' })).status, 200);
  assert.equal(state.mailing.time, '07:00');
  assert.equal((await req('owner', { action: 'time', time: '06:00', previousTime: '08:00' })).status, 409);
  assert.equal((await fetch(`${base}?action=catalog`, { headers: { authorization: 'Bearer viewer' } })).status, 403);
  assert.equal((await fetch(`${base}?action=catalog`, { headers: { authorization: 'Bearer owner' } })).status, 200);
} finally { server.close(); server.closeAllConnections(); }

// Exercise the actual bot filters against current and comparison rows.
const source = fs.readFileSync('telegram_bot.mjs', 'utf8');
const getFunction = (name, async = false) => {
  const start = source.indexOf(`${async ? 'async ' : ''}function ${name}(`);
  const next = source.slice(start + 1).search(/\n(?:async )?function |\n(?:const|let) /);
  return next < 0 ? source.slice(start) : source.slice(start, start + 1 + next);
};
const messages = [];
const context = {
  adminUsers: admins, allowedUsers: new Set([1, 2, 3, 4, 6]),
  configuredAllowedUsers: new Set([1, 2, 5, 6]),
  readAccessState: () => structuredClone(state),
  writeAccessState: (next) => { state = next; }, closedSalesAccess, disabledMailing,
  telegram: async (method, body) => { messages.push({ method, body }); },
  settingsAppUrl: 'https://example.test/settings', console,
  displayUser: (record) => String(record.id),
  comparisonPeriod: () => ({ from: '2025-10-27', to: '2025-10-27' }),
  weatherSummary: async () => 'test weather',
  databaseRows: async (from) => [
    { restaurant: 'A', warehouse: 'A Kitchen', warehouseId: 'k1', kind: 'kitchen', revenue: from.startsWith('2025') ? 50 : 100, returns: 0 },
    { restaurant: 'A', warehouse: 'A Bar', warehouseId: 'b1', kind: 'bar', revenue: 200, returns: 0 },
    { restaurant: 'B', warehouse: 'B Kitchen', warehouseId: 'k2', kind: 'kitchen', revenue: 900, returns: 0 },
  ],
};
vm.createContext(context);
vm.runInContext(['canViewRow', 'hasSalesAccess', 'loadApprovedUsers', 'aggregate'].map((name) => getFunction(name)).join('\n') + '\n' + getFunction('reportData', true) + '\n' + getFunction('requestAccess', true), context);
context.loadApprovedUsers(); assert.equal(context.allowedUsers.has(5), false);
const report = await context.reportData({ from: '2026-10-27', to: '2026-10-27' }, null, 'all', [], 'year', 4);
assert.equal(report.current.total, 100); assert.equal(report.previous.total, 50);
assert.equal(report.current.restaurants.length, 1);
assert.equal((await context.reportData({ from: '2026-10-27', to: '2026-10-27' }, null, 'all', [], 'year')).current.total, 0);
await context.requestAccess({ from: { id: 777, first_name: 'New' }, chat: { id: 777 } });
assert.deepEqual(state.users[777].salesAccess, closedSalesAccess());
assert.deepEqual(state.mailing.users[777], disabledMailing());
context.loadApprovedUsers(); assert.equal(context.allowedUsers.has(777), false);
assert.equal(context.hasSalesAccess(777), false);
assert.ok(messages.some(({ body }) => body.reply_markup?.inline_keyboard[0][0].url));
// Exact warehouse names and figures from the December 26 report.
vm.runInContext(['normalizeNameKey', 'splitRestaurantName', 'warehouseKind'].map(name => getFunction(name)).join('\n'), context);
const aliasKitchen = 'Самурай, Гагарина 224А';
const canonical = 'Самурай, Гагарина, 224А';
const rawRows = [
  { warehouse: aliasKitchen + ' (КУХНЯ)', warehouseId: '1252266', revenue: 426371.97, returns: 0 },
  { warehouse: canonical + ' (БАР)', warehouseId: '1249916', revenue: 31878.28, returns: 0 },
];
const mergedRows = rawRows.map(row => ({ ...row, restaurant: context.splitRestaurantName(row.warehouse), kind: context.warehouseKind(row.warehouse) }));
assert.equal(mergedRows[0].restaurant, canonical);
assert.equal(mergedRows[1].restaurant, canonical);
assert.equal(context.splitRestaurantName('Самурай, Гагарина 224A (БАР)'), canonical);
assert.equal(context.splitRestaurantName('Самурай, Гагарина, 35 (КУХНЯ)'), 'Самурай, Парк Швейцария');
assert.notEqual(context.splitRestaurantName('Самурай, Гагарина 224Б (КУХНЯ)'), canonical);
const total = context.aggregate(mergedRows);
assert.equal(total.restaurants.length, 1);
assert.equal(Math.round(total.total * 100), 45825025);
assert.equal(context.aggregate(mergedRows, canonical).restaurants.length, 2);
assert.equal(Math.round(context.aggregate(mergedRows, null, 'kitchen').total * 100), 42637197);
assert.equal(Math.round(context.aggregate(mergedRows, null, 'bar').total * 100), 3187828);

const limited = (restaurants, warehouseIds = []) => ({ mode: 'limited', restaurants, warehouseIds });
const legacy = {
  users: {
    101: { id: 101, status: 'approved', salesAccess: limited([aliasKitchen, 'Other']) },
    102: { id: 102, status: 'approved', salesAccess: limited([canonical]) },
    103: { id: 103, status: 'approved', salesAccess: limited([aliasKitchen, canonical]) },
    104: { id: 104, status: 'approved', salesAccess: limited([], ['1252266']) },
    105: { id: 105, status: 'approved', salesAccess: limited(['Other']) },
    106: { id: 106, status: 'approved', salesAccess: { mode: 'all', restaurants: [], warehouseIds: [] } },
  },
  mailing: { users: { 101: { enabled: true, kind: 'all', excludedRestaurants: [aliasKitchen, canonical, 'Other'] } } }
};
assert.equal(migrateGagarinaAccess(legacy), true);
assert.deepEqual(legacy.users[101].salesAccess, limited(['Other'], ['1252266']));
assert.deepEqual(legacy.users[102].salesAccess, limited([], ['1249916']));
assert.deepEqual(legacy.users[103].salesAccess, limited([canonical]));
assert.deepEqual(legacy.users[104].salesAccess, limited([], ['1252266']));
assert.deepEqual(legacy.users[105].salesAccess, limited(['Other']));
assert.deepEqual(legacy.mailing.users[101].excludedRestaurants, [canonical, 'Other']);
assert.equal(migrateGagarinaAccess(legacy), false);
state = legacy;
context.loadApprovedUsers();
for (const [id, expected] of [[101, 42637197], [102, 3187828], [103, 45825025], [104, 42637197], [105, 0], [106, 45825025]]) {
  assert.equal(Math.round(context.aggregate(mergedRows.filter(row => context.canViewRow(id, row))).total * 100), expected);
}
assert.equal(context.canViewRow(107, mergedRows[0]), false);
assert.equal(context.canViewRow(1, mergedRows[0]), true);
console.log('PASS: Gagarina grouping, exact total, warehouse filters, access migration, exclusion and idempotence');
console.log('PASS: owner-only API, CORS, display name and backward compatibility, preservation, default deny, conflicts, warehouse comparison, pending request');
