require('dotenv').config();
const path = require('path');
const express = require('express');
const store = require('./store');
const paystack = require('./paystack');
const sms = require('./sms');
const llm = require('./llm');
const vapi = require('./vapi');
const auth = require('./auth');
const email = require('./email');
const crypto = require('crypto');
const { runTool } = require('./tools');
const { runAgent, runRouter } = require('./agent');
const { forSpeech } = require('./speech');
const mcp = require('./mcp');
const books = require('./books');
const media = require('./media');
const whatsapp = require('./whatsapp');
const voice = require('./voice');

const app = express();
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));

// CORS for the Vercel frontend.
app.use((req, res, next) => {
  res.set({
    'Access-Control-Allow-Origin': process.env.FRONTEND_URL || '*',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version',
    'Access-Control-Allow-Methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  });
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
if (!process.env.AWS_LAMBDA_FUNCTION_NAME) app.use(express.static(path.join(__dirname, '../public')));

const agentDeps = { llm: llm.chat, runTool, getOrder: store.getOrder };
const wrap = fn => (req, res) => fn(req, res).catch(e => {
  console.error(e);
  res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong' });
});
const httpError = (status, message) => Object.assign(new Error(message), { status });
const baseUrl = req => process.env.PUBLIC_URL || `https://${req.get('host')}`;
const kobo = naira => Math.round(Number(naira) * 100);

async function businessOr404(id) {
  const b = await store.getBusiness(id);
  if (!b) throw httpError(404, 'Business not found');
  return b;
}

const profile = (b, req) => ({
  id: b.id, name: b.name, email: b.email, phoneNumber: b.phone_number,
  voiceReady: !!b.vapi_assistant_id, emailVerified: b.email_verified, shortCode: b.short_code, authProvider: b.auth_provider, cover: media.coverOf(b),
  whatsapp: b.wa_number ? { number: b.wa_number } : null, whatsappWebhookUrl: `${baseUrl(req)}/whatsapp/twilio/${b.id}`,
  sharedNumber: process.env.SHARED_PHONE_NUMBER || null,
  payout: b.bank_code ? { bankName: b.bank_name, accountName: b.account_name, accountLast4: String(b.account_number).slice(-4) } : null,
});

// ---------- Email verification ----------
const VERIFY_TTL_MS = 24 * 3600 * 1000;
async function sendVerify(b, req) {
  const token = crypto.randomBytes(32).toString('base64url');
  await store.updateBusiness(b.id, { verify_token_hash: sha256(token), verify_sent_at: new Date() });
  const origin = process.env.FRONTEND_URL || req.get('origin') || baseUrl(req);
  await email.sendVerification(b.email, b.name, `${origin}/verify.html?token=${token}`);
}
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');

app.get('/health', (_req, res) => res.json({ ok: true }));

// ---------- Auth ----------
app.post('/api/auth/signup', wrap(async (req, res) => {
  const { name, email, password } = req.body || {};
  if (!name?.trim() || !/^\S+@\S+\.\S+$/.test(email || '') || String(password || '').length < 8) {
    throw httpError(400, 'Business name, valid email and a password of 8+ characters are required');
  }
  const existing = await store.getBusinessByEmail(email);
  if (existing) throw httpError(409, existing.auth_provider === 'google' ? 'This email signs in with Google. Use "Continue with Google" instead.' : 'An account with this email already exists. Log in instead.');
  const b = await store.createBusiness({ name: name.trim(), email, passwordHash: auth.hashPassword(password) });
  try {
    await store.updateBusiness(b.id, { vapi_assistant_id: await vapi.syncAssistant(b, baseUrl(req)) });
  } catch (e) { console.error('assistant create failed', e.message); }
  try { await sendVerify(b, req); } catch (e) { console.error('verification email failed', e.message); }
  res.json({ verifyRequired: true, email: b.email });
}));

app.post('/api/auth/login', wrap(async (req, res) => {
  const { email, password } = req.body || {};
  const b = await store.getBusinessByEmail(email || '');
  if (b?.auth_provider === 'google') throw httpError(400, 'This email signs in with Google. Use "Continue with Google" instead.');
  if (!b || !auth.checkPassword(String(password || ''), b.password_hash)) throw httpError(401, 'Wrong email or password');
  if (!b.email_verified) return res.status(403).json({ error: 'Please verify your email first. Check your inbox.', verifyRequired: true });
  res.json({ token: auth.signToken({ bid: b.id }) });
}));

app.post('/api/auth/verify', wrap(async (req, res) => {
  const token = String(req.body?.token || '');
  const b = token && await store.getBusinessByVerifyHash(sha256(token));
  if (!b || Date.now() - new Date(b.verify_sent_at).getTime() > VERIFY_TTL_MS) throw httpError(400, 'This link is invalid or has expired. Request a new one.');
  await store.updateBusiness(b.id, { email_verified: true, verify_token_hash: null });
  await email.sendWelcome(b);
  res.json({ token: auth.signToken({ bid: b.id }) });
}));

// Always answers OK so it can't be used to discover which emails have accounts.
app.post('/api/auth/resend-verification', wrap(async (req, res) => {
  const b = await store.getBusinessByEmail(String(req.body?.email || ''));
  if (b && !b.email_verified && (!b.verify_sent_at || Date.now() - new Date(b.verify_sent_at).getTime() > 60000)) {
    try { await sendVerify(b, req); } catch (e) { console.error('verification email failed', e.message); }
  }
  res.json({ ok: true });
}));

// ---------- Google sign-in ----------
app.get('/api/auth/config', (_req, res) => res.json({ googleClientId: process.env.GOOGLE_CLIENT_ID || null }));

app.post('/api/auth/google', wrap(async (req, res) => {
  const { credential, businessName } = req.body || {};
  if (!process.env.GOOGLE_CLIENT_ID) throw httpError(400, 'Google sign-in is not set up');
  // Google verifies the ID token's signature for us; we check it was issued to our app.
  const r = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(String(credential || '')));
  const g = await r.json().catch(() => ({}));
  if (!r.ok || g.aud !== process.env.GOOGLE_CLIENT_ID || !['accounts.google.com', 'https://accounts.google.com'].includes(g.iss)
      || String(g.email_verified) !== 'true' || Number(g.exp) * 1000 < Date.now()) throw httpError(401, 'Google sign-in failed. Please try again.');
  let b = await store.getBusinessByEmail(g.email);
  if (b && b.auth_provider !== 'google') throw httpError(409, 'This email is registered with a password. Log in with your email and password instead.');
  let created = false;
  if (!b) {
    const name = String(businessName || '').trim() || `${g.given_name || g.name || 'My'}'s Business`;
    b = await store.createBusiness({ name, email: g.email, passwordHash: auth.hashPassword(crypto.randomBytes(24).toString('hex')) });
    await store.updateBusiness(b.id, { email_verified: true, auth_provider: 'google' });
    try { await store.updateBusiness(b.id, { vapi_assistant_id: await vapi.syncAssistant(b, baseUrl(req)) }); } catch (e) { console.error('assistant create failed', e.message); }
    await email.sendWelcome(b);
    created = true;
  } else if (!b.email_verified) {
    await store.updateBusiness(b.id, { email_verified: true }); // Google has verified this email
  }
  res.json({ token: auth.signToken({ bid: b.id }), created });
}));

// ---------- Password reset ----------
const RESET_TTL_MS = 3600 * 1000;
const strongEnough = p => String(p || '').length >= 8;

// Always answers OK so it can't be used to discover which emails have accounts.
app.post('/api/auth/forgot', wrap(async (req, res) => {
  const b = await store.getBusinessByEmail(String(req.body?.email || ''));
  if (b && b.auth_provider !== 'google' && (!b.reset_sent_at || Date.now() - new Date(b.reset_sent_at).getTime() > 60000)) {
    const token = crypto.randomBytes(32).toString('base64url');
    await store.updateBusiness(b.id, { reset_token_hash: sha256(token), reset_sent_at: new Date() });
    const origin = process.env.FRONTEND_URL || req.get('origin') || baseUrl(req);
    try { await email.sendPasswordReset(b.email, b.name, `${origin}/reset.html?token=${token}`); } catch (e) { console.error('reset email failed', e.message); }
  }
  res.json({ ok: true });
}));

app.post('/api/auth/reset', wrap(async (req, res) => {
  const { token, password } = req.body || {};
  if (!strongEnough(password)) throw httpError(400, 'Password must be at least 8 characters');
  const b = token && await store.getBusinessByResetHash(sha256(String(token)));
  if (!b || Date.now() - new Date(b.reset_sent_at).getTime() > RESET_TTL_MS) throw httpError(400, 'This reset link is invalid or has expired. Request a new one.');
  // Clicking an emailed link also proves the email address.
  await store.updateBusiness(b.id, { password_hash: auth.hashPassword(password), reset_token_hash: null, email_verified: true });
  await email.sendPasswordChanged(b);
  res.json({ token: auth.signToken({ bid: b.id }) });
}));

app.get('/api/banks', wrap(async (_req, res) => res.json(await paystack.listBanks())));

// ---------- Business (logged in) ----------
const me = express.Router();
me.use(auth.requireAuth);

me.get('/', wrap(async (req, res) => res.json(profile(await businessOr404(req.businessId), req))));

me.patch('/', wrap(async (req, res) => {
  const { name } = req.body || {};
  const fields = {};
  if (name?.trim()) fields.name = name.trim();
  await store.updateBusiness(req.businessId, fields);
  const b = await businessOr404(req.businessId);
  if (fields.name) await vapi.syncAssistant(b, baseUrl(req)).catch(e => console.error(e.message));
  res.json(profile(b, req));
}));

// Payout bank account: verified with Paystack, then saved as this business's subaccount.
me.post('/payout', wrap(async (req, res) => {
  const { bankCode, accountNumber } = req.body || {};
  if (!/^\d{10}$/.test(String(accountNumber || ''))) throw httpError(400, 'Account number must be 10 digits');
  const bank = (await paystack.listBanks()).find(x => x.code === bankCode);
  if (!bank) throw httpError(400, 'Choose your bank');
  let b = await businessOr404(req.businessId);
  try {
    const { account_name } = await paystack.resolveAccount(accountNumber, bankCode);
    const code = await paystack.saveSubaccount(b.paystack_subaccount, { businessName: b.name, bankCode, accountNumber });
    await store.updateBusiness(b.id, { bank_code: bankCode, bank_name: bank.name, account_number: accountNumber, account_name, paystack_subaccount: code });
  } catch (e) {
    if (!e.paystack) throw e;
    // Paystack test mode allows only 3 real bank checks a day. In test mode, save the details unverified so testing can continue.
    if (!String(process.env.PAYSTACK_SECRET_KEY).startsWith('sk_test_')) throw httpError(400, `Couldn't verify that account: ${e.message}`);
    await store.updateBusiness(b.id, { bank_code: bankCode, bank_name: bank.name, account_number: accountNumber, account_name: 'Test mode (not verified)' });
  }
  const updated = await businessOr404(b.id);
  await email.sendPayoutUpdated(updated);
  res.json(profile(updated, req));
}));

me.post('/voice/sync',wrap(async (req, res) => {
  const b = await businessOr404(req.businessId);
  try { await store.updateBusiness(b.id, { vapi_assistant_id: await vapi.syncAssistant(b, baseUrl(req)) }); }
  catch (e) { throw httpError(502, e.message); }
  res.json(profile(await businessOr404(b.id), req));
}));

me.post('/phone-number', wrap(async (req, res) => {
  let b = await businessOr404(req.businessId);
  if (b.vapi_phone_number_id) throw httpError(409, 'This business already has a phone number');
  try {
    if (!b.vapi_assistant_id) {
      await store.updateBusiness(b.id, { vapi_assistant_id: await vapi.syncAssistant(b, baseUrl(req)) });
      b = await businessOr404(b.id);
    }
    const { id, number } = await vapi.provisionNumber(b, req.body || {});
    await store.updateBusiness(b.id, { vapi_phone_number_id: id, phone_number: number });
  } catch (e) { throw httpError(502, e.message); }
  res.json(profile(await businessOr404(b.id), req));
}));

me.post('/password', wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body || {};
  const b = await businessOr404(req.businessId);
  if (b.auth_provider === 'google') throw httpError(400, 'Your account signs in with Google, so there is no Orderly password to change.');
  if (!auth.checkPassword(String(currentPassword || ''), b.password_hash)) throw httpError(400, 'Your current password is wrong');
  if (!strongEnough(newPassword)) throw httpError(400, 'New password must be at least 8 characters');
  await store.updateBusiness(b.id, { password_hash: auth.hashPassword(newPassword) });
  await email.sendPasswordChanged(b);
  res.json({ ok: true });
}));

// MCP: create (or rotate) this business's API key. Shown once; only its hash is stored.
me.post('/mcp-key', wrap(async (req, res) => {
  const key = 'ord_' + crypto.randomBytes(24).toString('base64url');
  await store.updateBusiness(req.businessId, { mcp_key_hash: sha256(key) });
  res.json({ key, url: `${baseUrl(req)}/mcp` });
}));

// ---------- Bookings, money, receipts ----------
me.get('/bookings', wrap(async (req, res) => res.json(await books.listBookings(req.businessId, req.query))));
me.post('/bookings', wrap(async (req, res) => res.json(await books.addBooking(req.businessId, req.body || {}))));
me.patch('/bookings/:id', wrap(async (req, res) => res.json(await books.updateBooking(req.businessId, +req.params.id, req.body || {}))));
me.delete('/bookings/:id', wrap(async (req, res) => { await books.deleteBooking(req.businessId, +req.params.id); res.json({ ok: true }); }));
me.get('/transactions', wrap(async (req, res) => res.json(await books.listTransactions(req.businessId, Math.min(+req.query.days || 30, 366)))));
me.post('/transactions', wrap(async (req, res) => res.json(await books.addTransaction(req.businessId, req.body || {}))));
me.delete('/transactions/:id', wrap(async (req, res) => { await books.deleteTransaction(req.businessId, +req.params.id); res.json({ ok: true }); }));
me.get('/accounting', wrap(async (req, res) => res.json(await books.accounting(req.businessId, Math.min(Math.max(+req.query.days || 30, 1), 366)))));
me.get('/orders/:id/receipt', wrap(async (req, res) => {
  const { rows: [o] } = await store.pool.query('SELECT status FROM orders WHERE id=$1 AND business_id=$2', [+req.params.id, req.businessId]);
  if (!o) throw httpError(404, 'Order not found');
  if (o.status !== 'paid') throw httpError(400, 'Receipts are only available for paid orders');
  const origin = process.env.FRONTEND_URL || req.get('origin') || baseUrl(req);
  res.json({ url: `${origin}/receipt.html?r=${books.receiptToken(+req.params.id)}` });
}));

// ---------- Showcase media ----------
// Cover photo/video for the customer page (separate from the Showcase gallery).
me.post('/cover', wrap(async (req, res) => {
  const key = String(req.body?.key || '');
  if (!key.startsWith(`media/${req.businessId}/cover-`)) throw httpError(400, 'Invalid upload');
  const b = await businessOr404(req.businessId);
  await store.updateBusiness(b.id, { cover_key: key });
  if (b.cover_key && b.cover_key !== key) await media.deleteKey(b.cover_key);
  res.json(profile(await businessOr404(b.id), req));
}));
me.delete('/cover', wrap(async (req, res) => {
  const b = await businessOr404(req.businessId);
  await store.updateBusiness(b.id, { cover_key: null }); await media.deleteKey(b.cover_key);
  res.json(profile(await businessOr404(b.id), req));
}));
// WhatsApp assistant (business's own Twilio account)
me.post('/whatsapp', wrap(async (req, res) => {
  const r = await whatsapp.connect(req.businessId, req.body || {}, `${baseUrl(req)}/whatsapp/twilio/${req.businessId}`);
  res.json({ ...profile(await businessOr404(req.businessId), req), autoConfigured: r.autoConfigured });
}));
me.delete('/whatsapp', wrap(async (req, res) => { await whatsapp.disconnect(req.businessId); res.json(profile(await businessOr404(req.businessId), req)); }));

me.get('/media', wrap(async (req, res) => res.json(await media.list(req.businessId))));
me.post('/media/upload-url', wrap(async (req, res) => res.json(await media.uploadUrl(req.businessId, req.body || {}))));
me.post('/media', wrap(async (req, res) => res.json(await media.register(req.businessId, req.body || {}))));
me.patch('/media/:id', wrap(async (req, res) => res.json(await media.update(req.businessId, +req.params.id, req.body || {}))));
me.delete('/media/:id', wrap(async (req, res) => { await media.remove(req.businessId, +req.params.id); res.json({ ok: true }); }));

me.get('/orders', wrap(async (req, res) => { await reconcile(req.businessId); res.json(await store.listOrders(req.businessId)); }));
me.patch('/orders/:id', wrap(async (req, res) => {
  try { await store.setFulfilment(req.businessId, +req.params.id, req.body?.fulfilment); }
  catch (e) { throw httpError(400, e.message); }
  res.json({ ok: true });
}));
me.get('/transcripts', wrap(async (req, res) => res.json(await store.listTranscripts(req.businessId))));
// Keep the voice assistant's listening vocabulary in sync with the menu.
async function resyncVoice(bid, req) {
  try { const b = await store.getBusiness(bid); if (b?.vapi_assistant_id) await vapi.syncAssistant(b, baseUrl(req), (await store.getMenu(bid)).map(m => m.name)); }
  catch (e) { console.error('voice resync', e.message); }
}

me.get('/menu', wrap(async (req, res) => res.json(await store.getMenu(req.businessId))));
me.post('/menu', wrap(async (req, res) => {
  const { name, aliases, priceNaira } = req.body || {};
  try {
    await store.addMenuItem(req.businessId, {
      name, priceKobo: kobo(priceNaira), aliases: String(aliases || '').split(',').map(s => s.trim()).filter(Boolean),
    });
  } catch (e) { throw httpError(400, e.code === '23505' ? 'That item already exists' : e.message); }
  await resyncVoice(req.businessId, req);
  res.json({ ok: true });
}));
me.patch('/menu/:id', wrap(async (req, res) => {
  const { name, aliases, priceNaira, available } = req.body || {};
  try {
    await store.updateMenuItem(req.businessId, +req.params.id, {
      name, available, priceKobo: priceNaira !== undefined ? kobo(priceNaira) : undefined,
      aliases: aliases === undefined ? undefined : String(aliases).split(',').map(s => s.trim()).filter(Boolean),
    });
  } catch (e) { throw httpError(400, e.code === '23505' ? 'Another item already has that name' : e.message); }
  await resyncVoice(req.businessId, req);
  res.json({ ok: true });
}));
me.delete('/menu/:id', wrap(async (req, res) => { await store.deleteMenuItem(req.businessId, +req.params.id); await resyncVoice(req.businessId, req); res.json({ ok: true }); }));
app.use('/api/me', me);

// ---------- MCP server (Streamable HTTP, stateless) ----------
app.get('/mcp', (_req, res) => res.set('Allow', 'POST').status(405).json({ error: 'Use POST (MCP Streamable HTTP)' }));
app.post('/mcp', wrap(async (req, res) => {
  const key = (req.get('authorization') || '').replace(/^Bearer[ \t]+/i, '') || String(req.query.key || '');
  const b = key && await store.getBusinessByMcpHash(sha256(key));
  if (!b) return res.status(401).set('WWW-Authenticate', 'Bearer').json({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Invalid or missing Orderly API key' } });
  const body = req.body;
  if (Array.isArray(body)) {
    const out = (await Promise.all(body.map(m => mcp.handle(b, m)))).filter(Boolean);
    return out.length ? res.json(out) : res.status(202).end();
  }
  const out = await mcp.handle(b, body);
  return out ? res.json(out) : res.status(202).end();
}));

app.get('/api/receipts/:token', wrap(async (req, res) => {
  const r = await books.receipt(req.params.token);
  if (!r) throw httpError(404, 'Receipt not found');
  res.json(r);
}));

// Incoming WhatsApp message from Twilio -> AI agent -> TwiML reply (same agent, menu, orders and Paystack flow).
app.post('/whatsapp/twilio/:businessId', wrap(async (req, res) => {
  const b = await store.getBusiness(req.params.businessId);
  const token = b && auth.decrypt(b.wa_token_enc);
  if (!token) return res.sendStatus(404);
  const url = `${baseUrl(req)}/whatsapp/twilio/${b.id}`;
  if (!whatsapp.validSignature(token, url, req.body || {}, req.get('x-twilio-signature'))) return res.sendStatus(403);
  const from = String(req.body.From || '').replace(/^whatsapp:/, ''), text = String(req.body.Body || '').trim();
  res.type('text/xml');
  if (!text) return res.send(whatsapp.twiml("Hi! 👋 Please type your order or question and we'll help you right away."));
  const callId = await whatsapp.conversationId(b.id, from);
  const { rows: [t] } = await store.pool.query('SELECT messages FROM transcripts WHERE call_id=$1', [callId]);
  const history = [...(t?.messages || []).filter(m => m.role === 'user' || m.role === 'assistant').slice(-20), { role: 'user', content: text }];
  let reply;
  try { ({ reply } = await runAgent(history, { businessId: b.id, business: b, callId, phone: from, channel: 'web' }, agentDeps)); }
  catch (e) { console.error('whatsapp agent', e); reply = 'Sorry, something went wrong on our side. Please send that again.'; }
  reply = reply.replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, '$1: $2');
  const all = [...history, { role: 'assistant', content: reply }];
  await store.saveTranscript({ businessId: b.id, callId, phone: from, messages: all,
    transcript: all.map(m => `${m.role === 'user' ? 'Customer' : 'Orderly'}: ${m.content}`).join('\n'), endedReason: 'whatsapp' });
  res.send(whatsapp.twiml(reply));
}));

// ---------- Public ordering page ----------
app.get('/api/public/:businessId', wrap(async (req, res) => {
  const b = await businessOr404(req.params.businessId);
  res.json({
    name: b.name, phoneNumber: b.phone_number,
    voice: voice.enabled(), voiceWarm: voice.enabled() ? process.env.VOICE_URL + '/warm' : null, vapiPublicKey: process.env.VAPI_PUBLIC_KEY || null, vapiAssistantId: b.vapi_assistant_id,
    menu: (await store.getMenu(b.id)).filter(m => m.available),
    media: await media.list(b.id, true), cover: media.coverOf(b), whatsapp: b.wa_number || null,
  });
}));

app.post('/api/chat', wrap(async (req, res) => {
  const { businessId, sessionId, phone, messages } = req.body || {};
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(sessionId || '') || !Array.isArray(messages) || messages.length > 60) throw httpError(400, 'Bad request');
  const business = await businessOr404(businessId);
  const callId = `web_${business.id}_${sessionId}`; // scoped per business: a reused session id can't read another shop's order
  const ctx = { businessId: business.id, business, callId, phone, channel: 'web' };
  const { reply, steps } = await runAgent(messages, ctx, agentDeps);
  const all = [...messages, { role: 'assistant', content: reply }];
  await store.saveTranscript({
    businessId: business.id, callId, phone, messages: all,
    transcript: all.filter(m => m.role !== 'system').map(m => `${m.role === 'user' ? 'Customer' : 'Orderly'}: ${m.content}`).join('\n'),
  });
  res.json({ reply, steps, order: await store.getOrder(callId) });
}));

// ---------- Voice: our own pipeline (Deepgram STT in browser, agent here, ElevenLabs TTS) ----------
// Warm, time-aware opener that invites the caller to talk; mentions one real item from the menu.
async function warmGreeting(b) {
  const h = +new Date().toLocaleString('en-GB', { timeZone: 'Africa/Lagos', hour: '2-digit', hour12: false });
  const part = h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
  const items = (await store.getMenu(b.id)).filter(m => m.available);
  const pick = items[Math.floor(Math.random() * items.length)];
  const tease = pick ? [` Our ${pick.name} is a favourite today.`, ` You'll love our ${pick.name}.`, ''][Math.floor(Math.random() * 3)] : '';
  const open = [
    `${part}, and welcome to ${b.name}! I'm so happy you called.${tease} What can I get for you today?`,
    `${part}! You've reached ${b.name}, and you're in good hands.${tease} Tell me, what are you in the mood for?`,
    `${part}, thank you for calling ${b.name}! It's lovely to hear from you.${tease} How can I make your day sweeter?`,
  ];
  return forSpeech(open[Math.floor(Math.random() * open.length)]);
}

// Browser asks for a call: we hand back the voice server URL and a 2-minute signed pass.
app.post('/api/voice/pass', wrap(async (req, res) => {
  if (!voice.enabled()) throw httpError(503, 'Voice is not set up');
  const business = await businessOr404(req.body?.businessId);
  const sid = crypto.randomBytes(12).toString('hex');
  const terms = [business.name, ...(await store.getMenu(business.id)).filter(m => m.available).map(m => m.name)];
  res.json({ url: process.env.VOICE_URL.replace(/^http/, 'ws') + '/ws', pass: voice.callPass(business.id, sid, terms), sessionId: sid });
}));

// The voice server's brain: same agent + Postgres order state as chat and WhatsApp.
app.post('/api/voice/brain', wrap(async (req, res) => {
  if (!voice.fromVoiceServer(req)) return res.sendStatus(401);
  const { businessId, sessionId, messages = [], greet } = req.body || {};
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(sessionId || '') || !Array.isArray(messages) || messages.length > 120) throw httpError(400, 'Bad request');
  const business = await businessOr404(businessId);
  const callId = `web_${business.id}_${sessionId}`;
  let reply;
  if (greet) reply = await warmGreeting(business);
  else {
    reply = forSpeech((await runAgent(messages, { businessId: business.id, business, callId, channel: 'voice' }, agentDeps)).reply);
    const all = [...messages, { role: 'assistant', content: reply }];
    await store.saveTranscript({ businessId: business.id, callId, messages: all,
      transcript: all.map(m => `${m.role === 'user' ? 'Customer' : 'Orderly'}: ${m.content}`).join('\n') });
  }
  res.json({ reply, order: await store.getOrder(callId) });
}));

