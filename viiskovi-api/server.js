// Live totals for the military fundraiser screen.
// Reads paid Stripe charges marked campaign=military-2026. Cash is kept in the metadata of the
// three Stripe products, so it survives restarts and no database is needed.
// Env: STRIPE_KEY (restricted: Charges read, Products write), ADMIN_PIN (6+ digits, for /cash).
import http from 'node:http';
import crypto from 'node:crypto';

const { STRIPE_KEY = '', ADMIN_PIN = '', PORT = 10000, STRIPE_BASE = 'https://api.stripe.com' } = process.env;
const ORIGIN = 'https://solchurch-ai.github.io';
const CAMPAIGN = 'military-2026';
const START = 1797542000;
const KINDS = {
  lunch: { price: 200, product: 'prod_VpQtRbaRRNcSnG' },
  snack: { price: 200, product: 'prod_VpQuH0jEUlTQ3l' },
  fuel: { price: 700, product: 'prod_VpQuRFHaTaziJa' },
};
const NAMES = Object.keys(KINDS);

async function stripe(path, body) {
  const r = await fetch(STRIPE_BASE + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: 'Bearer ' + STRIPE_KEY, ...(body && { 'Content-Type': 'application/x-www-form-urlencoded' }) },
    body: body && new URLSearchParams(body),
    signal: AbortSignal.timeout(10000),
  });
  const j = await r.json();
  if (!r.ok) throw new Error('Stripe ' + r.status + ' ' + (j.error?.code || j.error?.type || ''));
  return j;
}

let paid = new Map(), lastTs = START, lastFull = 0, cash = null, readAt = 0, reading = null;

async function readCash() {
  const c = {};
  for (const k of NAMES) c[k] = Number((await stripe('/v1/products/' + KINDS[k].product)).metadata?.cash_cents) || 0;
  cash = c;
}

async function refresh() {
  const full = Date.now() - lastFull > 5 * 60e3;       // a full pass picks up refunds
  const next = full ? new Map() : new Map(paid);
  const since = full ? START : Math.max(START, lastTs - 300);
  let after = '', ts = lastTs, page;
  do {
    page = await stripe(`/v1/charges?limit=100&created[gte]=${since}${after && '&starting_after=' + after}`);
    for (const c of page.data) {
      after = c.id;
      ts = Math.max(ts, c.created);
      if (c.metadata?.campaign !== CAMPAIGN || !KINDS[c.metadata.category]) continue;
      if (c.status === 'succeeded' && c.paid) next.set(c.id, [c.metadata.category, c.amount - (c.amount_refunded || 0), c.created]);
      else next.delete(c.id);
    }
  } while (page.has_more && page.data.length);
  if (!cash) await readCash();
  paid = next; lastTs = ts; readAt = Date.now();
  if (full) lastFull = Date.now();
}

async function totals() {
  if (Date.now() - readAt > 3000) {
    reading ||= refresh().finally(() => { reading = null; });
    try { await reading; } catch (e) { console.error(e.message); if (!readAt) throw e; }
  }
  const card = Object.fromEntries(NAMES.map(k => [k, 0]));
  for (const [k, v] of paid.values()) card[k] += v;
  const out = { cents: 0, at: readAt, kinds: {} };
  for (const k of NAMES) {
    const sum = card[k] + cash[k];
    out.cents += sum;
    out.kinds[k] = { units: Math.floor(sum / KINDS[k].price), card: card[k], cash: cash[k] };
  }
  return out;
}

// The latest single gifts, oldest first, so the screen can show each one. The key is a hash, never a Stripe id.
function gifts() {
  return [...paid].filter(([, g]) => g[1] > 0).sort((a, b) => a[1][2] - b[1][2]).slice(-200)
    .map(([id, [kind, cents]]) => [crypto.createHash('sha256').update(id).digest('hex').slice(0, 12), kind, cents]);
}

let fails = [], queue = Promise.resolve();
function pinOk(pin) {
  fails = fails.filter(t => Date.now() - t < 15 * 60e3);
  if (ADMIN_PIN.length < 6) return 'off';
  if (fails.length >= 30) return 'locked';
  const h = s => crypto.createHash('sha256').update(String(s)).digest();
  if (crypto.timingSafeEqual(h(pin), h(ADMIN_PIN))) return 'ok';
  fails.push(Date.now());
  return 'wrong';
}

async function addCash(kind, cents) {
  await readCash();
  const value = Math.max(0, cash[kind] + cents);
  await stripe('/v1/products/' + KINDS[kind].product, { 'metadata[cash_cents]': String(value) });
  cash[kind] = value;
  console.log('cash', kind, cents, '=>', value);
}

const body = req => new Promise((ok, no) => {
  let s = '';
  req.on('data', d => { s += d; if (s.length > 2000) req.destroy(); });
  req.on('end', () => { try { ok(JSON.parse(s)); } catch (e) { no(e); } });
  req.on('error', no);
});

http.createServer(async (req, res) => {
  const send = (code, data) => {
    res.writeHead(code, {
      'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': ORIGIN,
      'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST', Vary: 'Origin',
    });
    res.end(JSON.stringify(data));
  };
  try {
    const path = req.url.split('?')[0];
    if (req.method === 'OPTIONS') return send(200, {});
    if (path === '/' || path === '/healthz') return send(200, { ok: true, stripe: !!STRIPE_KEY, pin: ADMIN_PIN.length >= 6 });
    if (!STRIPE_KEY) return send(503, { error: 'no_key' });
    if (path === '/totals' && req.method === 'GET') {
      const t = await totals();
      return send(200, { cents: t.cents, at: t.at, kinds: Object.fromEntries(NAMES.map(k => [k, t.kinds[k].units])),
        sums: Object.fromEntries(NAMES.map(k => [k, t.kinds[k].card + t.kinds[k].cash])), gifts: gifts() });
    }
    if (path === '/cash' && req.method === 'POST') {
      const b = await body(req).catch(() => ({}));
      const pin = pinOk(b.pin ?? '');
      if (pin !== 'ok') return send(pin === 'locked' ? 429 : 403, { error: pin });
      if (b.kind !== undefined) {
        const cents = Math.round(Number(b.dollars) * 100);
        if (!KINDS[b.kind] || !Number.isFinite(cents) || !cents || Math.abs(cents) > 5000000) return send(400, { error: 'bad_amount' });
        const job = queue.then(() => addCash(b.kind, cents));
        queue = job.catch(() => {});
        await job;
      }
      return send(200, await totals());
    }
    send(404, { error: 'not_found' });
  } catch (e) {
    console.error(e.message);
    send(502, { error: 'stripe' });
  }
}).listen(PORT, () => console.log('listening on', PORT, 'stripe key:', !!STRIPE_KEY, 'pin:', ADMIN_PIN.length >= 6));
