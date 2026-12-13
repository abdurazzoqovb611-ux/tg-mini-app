import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_WEBHOOK_SECRET: SECRET, ADMIN_TELEGRAM_ID: ADMIN, PUBLIC_URL, DATA_DIR = './data', PORT = 3000 } = process.env;
let BOT = process.env.BOT_USERNAME;
if (!TOKEN || !SECRET) throw new Error('Set TELEGRAM_BOT_TOKEN and TELEGRAM_WEBHOOK_SECRET');
if (!process.env.DATA_DIR) console.warn('WARNING: DATA_DIR is not set. Use a persistent disk or data is lost on redeploy.');
const files = path.resolve(DATA_DIR, 'files'), covers = path.resolve(DATA_DIR, 'covers');
for (const d of [files, covers]) fs.mkdirSync(d, { recursive: true });
const db = new DatabaseSync(path.resolve(DATA_DIR, 'db.sqlite'));
db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS categories(id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS skills(id INTEGER PRIMARY KEY, title TEXT NOT NULL, description TEXT, category_id INTEGER REFERENCES categories(id),
 price INTEGER NOT NULL CHECK(price>0), version TEXT, requirements TEXT, included TEXT, file TEXT, cover TEXT, status TEXT DEFAULT 'draft');
CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, user_id INTEGER, username TEXT, skill_id INTEGER, title TEXT, price INTEGER,
 status TEXT DEFAULT 'pending', charge_id TEXT UNIQUE, created INTEGER);
CREATE TABLE IF NOT EXISTS log(at INTEGER, user_id INTEGER, action TEXT);
CREATE TABLE IF NOT EXISTS users(user_id INTEGER PRIMARY KEY, username TEXT, first_name TEXT, referred_by INTEGER, referral_count INTEGER DEFAULT 0,
 discount_50_available INTEGER DEFAULT 0, discount_50_used INTEGER DEFAULT 0, vip_expires_at INTEGER DEFAULT 0, ai_credits INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS referrals(id INTEGER PRIMARY KEY, referrer_id INTEGER NOT NULL, referred_user_id INTEGER UNIQUE NOT NULL, created_at INTEGER);
CREATE TABLE IF NOT EXISTS vip_plans(id INTEGER PRIMARY KEY, name TEXT NOT NULL, duration_days INTEGER NOT NULL, price INTEGER NOT NULL, description TEXT, active INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT);`);
const q = (s, ...a) => db.prepare(s).all(...a);
const one = (s, ...a) => db.prepare(s).get(...a);
const run = (s, ...a) => db.prepare(s).run(...a);
const cols = t => q(`PRAGMA table_info(${t})`).map(c => c.name);
const tx = f => { db.exec('BEGIN IMMEDIATE'); try { const r = f(); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } };
for (const [t, list] of Object.entries({
  categories: ['slug TEXT', 'icon TEXT', 'sort_order INTEGER DEFAULT 0'],
  skills: ["item_type TEXT DEFAULT 'skill'", 'is_vip_included INTEGER DEFAULT 1', 'created_at INTEGER'],
  orders: ['plan_id INTEGER', "order_type TEXT DEFAULT 'skill'", 'original_price INTEGER', 'discount_applied INTEGER DEFAULT 0', 'vip_days INTEGER', 'reserved_at INTEGER']
})) for (const c of list) if (!cols(t).includes(c.split(' ')[0])) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c}`);
if (!one("SELECT 1 FROM settings WHERE key='seeded_v2'")) tx(() => {
  [['AI skill', 'ai-skill', '⚡'], ['Sayt yasash skill', 'website-skill', '🌐'], ['AI rasm matn generatsiya', 'ai-gen', '✨'], ['VIP Obuna', 'vip', '👑']]
    .forEach((c, i) => run('INSERT OR IGNORE INTO categories(name,slug,icon,sort_order) VALUES(?,?,?,?)', ...c, i + 1));
  run('INSERT OR IGNORE INTO users(user_id,username,created_at) SELECT user_id,username,created FROM orders');
  run("INSERT INTO settings VALUES('seeded_v2','1')");
});

