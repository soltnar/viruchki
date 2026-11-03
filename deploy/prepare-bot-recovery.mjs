// Creates private deployment files; never logs tokens, keys or employee identities.
import fs from 'node:fs';
import path from 'node:path';
const root = process.cwd();
const env = Object.fromEntries(fs.readFileSync(path.join(root, '.env.bot'), 'utf8').split(/\r?\n/)
  .filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')),
    line.slice(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '')]));
const headers = { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` };
async function read(table) {
  const response = await fetch(`${env.SUPABASE_URL}/rest/v1/${table}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Cloud read failed: ${table.split('?')[0]} HTTP ${response.status}`);
  return response.json();
}
const [recipients, config, latest] = await Promise.all([
  read('personnel_telegram_recipients?select=chat_id,name,enabled'),
  read('personnel_telegram_config?select=bot_token&id=eq.1'),
  read('revenue_entries?select=sale_date&order=sale_date.desc&limit=1'),
]);
if (config[0]?.bot_token) env.TELEGRAM_BOT_TOKEN = config[0].bot_token;
const admins = new Set(String(env.TELEGRAM_ADMIN_USER_IDS || '294254808').split(',').map(Number));
const state = { settingsVersion: 1, users: {}, mailing: { time: '07:00', users: {} },
  recovery: { date: '2026-11-03', source: 'personnel-directory', permissionsRecovered: false } };
for (const row of recipients) {
  const id = Number(row.chat_id);
  if (!Number.isSafeInteger(id) || id <= 0 || admins.has(id)) continue;
  state.users[id] = { id, displayName: String(row.name || ''), status: 'pending',
    salesAccess: { mode: 'limited', restaurants: [], warehouseIds: [] }, recoverySource: 'personnel-recipient' };
  state.mailing.users[id] = { enabled: false, kind: 'all', excludedRestaurants: [] };
}
for (const id of admins) {
  state.users[id] = { id, status: 'approved', displayName: 'Администратор', salesAccess: { mode: 'all', restaurants: [], warehouseIds: [] } };
  state.mailing.users[id] = { enabled: true, kind: 'all', excludedRestaurants: [] };
}
env.TELEGRAM_ALLOWED_USER_IDS = [...admins].join(',');
env.AUTO_REPORT_ENABLED = 'true'; env.AUTO_REPORT_TIME = '07:00'; env.TZ = 'Europe/Moscow';
env.PDF_FONT_PATH = '/opt/restaurant-revenue-bot/Arial.ttf';
env.TELEGRAM_SETTINGS_PORT = '4187';
env.TELEGRAM_API_GATEWAY_URL = `${env.SUPABASE_URL}/functions/v1/telegram-revenue-gateway`;
const directory = path.join(root, 'tmp', 'recovery-20261103'); fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(directory, 'restaurant-revenue-bot.env'), Object.entries(env)
  .filter(([key]) => !key.startsWith('#')).map(([key, value]) => `${key}=${value}`).join('\n') + '\n', { mode: 0o600 });
fs.writeFileSync(path.join(directory, '.telegram-access.json'), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
// Delivery history on the lost VPS is unknown. Do not resend today's report on startup.
fs.writeFileSync(path.join(directory, '.telegram-bot-state.json'), JSON.stringify({ dailyReportDate: '2026-11-03', dailyReportSentTo: [...admins] }) + '\n', { mode: 0o600 });
console.log(JSON.stringify({ privateFilesPrepared: true, restoredIdentityCount: Object.keys(state.users).length,
  approvedAdmins: admins.size, employeeSalesAndMailings: 'closed pending review', latestRevenueDate: latest[0]?.sale_date }));