app.get('/api/order/:callId', wrap(async (req, res) => res.json(await store.getOrderView(req.params.callId))));

// ---------- Voice: Vapi custom LLM (OpenAI-compatible) ----------
// Secret + business id are path segments because Vapi appends /chat/completions to the configured URL.
app.post('/llm/:key/:businessId/chat/completions', wrap(async (req, res) => {
  if (req.params.key !== process.env.VAPI_SECRET) return res.sendStatus(401);
  const { messages = [], call = {} } = req.body;
  const callId = call.id || `unknown_${Date.now()}`;
  const base = { callId, phone: call.customer?.number, channel: 'phone' };

  let reply;
  try {
    // "shared" = the one phone number all businesses share; route the call once we know which business.
    const routed = req.params.businessId === 'shared' ? await store.getRoute(callId) : req.params.businessId;
    if (routed) {
      const business = await businessOr404(routed);
      ({ reply } = await runAgent(messages, { ...base, businessId: business.id, business }, agentDeps));
    } else {
      ({ reply } = await runRouter(messages, base, {
        llm: llm.chat, findBusinesses: store.findBusinesses,
        connect: async found => {
          await store.setRoute(callId, found.id);
          const business = await store.getBusiness(found.id);
          const r = await runAgent(messages, { ...base, businessId: business.id, business }, agentDeps);
          return { reply: `You're through to ${business.name}. ${r.reply}` };
        },
      }));
    }
  } catch (e) { console.error('agent error', e); reply = 'Sorry, I had a small problem. Could you say that again?'; }

  reply = forSpeech(reply); // amounts in words, no links/markdown for the phone voice
  const id = `chatcmpl-${Date.now()}`;
  const created = Math.floor(Date.now() / 1000);
  if (req.body.stream === false) {
    return res.json({ id, object: 'chat.completion', created, model: 'orderly', choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }] });
  }
  const chunk = c => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created, model: 'orderly', choices: [{ index: 0, ...c }] })}\n\n`;
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  res.send(chunk({ delta: { role: 'assistant', content: reply } }) + chunk({ delta: {}, finish_reason: 'stop' }) + 'data: [DONE]\n\n');
}));

// End-of-call report -> transcripts for QA.
app.post('/vapi/:businessId', wrap(async (req, res) => {
  if (req.get('x-vapi-secret') !== process.env.VAPI_SECRET) return res.sendStatus(401);
  const msg = req.body?.message || {};
  const bid = req.params.businessId === 'shared' ? await store.getRoute(msg.call?.id || '') : req.params.businessId;
  if (!bid) return res.json({}); // caller hung up before choosing a business
  const b = await businessOr404(bid);
  if (msg.type === 'end-of-call-report' && msg.call?.id) {
    await store.saveTranscript({
      businessId: b.id, callId: msg.call.id, phone: msg.call.customer?.number,
      transcript: msg.artifact?.transcript ?? msg.transcript, messages: msg.artifact?.messages ?? msg.messages,
      recordingUrl: msg.artifact?.recordingUrl ?? msg.recordingUrl, endedReason: msg.endedReason,
    });
  }
  res.json({});
}));

// ---------- Payments: each business sets this URL as the webhook in its own Paystack dashboard ----------
// Work is done before responding because Lambda freezes once the response is sent.
// Confirms a payment with Paystack and marks the order paid. Idempotent: safe to call many times.
async function confirmPayment(reference) {
  const tx = await paystack.verify(reference);
  if (tx.status !== 'success') return { status: tx.status };
  let r;
  try {
    r = await store.mutate({ paymentRef: tx.reference }, { type: 'payment_success', reference: tx.reference, amountKobo: tx.amount });
  } catch (e) { if (e.message === 'Unknown payment reference') return { status: 'unknown' }; throw e; }
  if (r.ok) {
    const b = await store.getBusiness((await store.pool.query('SELECT business_id FROM orders WHERE id=$1', [r.orderId])).rows[0].business_id);
    if (r.phone) await sms.send(r.phone, `${b.name}: payment received. Order #${r.orderId} is being prepared. Thank you!`).catch(console.error);
    await email.sendPaymentReceived(b, r.orderId, r.order, r.phone);
  }
  return { status: r.order.status === 'paid' ? 'paid' : 'success', orderId: r.orderId };
}