const log = (u, a) => run('INSERT INTO log VALUES(?,?,?)', Date.now(), u, a);
const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
const same = (a = '', b = '') => Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const int = (v, max = 100000) => { const n = Number(v); return Number.isInteger(n) && n >= 1 && n <= max ? n : fail(400, 'Musbat butun son kiriting'); };
async function tg(method, body) {
  const form = body instanceof FormData;
  const r = await (await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: form ? {} : { 'content-type': 'application/json' }, body: form ? body : JSON.stringify(body) })).json();
  if (!r.ok) fail(502, r.description);
  return r.result;
}
const say = (chat_id, text, extra) => tg('sendMessage', { chat_id, text, ...extra }).catch(e => console.error(e.message));
function ensureUser(u) {
  run('INSERT INTO users(user_id,username,first_name,created_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET username=excluded.username, first_name=excluded.first_name', u.id, u.username || '', u.first_name || '', Date.now());
  return one('SELECT * FROM users WHERE user_id=?', u.id);
}
function user(req) {
  const p = new URLSearchParams(req.get('x-init-data') || ''), hash = p.get('hash');
  p.delete('hash');
  const check = [...p].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  if (!hash || !same(hmac(hmac('WebAppData', TOKEN), check).toString('hex'), hash) || !(Date.now() / 1000 - p.get('auth_date') <= 86400))
    fail(401, 'Ilovani Telegram orqali oching');
  return JSON.parse(p.get('user'));
}
const auth = (req, res, next) => { req.user = user(req); req.row = ensureUser(req.user); next(); };
const admin = (req, res, next) => { req.user = user(req); if (String(req.user.id) !== ADMIN) fail(403, 'Faqat admin'); next(); };
const vip = id => one('SELECT vip_expires_at v FROM users WHERE user_id=?', id)?.v > Date.now();
const owns = (u, s) => !!one("SELECT 1 FROM orders WHERE user_id=? AND skill_id=? AND order_type='skill' AND status='paid'", u, s);
const access = (u, s) => s && s.file && (owns(u, s.id) || (vip(u) && s.is_vip_included && s.status === 'published'));
const hasFile = s => s.file && fs.existsSync(path.join(files, s.file));

const app = express();
app.use('/api/admin/restore', admin, express.json({ limit: '20mb' }));
app.use(express.json());
app.use(express.static('public'));
app.use('/covers', express.static(covers));

