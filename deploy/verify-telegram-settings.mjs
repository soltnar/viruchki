import fs from 'node:fs';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';

const directory = process.cwd();
const { migrateTelegramSettings } = await import(pathToFileURL(`${directory}/telegram-settings-server.mjs`));
const before = JSON.parse(fs.readFileSync(`${directory}/.telegram-access.json.pre-web-settings-20261028`, 'utf8'));
const after = JSON.parse(fs.readFileSync(`${directory}/.telegram-access.json`, 'utf8'));
const env = Object.fromEntries(fs.readFileSync('/etc/restaurant-revenue-bot.env', 'utf8')
  .split('\n').filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]));
const configured = new Set(env.TELEGRAM_ALLOWED_USER_IDS.split(',').map(Number));
const admins = new Set((env.TELEGRAM_ADMIN_USER_IDS || [...configured][0].toString()).split(',').map(Number));
const expected = structuredClone(before);
migrateTelegramSettings(expected, configured, admins);
assert.equal(after.settingsVersion, 1);
for (const [id, record] of Object.entries(expected.users)) {
  assert.equal(after.users[id]?.status, record.status);
  assert.deepEqual(after.users[id]?.salesAccess, record.salesAccess);
  assert.deepEqual(after.mailing.users[id], expected.mailing.users[id]);
}
assert.equal(after.mailing.time, before.mailing.time);
assert.deepEqual(JSON.parse(fs.readFileSync(`${directory}/.telegram-bot-state.json`, 'utf8')),
  JSON.parse(fs.readFileSync(`${directory}/.telegram-bot-state.json.pre-web-settings-20261028`, 'utf8')));
console.log(JSON.stringify({ preservedUsers: Object.keys(expected.users).length,
  preservedEnabledMailings: Object.values(before.mailing.users).filter((row) => row.enabled).length,
  time: after.mailing.time, dailyDeliveryStateUnchanged: true, settingsVersion: 1 }));
