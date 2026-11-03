// Server-to-server Telegram transport for the revenue bot on a restricted VPS.
const BASE = Deno.env.get('SUPABASE_URL')!;
const KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const methods = new Set(['getMe', 'getUpdates', 'sendMessage', 'sendDocument', 'answerCallbackQuery',
  'deleteWebhook', 'setMyCommands', 'setChatMenuButton', 'editMessageReplyMarkup']);
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
});
Deno.serve(async (req) => {
  if (req.method !== 'POST') return json({ ok: false, description: 'Method not allowed' }, 405);
  // Supabase verify_jwt is enabled for this function: it verifies the signature
  // and expiry before execution. Require the server role, never a user JWT.
  try {
    const jwt = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
    const payload = JSON.parse(atob(jwt.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    if (payload.role !== 'service_role' || payload.ref !== new URL(BASE).hostname.split('.')[0]) throw new Error('role');
  } catch {
    return json({ ok: false, description: 'Gateway requires a verified server credential' }, 401);
  }
  const method = new URL(req.url).searchParams.get('method') || '';
  if (!methods.has(method)) return json({ ok: false, description: 'Unsupported method' }, 400);
  try {
    const config = await fetch(`${BASE}/rest/v1/personnel_telegram_config?select=bot_token&id=eq.1`, {
      headers: { apikey: KEY, authorization: `Bearer ${KEY}` }, signal: AbortSignal.timeout(10_000),
    });
    if (!config.ok) return json({ ok: false, description: 'Telegram configuration unavailable' }, 503);
    const token = (await config.json())[0]?.bot_token;
    if (!token) return json({ ok: false, description: 'Telegram is not configured' }, 503);
    const body = await req.arrayBuffer();
    if (body.byteLength > 8 * 1024 * 1024) return json({ ok: false, description: 'Payload too large' }, 413);
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST', headers: { 'Content-Type': req.headers.get('content-type') || 'application/json' },
      body, signal: AbortSignal.timeout(65_000),
    });
    return new Response(response.body, { status: response.status,
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
  } catch {
    return json({ ok: false, description: 'Telegram transport temporarily unavailable' }, 503);
  }
});