app.get('/api/catalog', (req, res) => res.json({
  categories: q('SELECT id,name,slug,icon FROM categories WHERE active=1 ORDER BY sort_order,id'),
  skills: q("SELECT s.* FROM skills s JOIN categories c ON c.id=s.category_id WHERE s.status='published' AND c.active=1 ORDER BY s.id DESC")
    .filter(hasFile).map(({ file, ...s }) => s),
  plans: one("SELECT 1 FROM categories WHERE slug='vip' AND active=0") ? [] : q('SELECT * FROM vip_plans WHERE active=1 ORDER BY duration_days')
}));
app.get('/api/me', auth, (req, res) => res.json({
  user: req.user, admin: String(req.user.id) === ADMIN, profile: req.row, vip: vip(req.user.id),
  link: `https://t.me/${BOT}?start=ref_${req.user.id}`,
  purchases: q("SELECT * FROM orders WHERE user_id=? AND status='paid' ORDER BY created DESC", req.user.id),
  vipSkills: vip(req.user.id) ? q("SELECT id FROM skills WHERE status='published' AND is_vip_included=1").map(s => s.id) : []
}));
app.post('/api/buy/:type/:id', auth, async (req, res) => {
  const type = req.params.type === 'vip' ? 'vip' : 'skill';
  const item = type === 'vip' ? one("SELECT * FROM vip_plans WHERE id=? AND active=1 AND NOT EXISTS(SELECT 1 FROM categories WHERE slug='vip' AND active=0)", req.params.id)
    : one("SELECT s.* FROM skills s JOIN categories c ON c.id=s.category_id WHERE s.id=? AND s.status='published' AND c.active=1", req.params.id);
  if (!item || (type === 'skill' && !hasFile(item))) fail(404, 'Mahsulot mavjud emas');
  if (type === 'skill' && owns(req.user.id, item.id)) fail(409, 'Bu mahsulot sizda bor');
  const off = req.row.discount_50_available === 1, price = off ? Math.max(1, Math.round(item.price * 0.5)) : item.price;
  const id = crypto.randomUUID(), title = item.title || item.name;
  run('INSERT INTO orders(id,user_id,username,skill_id,plan_id,order_type,title,original_price,price,discount_applied,vip_days,created) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    id, req.user.id, req.user.username || '', type === 'skill' ? item.id : null, type === 'vip' ? item.id : null, type, title, item.price, price, off ? 1 : 0, item.duration_days || null, Date.now());
  const link = await tg('createInvoiceLink', { title: title.slice(0, 32), description: (item.description || title).slice(0, 255), payload: id, provider_token: '', currency: 'XTR', prices: [{ label: title.slice(0, 32), amount: price }] });
  res.json({ link, id });
});

const sign = v => hmac(SECRET, v).toString('hex');
app.post('/api/download-link/:skill', auth, (req, res) => {
  const s = one('SELECT * FROM skills WHERE id=?', req.params.skill);
  if (!access(req.user.id, s)) fail(403, "Ruxsat yo'q");
  const v = `${req.user.id}.${s.id}.${Date.now() + 120000}`;
  log(req.user.id, 'download ' + s.id);
  res.json({ url: `/download/${v}.${sign(v)}` });
});
app.get('/download/:token', (req, res) => {
  const [u, id, exp, sig] = req.params.token.split('.');
  if (!same(sign(`${u}.${id}.${exp}`), sig) || Date.now() > +exp) fail(403, 'Havola muddati tugagan');
  const s = one('SELECT * FROM skills WHERE id=?', id);
  if (!access(+u, s)) fail(403, "Ruxsat yo'q");
  res.download(path.join(files, s.file), `skill-${s.id}.zip`);
});

function valid(o, from, amount, currency) {
  return !!o && o.status === 'pending' && o.user_id === from && currency === 'XTR' && amount === o.price;
}
async function start(m) {
  const ref = Number(m.text.match(/^\/start ref_(\d+)$/)?.[1]);
  const unlocked = tx(() => {
    const isNew = !one('SELECT 1 FROM users WHERE user_id=?', m.from.id);
    ensureUser(m.from);
    if (!isNew || !ref || ref === m.from.id || !one('SELECT 1 FROM users WHERE user_id=?', ref)) return false;
    if (!run('INSERT OR IGNORE INTO referrals(referrer_id,referred_user_id,created_at) VALUES(?,?,?)', ref, m.from.id, Date.now()).changes) return false;
    run('UPDATE users SET referred_by=? WHERE user_id=?', ref, m.from.id);
    run('UPDATE users SET referral_count=referral_count+1 WHERE user_id=?', ref);
    return !!run('UPDATE users SET discount_50_available=1 WHERE user_id=? AND referral_count>=5 AND discount_50_used=0 AND discount_50_available=0', ref).changes;
  });
  if (unlocked) await say(ref, '🎉 Tabriklaymiz! 5 ta do‘st taklif qildingiz va 50% chegirma ochildi!');
  await say(m.chat.id, 'Skill Case AI Shop’ga xush kelibsiz! 💜', { reply_markup: { inline_keyboard: [[{ text: '🛍 Do‘konni ochish', web_app: { url: PUBLIC_URL } }]] } });
}
app.post('/telegram/webhook', async (req, res) => {
  if (!same(req.get('x-telegram-bot-api-secret-token'), SECRET)) return res.sendStatus(401);
  const { pre_checkout_query: pc, message: m } = req.body;
  if (pc) {
    const o = one('SELECT * FROM orders WHERE id=?', pc.invoice_payload);
    let ok = valid(o, pc.from.id, pc.total_amount, pc.currency) && Date.now() - o.created < 3600000;
    if (ok && o.order_type === 'skill') ok = !!one("SELECT 1 FROM skills WHERE id=? AND status='published'", o.skill_id) && !owns(o.user_id, o.skill_id);
    if (ok && o.order_type === 'vip') ok = !!one('SELECT 1 FROM vip_plans WHERE id=? AND active=1', o.plan_id);
    // One discount, one checkout at a time
    if (ok && o.discount_applied) ok = !!one('SELECT 1 FROM users WHERE user_id=? AND discount_50_available=1', o.user_id)
      && !one("SELECT 1 FROM orders WHERE user_id=? AND id<>? AND discount_applied=1 AND status='pending' AND reserved_at>?", o.user_id, o.id, Date.now() - 600000);
    if (ok) run('UPDATE orders SET reserved_at=? WHERE id=?', Date.now(), o.id);
    await tg('answerPreCheckoutQuery', { pre_checkout_query_id: pc.id, ok, ...(!ok && { error_message: 'Buyurtma yaroqsiz. Qaytadan urinib ko‘ring.' }) });
  } else if (m?.successful_payment) {
    const p = m.successful_payment;
    tx(() => {
      const o = one('SELECT * FROM orders WHERE id=?', p.invoice_payload);
      if (!valid(o, m.from.id, p.total_amount, p.currency)) return;
      run("UPDATE orders SET status='paid', charge_id=? WHERE id=?", p.telegram_payment_charge_id, o.id);
      ensureUser(m.from);
      if (o.discount_applied) run('UPDATE users SET discount_50_available=0, discount_50_used=1 WHERE user_id=?', o.user_id);
      if (o.order_type === 'vip') run('UPDATE users SET vip_expires_at=MAX(vip_expires_at,?)+? WHERE user_id=?', Date.now(), o.vip_days * 86400000, o.user_id);
    });
  } else if (m?.text?.startsWith('/paysupport')) {
    await say(m.chat.id, 'To‘lovda muammo bormi? Mahsulot nomi va sanasini shu yerga yozing.');
    if (ADMIN) await say(ADMIN, `/paysupport: ${m.from.id} @${m.from.username || ''}`);
  } else if (m?.text?.startsWith('/start')) await start(m);
  res.sendStatus(200);
});

app.get('/api/admin', admin, (req, res) => res.json({
  stats: {
    ...one("SELECT COUNT(*) orders, COALESCE(SUM(status='paid'),0) paid, COALESCE(SUM(status='refunded'),0) refunded, COALESCE(SUM(CASE WHEN status='paid' THEN price END),0) stars FROM orders"),
    users: one('SELECT COUNT(*) n FROM users').n, referrals: one('SELECT COUNT(*) n FROM referrals').n,
    vip: one('SELECT COUNT(*) n FROM users WHERE vip_expires_at>?', Date.now()).n
  },
  categories: q('SELECT * FROM categories ORDER BY sort_order,id').map(c => {
    const isVip = c.slug === 'vip';
    const items = isVip ? q("SELECT price, CASE active WHEN 1 THEN 'published' ELSE 'draft' END status FROM vip_plans") : q('SELECT price,status FROM skills WHERE category_id=?', c.id);
    const sold = one(`SELECT COUNT(*) n, COALESCE(SUM(o.price),0) stars FROM orders o ${isVip ? "WHERE o.order_type='vip' AND" : 'JOIN skills s ON s.id=o.skill_id WHERE s.category_id=? AND'} o.status='paid'`, ...(isVip ? [] : [c.id]));
    const prices = items.map(i => i.price);
    return { ...c, published: items.filter(i => i.status === 'published').length, draft: items.filter(i => i.status === 'draft').length, sales: sold.n, stars: sold.stars, min: prices.length ? Math.min(...prices) : 0, max: prices.length ? Math.max(...prices) : 0 };
  }),
  skills: q('SELECT * FROM skills ORDER BY id DESC').map(s => ({ ...s, file: hasFile(s) ? s.file : null })),
  plans: q('SELECT * FROM vip_plans'),
  orders: q('SELECT * FROM orders ORDER BY created DESC LIMIT 200')
}));
const save = (table, id, data) => {
  const k = Object.keys(data), v = Object.values(data);
  if (id) run(`UPDATE ${table} SET ${k.map(x => x + '=?')} WHERE id=?`, ...v, id);
  return id || Number(run(`INSERT INTO ${table}(${k}) VALUES(${k.map(() => '?')})`, ...v).lastInsertRowid);
};
app.post('/api/admin/:kind', admin, (req, res, next) => {
  const b = req.body, k = req.params.kind, name = String(b.name || b.title || '').trim(), flag = v => Number(v) ? 1 : 0;
  if (!['category', 'plan', 'skill'].includes(k)) return next();
  if (!name) fail(400, 'Nom kiriting');
  let id;
  if (k === 'category') id = save('categories', b.id, { name, icon: b.icon || '', sort_order: Number(b.sort_order) || 0, active: flag(b.active) });
  if (k === 'plan') id = save('vip_plans', b.id, { name, duration_days: int(b.duration_days, 3650), price: int(b.price), description: b.description || '', active: flag(b.active) });
  if (k === 'skill') id = save('skills', b.id, {
    title: name, description: b.description || '', category_id: int(b.category_id, 1e9), price: int(b.price), version: b.version || '1.0', requirements: b.requirements || '', included: b.included || '',
    item_type: ['skill', 'website_kit', 'ai_gen'].includes(b.item_type) ? b.item_type : 'skill', is_vip_included: flag(b.is_vip_included),
    status: ['draft', 'published', 'archived'].includes(b.status) ? b.status : 'draft', ...(!b.id && { created_at: Date.now() })
  });
  log(req.user.id, `save ${k} ${id}`); res.json({ id });
});
app.put('/api/admin/upload/:id/:kind', admin, express.raw({ type: () => true, limit: '50mb' }), (req, res) => {
  const { id, kind } = req.params, b = req.body;
  one('SELECT 1 FROM skills WHERE id=?', id) || fail(404, 'Mahsulot topilmadi');
  const ext = b.subarray(0, 2).toString() === 'PK' ? 'zip' : b[0] === 0x89 ? 'png' : b[0] === 0xff ? 'jpg' : null;
  if (kind === 'zip' ? ext !== 'zip' : !['png', 'jpg'].includes(ext)) fail(400, 'ZIP yoki PNG/JPG yuklang');
  const name = `${crypto.randomUUID()}.${ext}`;
  fs.writeFileSync(path.join(kind === 'zip' ? files : covers, name), b);
  run(`UPDATE skills SET ${kind === 'zip' ? 'file' : 'cover'}=? WHERE id=?`, name, id);
  log(req.user.id, `upload ${kind} ${id}`); res.json({});
});
app.post('/api/admin/refund/:id', admin, async (req, res) => {
  const o = one("SELECT * FROM orders WHERE id=? AND status='paid'", req.params.id) || fail(409, 'Faqat to‘langan buyurtma qaytariladi');
  run("UPDATE orders SET status='refund_pending' WHERE id=?", o.id);
  try { await tg('refundStarPayment', { user_id: o.user_id, telegram_payment_charge_id: o.charge_id }); }
  catch (e) { run("UPDATE orders SET status='paid' WHERE id=?", o.id); throw e; }
  tx(() => {
    run("UPDATE orders SET status='refunded' WHERE id=?", o.id);
    if (o.order_type === 'vip') run('UPDATE users SET vip_expires_at=MAX(0,vip_expires_at-?) WHERE user_id=?', o.vip_days * 86400000, o.user_id);
  });
  log(req.user.id, 'refund ' + o.id); res.json({});
});

const TABLES = ['categories', 'vip_plans', 'skills', 'users', 'referrals', 'orders', 'settings'];
const snapshot = () => Object.fromEntries(TABLES.map(t => [t, q(`SELECT * FROM ${t}`)]));
app.get('/api/admin/backup', admin, (req, res) => res.attachment('skillcase-backup.json').json(snapshot()));
// Telegram's webview often blocks downloads, so send the backup to the admin chat
app.post('/api/admin/backup', admin, async (req, res) => {
  const f = new FormData();
  f.append('chat_id', ADMIN);
  f.append('document', new Blob([JSON.stringify(snapshot())]), `skillcase-backup-${Date.now()}.json`);
  await tg('sendDocument', f); res.json({});
});
app.post('/api/admin/restore', (req, res) => {
  const data = req.body;
  if (!TABLES.every(t => Array.isArray(data?.[t]))) fail(400, 'Backup fayli noto‘g‘ri');
  tx(() => {
    // Empty shop: replace default rows. Otherwise only add missing rows.
    if (!one('SELECT 1 FROM skills') && !one('SELECT 1 FROM orders')) db.exec('DELETE FROM categories; DELETE FROM vip_plans');
    for (const t of TABLES) for (const row of data[t]) {
      const k = cols(t).filter(c => c in row);
      if (k.length) run(`INSERT OR IGNORE INTO ${t}(${k}) VALUES(${k.map(() => '?')})`, ...k.map(c => row[c]));
    }
  });
  log(req.user.id, 'restore'); res.json({});
});
app.use((e, req, res, next) => { if (!e.status) console.error(e); res.status(e.status || 500).json({ error: e.status ? e.message : 'Xatolik yuz berdi' }); });

app.listen(PORT, async () => {
  console.log('Skill Case on port ' + PORT);
  BOT ||= await tg('getMe', {}).then(b => b.username, e => console.error(e.message));
  if (PUBLIC_URL?.startsWith('https://') && !PUBLIC_URL.includes('example'))
    await tg('setWebhook', { url: PUBLIC_URL + '/telegram/webhook', secret_token: SECRET, allowed_updates: ['message', 'pre_checkout_query'] })
      .then(() => console.log('Webhook set'), e => console.error(e.message));
});
