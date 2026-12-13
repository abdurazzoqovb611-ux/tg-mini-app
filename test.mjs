import { spawn } from 'node:child_process'; import crypto from 'node:crypto'; import fs from 'node:fs'; import assert from 'node:assert';
fs.rmSync('/tmp/sc', { recursive: true, force: true });
fs.writeFileSync('/tmp/mock.mjs', `const f=globalThis.fetch;globalThis.fetch=(u,o)=>String(u).includes('api.telegram')?Promise.resolve(Response.json({ok:true,result:String(u).includes('getMe')?{username:'bot'}:'https://t.me/x'})):f(u,o);`);
const p = spawn('node', ['--import', '/tmp/mock.mjs', 'server.js'], { env: { ...process.env, TELEGRAM_BOT_TOKEN: 't', TELEGRAM_WEBHOOK_SECRET: 's', ADMIN_TELEGRAM_ID: '1', DATA_DIR: '/tmp/sc', PORT: '3999' }, stdio: 'inherit' });
await new Promise(r => setTimeout(r, 1000));
const h = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const init = id => { const a = { auth_date: String(Date.now() / 1000 | 0), user: JSON.stringify({ id }) }; return new URLSearchParams({ ...a, hash: h(h('WebAppData', 't'), Object.entries(a).map(([k, v]) => `${k}=${v}`).join('\n')).toString('hex') }).toString(); };
const call = async (url, id, body, method = body ? 'POST' : 'GET') => { const r = await fetch('http://localhost:3999' + url, { method, headers: { 'x-init-data': init(id), 'content-type': body instanceof Buffer ? 'application/zip' : 'application/json', 'x-telegram-bot-api-secret-token': 's' }, body: body instanceof Buffer ? body : body && JSON.stringify(body) }); return { s: r.status, j: await r.json().catch(() => ({})) }; };
const hook = b => call('/telegram/webhook', 0, b);
try {
  const msg = (id, text) => hook({ message: { from: { id }, chat: { id }, text } });
  await msg(100, '/start'); for (let i = 101; i < 106; i++) { await msg(i, '/start ref_100'); await msg(i, '/start ref_100'); }
  let me = (await call('/api/me', 100)).j; assert.equal(me.profile.referral_count, 5); assert.equal(me.profile.discount_50_available, 1);
  const sid = (await call('/api/admin/skill', 1, { title: 'A', category_id: 1, price: 20, status: 'published', is_vip_included: 1 })).j.id;
  await call(`/api/admin/upload/${sid}/zip`, 1, Buffer.from('PK123'), 'PUT');
  assert.equal((await call(`/api/download-link/${sid}`, 100, {})).s, 403);
  const { id } = (await call(`/api/buy/skill/${sid}`, 100, {})).j;
  const pay = { message: { from: { id: 100 }, chat: { id: 100 }, successful_payment: { invoice_payload: id, currency: 'XTR', total_amount: 10, telegram_payment_charge_id: 'c' } } };
  await hook(pay); await hook(pay);
  me = (await call('/api/me', 100)).j; assert.equal(me.purchases.length, 1); assert.equal(me.profile.discount_50_used, 1);
  assert.equal((await call(`/api/download-link/${sid}`, 100, {})).s, 200);
  assert.equal((await call('/api/admin', 100)).s, 403);
  const b = (await call('/api/admin/backup', 1)).j; assert.equal((await call('/api/admin/restore', 1, b)).s, 200);
  assert.equal((await call(`/api/admin/refund/${id}`, 1, {})).s, 200);
  assert.equal((await call(`/api/download-link/${sid}`, 100, {})).s, 403);
  assert.equal((await call('/api/admin', 1)).j.categories.length, 4);
  console.log('ALL TESTS PASSED');
} finally { p.kill(); }