// Optional Paystack webhook (one URL per Paystack business). Payments are also confirmed without it, below.
app.post(['/paystack/webhook', '/paystack/webhook/:businessId'], wrap(async (req, res) => {
  if (!paystack.validSignature(req.rawBody, req.get('x-paystack-signature'))) return res.sendStatus(401);
  if (req.body?.event === 'charge.success') await confirmPayment(req.body.data.reference);
  res.sendStatus(200);
}));

// Paystack redirects the customer to paid.html?reference=..., which calls this.
app.post('/api/payments/verify', wrap(async (req, res) => {
  const reference = String(req.body?.reference || '');
  if (!/^[A-Za-z0-9_-]{6,100}$/.test(reference)) throw httpError(400, 'Missing payment reference');
  try { res.json(await confirmPayment(reference)); } catch (e) { throw httpError(502, 'Could not check the payment with Paystack yet. Please refresh in a moment.'); }
}));

// Safety net: when the dashboard loads orders, re-check unpaid ones with Paystack (each at most every 30s).
const lastChecked = new Map();
async function reconcile(businessId) {
  const { rows } = await store.pool.query(
    `SELECT payment_ref FROM orders WHERE business_id=$1 AND status='awaiting_payment' AND payment_ref IS NOT NULL
     AND updated_at > now() - interval '2 days' ORDER BY updated_at DESC LIMIT 5`, [businessId]);
  await Promise.all(rows.filter(o => Date.now() - (lastChecked.get(o.payment_ref) || 0) > 30000).map(o => {
    lastChecked.set(o.payment_ref, Date.now());
    return confirmPayment(o.payment_ref).catch(e => console.error('reconcile', e.message));
  }));
}

const port = process.env.PORT || 3000;
if (require.main === module) app.listen(port, () => console.log(`Orderly on http://localhost:${port}`));
module.exports = app;
