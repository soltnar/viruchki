import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
const env = Object.fromEntries(fs.readFileSync('/etc/restaurant-revenue-bot.env', 'utf8').split(/\r?\n/)
  .filter((line) => /^[A-Z_]+=/.test(line)).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1).trim()]));
const me = await fetch(env.TELEGRAM_API_GATEWAY_URL ? `${env.TELEGRAM_API_GATEWAY_URL}?method=getMe` : `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/getMe`, {
  method: env.TELEGRAM_API_GATEWAY_URL ? 'POST' : 'GET',
  headers: env.TELEGRAM_API_GATEWAY_URL ? { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}`, 'Content-Type': 'application/json' } : {},
  ...(env.TELEGRAM_API_GATEWAY_URL ? { body: '{}' } : {}), signal: AbortSignal.timeout(25_000),
});
const result = await me.json();
if (!result.ok) throw new Error('Telegram bot token verification failed');
const response = await fetch(`${env.SUPABASE_URL}/rest/v1/revenue_entries?select=sale_date&order=sale_date.desc&limit=1`, {
  headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY, authorization: `Bearer ${env.SUPABASE_SERVICE_ROLE_KEY}` }, signal: AbortSignal.timeout(20_000),
});
if (!response.ok) throw new Error(`Revenue database HTTP ${response.status}`);
console.log(JSON.stringify({ botUsername: result.result.username, telegramVerified: true, latestRevenueDate: (await response.json())[0]?.sale_date }));
if (process.argv.includes('--pdf')) {
  const run = spawnSync(process.execPath, ['telegram_bot.mjs', '--pdf-smoke-single'], {
    cwd: '/opt/restaurant-revenue-bot', env: { ...process.env, ...env }, encoding: 'utf8', timeout: 30_000,
  });
  if (run.status !== 0) throw new Error('PDF generation check failed');
  const bytes = fs.readFileSync('/opt/restaurant-revenue-bot/tmp/pdfs/telegram_revenue_single_smoke.pdf');
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw new Error('Invalid PDF');
  console.log(JSON.stringify({ pdfVerified: true, pdfBytes: bytes.length }));
}
