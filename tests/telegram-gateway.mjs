import fs from 'node:fs';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import { stripTypeScriptTypes } from 'node:module';
let handler, forwarded;
const context = { URL, Response, Request, AbortSignal, atob,
  Deno: { env: { get: (name) => name === 'SUPABASE_URL' ? 'https://project.supabase.co' : 'server-key' }, serve: (fn) => { handler = fn; } },
  fetch: async (url, options) => {
    if (url.includes('/rest/v1/')) return new Response(JSON.stringify([{ bot_token: 'private-bot-token' }]));
    assert.equal(url, 'https://api.telegram.org/botprivate-bot-token/sendDocument');
    forwarded = options;
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  },
};
vm.createContext(context);
vm.runInContext(stripTypeScriptTypes(fs.readFileSync('supabase/functions/telegram-revenue-gateway/index.ts', 'utf8')), context);
// JWT cryptographic validation is supplied by deployed Supabase verify_jwt=true;
// these unit tests exercise the additional server-role and project checks.
const jwt = (role, ref) => `header.${Buffer.from(JSON.stringify({ role, ref })).toString('base64url')}.platform-verified`;
const request = (authorization, method = 'sendDocument', body = 'test-pdf') => new Request(`https://example.test?method=${method}`, {
  method: 'POST', headers: { ...(authorization ? { authorization: `Bearer ${authorization}` } : {}), 'content-type': 'multipart/form-data; boundary=test' }, body,
});
assert.equal((await handler(new Request('https://example.test'))).status, 405);
assert.equal((await handler(request())).status, 401);
assert.equal((await handler(request(jwt('authenticated', 'project')))).status, 401);
assert.equal((await handler(request(jwt('service_role', 'other')))).status, 401);
assert.equal((await handler(request(jwt('service_role', 'project'), 'unknown'))).status, 400);
const result = await handler(request(jwt('service_role', 'project')));
assert.equal(result.status, 200); assert.equal((await result.json()).ok, true);
assert.equal(new TextDecoder().decode(forwarded.body), 'test-pdf');
assert.equal(forwarded.headers['Content-Type'], 'multipart/form-data; boundary=test');
assert.equal(forwarded.headers.authorization, undefined);
console.log('PASS: method allowlist, server role, project isolation, exact multipart forwarding, no credential forwarding');
