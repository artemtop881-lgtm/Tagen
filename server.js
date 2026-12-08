const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const CHANNEL_USERNAME = 'tagenup';
const CHANNEL_TASK_REWARD = 25;
const RECEIVER_USERNAME = 'Twilikst';
const RECEIVER_ID = '8685882137';

// Кошелёк для приёма TON и USDT (TON Jetton)
const TON_WALLET = (process.env.TON_WALLET || 'UQAx0T-_BVASaSO38D9p067eFHm4Qlo_Mg2d7s3eDdabVgPU').trim();
const USDT_JETTON_MASTER = (process.env.USDT_JETTON_MASTER || 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs').trim();
const TON_TO_STARS = Number(process.env.TON_TO_STARS || 200);
const USDT_TO_STARS = Number(process.env.USDT_TO_STARS || 50);
const TONCENTER_API_KEY = (process.env.TONCENTER_API_KEY || '').trim();
const TONAPI_KEY = (process.env.TONAPI_KEY || '').trim();

const DEFAULT_ADMINS = ['8685882137', '7202265359'];
const ENV_ADMINS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const ADMIN_IDS = [...new Set([...DEFAULT_ADMINS, ...ENV_ADMINS])];

const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_GAMES_DIR = path.join(PUBLIC_DIR, 'games');
const ROOT_GAMES_DIR = path.join(__dirname, 'games');
if (!fs.existsSync(PUBLIC_GAMES_DIR)) fs.mkdirSync(PUBLIC_GAMES_DIR, { recursive: true });
if (!fs.existsSync(ROOT_GAMES_DIR)) fs.mkdirSync(ROOT_GAMES_DIR, { recursive: true });

app.use(express.json({ limit: '256kb' }));

function verifyInitData(raw) {
  if (!raw || !BOT_TOKEN) return null;
  try {
    const params = new URLSearchParams(raw);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dataCheck = [...params.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .sort()
      .join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
    if (calc.length !== hash.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
    const authDate = Number(params.get('auth_date') || 0);
    if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
    const u = JSON.parse(params.get('user') || '{}');
    return u && u.id ? u : null;
  } catch (e) {
    return null;
  }
}

app.use('/api', (req, res, next) => {
  if (req.method !== 'POST') return next();
  if (!BOT_TOKEN) {
    if (process.env.NODE_ENV === 'production') {
      return res.status(500).json({ ok: false, error: 'BOT_TOKEN не настроен' });
    }
    return next();
  }
  const tgUser = verifyInitData(req.get('x-tg-init'));
  if (!tgUser) return res.status(401).json({ ok: false, error: 'Откройте игру из Telegram' });
  const id = String(tgUser.id);
  req.tgUser = tgUser;
  req.body = req.body || {};
  req.body.userId = id;
  req.body.adminId = id;
  req.body.id = id;
  if (tgUser.username) req.body.username = tgUser.username;
  if (tgUser.first_name) req.body.first_name = tgUser.first_name;
  if (tgUser.photo_url) req.body.photo_url = tgUser.photo_url;
  next();
});

app.use('/games', express.static(PUBLIC_GAMES_DIR));
app.use('/games', express.static(ROOT_GAMES_DIR));
app.use(express.static(PUBLIC_DIR));

let db = {
  users: {},
  withdrawals: [],
  giftTransfers: [],
  cryptoDeposits: [],
  processedTxHashes: {},
  promos: {},
  liveFeed: [],
  news: [
    {
      id: 'init-1',
      text: 'TagUP обновлён: автопроверка TON и USDT, Telegram Stars, кейсы, апгрейд, рулетка, Plinko, Самолёт и Банк.',
      photo: '',
      createdAt: Date.now()
    }
  ],
  fair: {}
};

async function tgApi(method, body = {}) {
  if (!BOT_TOKEN) return { ok: false, error: 'BOT_TOKEN не задан' };
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

function snapshotDB() {
  return {
    users: db.users,
    withdrawals: db.withdrawals,
    giftTransfers: db.giftTransfers,
    cryptoDeposits: db.cryptoDeposits,
    processedTxHashes: db.processedTxHashes,
    promos: db.promos,
    news: db.news,
    fair: db.fair || {}
  };
}

function applyLoaded(loaded) {
  if (!loaded || typeof loaded !== 'object') return;
  if (loaded.users && typeof loaded.users === 'object') db.users = loaded.users;
  if (Array.isArray(loaded.withdrawals)) db.withdrawals = loaded.withdrawals;
  if (Array.isArray(loaded.giftTransfers)) db.giftTransfers = loaded.giftTransfers;
  if (Array.isArray(loaded.cryptoDeposits)) db.cryptoDeposits = loaded.cryptoDeposits;
  if (loaded.processedTxHashes && typeof loaded.processedTxHashes === 'object') db.processedTxHashes = loaded.processedTxHashes;
  if (loaded.promos && typeof loaded.promos === 'object') db.promos = loaded.promos;
  if (Array.isArray(loaded.news) && loaded.news.length) db.news = loaded.news;
  if (loaded.fair && typeof loaded.fair === 'object') db.fair = loaded.fair;
}

const persistence = require('./storage.js')({
  getSnapshot: snapshotDB,
  applyLoaded,
  tgApi,
  botToken: BOT_TOKEN,
  adminIds: ADMIN_IDS,
  databaseUrl: process.env.DATABASE_URL || '',
  dataDir: process.env.DATA_DIR || '',
  fallbackDir: __dirname
});

function saveDB() {
  persistence.saveDB();
}

app.use((req, res, next) => {
  if (persistence.isReady()) return next();
  if (req.path.startsWith('/api') || req.path.startsWith('/telegram-webhook')) {
    res.set('Retry-After', '3');
    return res.status(503).json({ ok: false, error: 'База запускается, повторите через пару секунд' });
  }
  next();
});

function isAdminUser(uid) {
  return ADMIN_IDS.includes(String(uid || ''));
}

function ensureUser(uid, profile = {}) {
  const id = String(uid || 'guest');
  if (!db.users[id]) {
    db.users[id] = {
      id,
      first_name: profile.first_name || 'Игрок',
      username: profile.username || '',
      photo_url: profile.photo_url || '',
      balance: 100,
      inventory: [],
      totalWon: 0,
      gamesPlayed: 0,
      lastDaily: 0,
      channelTaskClaimed: false,
      depositMemo: `TAGUP-${id}`,
      banned: false,
      banReason: '',
      createdAt: Date.now()
    };
  }
  const u = db.users[id];
  if (profile.first_name) u.first_name = profile.first_name;
  if (profile.username) u.username = profile.username;
  if (profile.photo_url) u.photo_url = profile.photo_url;
  if (!Array.isArray(u.inventory)) u.inventory = [];
  if (!u.depositMemo) u.depositMemo = `TAGUP-${id}`;
  return u;
}

function normalizeComment(s) {
  return String(s || '').trim().toUpperCase();
}

function pushLive(item) {
  db.liveFeed = db.liveFeed || [];
  db.liveFeed.unshift({ ...item, ts: Date.now() });
  if (db.liveFeed.length > 40) db.liveFeed.length = 40;
}

function fairRoll(userId, gameKey) {
  db.fair = db.fair || {};
  if (!db.fair[userId]) {
    db.fair[userId] = { serverSeed: crypto.randomBytes(16).toString('hex'), nonce: 0 };
  }
  db.fair[userId].nonce += 1;
  const { serverSeed, nonce } = db.fair[userId];
  const h = crypto.createHmac('sha256', serverSeed).update(`${gameKey}:${nonce}`).digest('hex');
  const val = parseInt(h.slice(0, 8), 16) / 0xffffffff;
  return { val, hash: h, nonce };
}

async function fetchIncomingTonPayments() {
  const params = new URLSearchParams({ address: TON_WALLET, limit: '35', archival: 'true' });
  if (TONCENTER_API_KEY) params.set('api_key', TONCENTER_API_KEY);
  const res = await fetch(`https://toncenter.com/api/v2/getTransactions?${params.toString()}`);
  const data = await res.json();
  if (!data.ok || !Array.isArray(data.result)) throw new Error(data.error || 'TON API недоступен');
  const out = [];
  for (const tx of data.result) {
    const inMsg = tx.in_msg;
    if (!inMsg || !inMsg.value) continue;
    const nano = BigInt(inMsg.value);
    if (nano <= 0n) continue;
    let comment = typeof inMsg.message === 'string' ? inMsg.message.trim() : '';
    if (!comment && inMsg.msg_data && typeof inMsg.msg_data.text === 'string') {
      try { comment = Buffer.from(inMsg.msg_data.text, 'base64').toString('utf8').replace(/\0/g, '').trim(); } catch (e) {}
    }
    const txHash = String((tx.transaction_id && tx.transaction_id.hash) || tx.hash || '');
    if (!txHash) continue;
    out.push({ txHash, asset: 'TON', amount: Number(nano) / 1e9, comment });
  }
  return out;
}

async function fetchIncomingUsdtPayments() {
  const headers = { Accept: 'application/json' };
  if (TONAPI_KEY) headers.Authorization = `Bearer ${TONAPI_KEY}`;
  const url = `https://tonapi.io/v2/accounts/${encodeURIComponent(TON_WALLET)}/jettons/${encodeURIComponent(USDT_JETTON_MASTER)}/history?limit=35`;
  const res = await fetch(url, { headers });
  const data = await res.json();
  if (!res.ok || !Array.isArray(data.events)) throw new Error(data.error || 'TonAPI USDT недоступен');
  const out = [];
  for (const ev of data.events) {
    const txHash = String(ev.event_id || '');
    if (!txHash) continue;
    for (const act of (ev.actions || [])) {
      if (act.type !== 'JettonTransfer' || !act.JettonTransfer) continue;
      const jt = act.JettonTransfer;
      const amount = Number(jt.amount || 0) / 1e6;
      if (!(amount > 0)) continue;
      let comment = jt.comment ? String(jt.comment).trim() : '';
      if (!comment && jt.payload) {
        try {
          const decoded = Buffer.from(String(jt.payload), 'base64').toString('utf8');
          const m = decoded.match(/TAGUP-[A-Za-z0-9_-]+/i);
          if (m) comment = m[0];
        } catch (e) {}
      }
      out.push({ txHash: `${txHash}:${amount}`, asset: 'USDT', amount, comment });
    }
  }
  return out;
}

async function verifyCryptoDepositsForUser(user) {
  const memo = normalizeComment(user.depositMemo || `TAGUP-${user.id}`);
  db.processedTxHashes = db.processedTxHashes || {};
  db.cryptoDeposits = db.cryptoDeposits || [];
  let payments = [];
  const errors = [];
  for (const fn of [fetchIncomingTonPayments, fetchIncomingUsdtPayments]) {
    try { payments.push(...await fn()); } catch (e) { errors.push(e.message); }
  }
  let creditedStars = 0;
  const creditedItems = [];
  for (const p of payments) {
    if (db.processedTxHashes[p.txHash]) continue;
    if (normalizeComment(p.comment) !== memo) continue;
    const rate = p.asset === 'USDT' ? USDT_TO_STARS : TON_TO_STARS;
    const stars = Math.floor(p.amount * rate * 100) / 100;
    if (stars <= 0) continue;
    db.processedTxHashes[p.txHash] = { userId: user.id, asset: p.asset, amount: p.amount, stars, checkedAt: Date.now() };
    user.balance = Math.round((Number(user.balance || 0) + stars) * 100) / 100;
    creditedStars = Math.round((creditedStars + stars) * 100) / 100;
    const rec = { id: `dep-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, userId: user.id, asset: p.asset, amount: p.amount, stars, txHash: p.txHash, createdAt: Date.now() };
    db.cryptoDeposits.unshift(rec);
    if (db.cryptoDeposits.length > 200) db.cryptoDeposits.length = 200;
    creditedItems.push(rec);
  }
  if (creditedStars > 0) {
    saveDB();
    if (/^\d+$/.test(String(user.id))) {
      await tgApi('sendMessage', { chat_id: user.id, text: `💎 Оплата подтверждена! На баланс TagUP зачислено +${creditedStars} ⭐.` }).catch(() => {});
    }
  }
  return { ok: true, creditedStars, creditedItems, balance: user.balance, error: payments.length === 0 && errors.length ? errors[0] : '' };
}

const CASES = {
  starter: { id: 'starter', title: 'Снежный старт', price: 30, items: [
    { name: '15 ⭐', emoji: '⭐', stars: 15, weight: 45 },
    { name: '35 ⭐', emoji: '🎄', stars: 35, weight: 32 },
    { name: '75 ⭐', emoji: '🎁', stars: 75, weight: 16 },
    { name: 'Плюшевый мишка', emoji: '🧸', stars: 50, gift: { id: 'g_bear', name: 'Плюшевый мишка', emoji: '🧸', stars: 50 }, weight: 7 }
  ]},
  neon: { id: 'neon', title: 'Неоновый сундук', price: 120, items: [
    { name: '60 ⭐', emoji: '⭐', stars: 60, weight: 42 },
    { name: '140 ⭐', emoji: '❄️', stars: 140, weight: 30 },
    { name: 'Золотой кубок', emoji: '🏆', stars: 250, gift: { id: 'g_cup', name: 'Золотой кубок', emoji: '🏆', stars: 250 }, weight: 18 },
    { name: 'Ледяной бриллиант', emoji: '💎', stars: 600, gift: { id: 'g_diamond', name: 'Ледяной бриллиант', emoji: '💎', stars: 600 }, weight: 10 }
  ]}
};

function pickWeighted(items, r) {
  const total = items.reduce((a, b) => a + b.weight, 0);
  let acc = r * total;
  for (const it of items) {
    acc -= it.weight;
    if (acc <= 0) return it;
  }
  return items[items.length - 1];
}

app.get('/api/rates', (req, res) => {
  res.json({ ok: true, tonWallet: TON_WALLET, tonToStars: TON_TO_STARS, usdtToStars: USDT_TO_STARS });
});

app.get('/api/live', (req, res) => {
  res.json({ ok: true, items: db.liveFeed || [], news: db.news || [] });
});

app.post('/api/auth', async (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  if (u.banned) return res.status(403).json({ ok: false, banned: true, banReason: u.banReason || 'Аккаунт заблокирован' });
  await verifyCryptoDepositsForUser(u).catch(() => {});
  saveDB();
  res.json({ ok: true, user: u, isAdmin: isAdminUser(u.id), rates: { tonWallet: TON_WALLET, tonToStars: TON_TO_STARS, usdtToStars: USDT_TO_STARS } });
});

app.post('/api/crypto/info', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  saveDB();
  res.json({
    ok: true,
    wallet: TON_WALLET,
    memo: u.depositMemo,
    tonToStars: TON_TO_STARS,
    usdtToStars: USDT_TO_STARS,
    recentDeposits: (db.cryptoDeposits || []).filter(d => String(d.userId) === String(u.id)).slice(0, 10)
  });
});

app.post('/api/crypto/check', async (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const out = await verifyCryptoDepositsForUser(u);
  res.json(out);
});

app.post('/api/create-invoice', async (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const amount = Math.max(10, Math.min(5000, parseInt(req.body.stars || req.body.amount || 50, 10) || 50));
  const result = await tgApi('createInvoiceLink', {
    title: 'Пополнение баланса TagUP',
    description: `Зачисление ${amount} ⭐ на баланс TagUP`,
    payload: JSON.stringify({ userId: String(u.id), credit: amount, stars: amount }),
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `${amount} Stars`, amount }]
  });
  if (result.ok) res.json({ ok: true, invoiceUrl: result.result, credit: amount });
  else res.json({ ok: false, error: result.description || 'Не удалось создать счёт Stars' });
});

app.post('/api/daily', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const dayMs = 86400000;
  if (Date.now() - (u.lastDaily || 0) < dayMs) {
    return res.json({ ok: false, error: 'Бонус уже получен сегодня' });
  }
  u.lastDaily = Date.now();
  u.balance = Math.round((u.balance + 25) * 100) / 100;
  saveDB();
  res.json({ ok: true, reward: 25, balance: u.balance });
});

app.post('/api/game/case/open', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const c = CASES[req.body.caseId] || CASES.starter;
  if (u.balance < c.price) return res.json({ ok: false, error: 'Недостаточно звёзд' });
  u.balance = Math.round((u.balance - c.price) * 100) / 100;
  u.gamesPlayed += 1;
  const roll = fairRoll(u.id, `case:${c.id}`);
  const won = pickWeighted(c.items, roll.val);
  let credited = 0;
  if (won.gift) {
    u.inventory.push({ ...won.gift, uid: `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}` });
  } else {
    credited = Number(won.stars || 0);
    u.balance = Math.round((u.balance + credited) * 100) / 100;
    u.totalWon = Math.round((u.totalWon + credited) * 100) / 100;
  }
  pushLive({ user: u.first_name, game: `Кейс «${c.title}»`, amount: won.gift ? won.gift.stars : credited, label: won.name });
  saveDB();
  res.json({ ok: true, won, balance: u.balance, inventory: u.inventory, hash: roll.hash });
});

app.post('/api/game/upgrade', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const bet = Number(req.body.bet || 0);
  const targetMult = Math.max(1.2, Math.min(20, Number(req.body.multiplier || 2)));
  if (!(bet > 0) || u.balance < bet) return res.json({ ok: false, error: 'Некорректная ставка' });
  const chance = Math.min(0.85, Math.max(0.05, (0.94 / targetMult)));
  u.balance = Math.round((u.balance - bet) * 100) / 100;
  u.gamesPlayed += 1;
  const roll = fairRoll(u.id, 'upgrade');
  const win = roll.val < chance;
  let payout = 0;
  if (win) {
    payout = Math.round(bet * targetMult * 100) / 100;
    u.balance = Math.round((u.balance + payout) * 100) / 100;
    u.totalWon = Math.round((u.totalWon + payout) * 100) / 100;
    pushLive({ user: u.first_name, game: `Апгрейд x${targetMult}`, amount: payout });
  }
  saveDB();
  res.json({ ok: true, win, payout, chance: Math.round(chance * 1000) / 10, balance: u.balance, hash: roll.hash });
});

app.post('/api/game/roulette', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const bet = Number(req.body.bet || 0);
  const color = req.body.color; // 'red' | 'green' | 'gold'
  if (!(bet > 0) || u.balance < bet) return res.json({ ok: false, error: 'Некорректная ставка' });
  u.balance = Math.round((u.balance - bet) * 100) / 100;
  u.gamesPlayed += 1;
  const roll = fairRoll(u.id, 'roulette');
  const slot = Math.floor(roll.val * 15); // 0 = gold x14, odd = red x2, even = green x2
  const outcomeColor = slot === 0 ? 'gold' : (slot % 2 === 1 ? 'red' : 'green');
  const mult = outcomeColor === 'gold' ? 14 : 2;
  const win = color === outcomeColor;
  let payout = 0;
  if (win) {
    payout = Math.round(bet * mult * 100) / 100;
    u.balance = Math.round((u.balance + payout) * 100) / 100;
    u.totalWon = Math.round((u.totalWon + payout) * 100) / 100;
    pushLive({ user: u.first_name, game: `Рулетка x${mult}`, amount: payout });
  }
  saveDB();
  res.json({ ok: true, slot, outcomeColor, win, payout, balance: u.balance, hash: roll.hash });
});

app.post('/api/game/plinko', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const bet = Number(req.body.bet || 0);
  if (!(bet > 0) || u.balance < bet) return res.json({ ok: false, error: 'Некорректная ставка' });
  u.balance = Math.round((u.balance - bet) * 100) / 100;
  u.gamesPlayed += 1;
  const mults = [3.5, 1.8, 1.2, 0.7, 0.4, 0.7, 1.2, 1.8, 3.5];
  const pathSteps = [];
  let pos = 4;
  for (let i = 0; i < 8; i++) {
    const dir = fairRoll(u.id, `plinko:${i}`).val < 0.5 ? -1 : 1;
    pathSteps.push(dir);
    pos = Math.max(0, Math.min(mults.length - 1, pos + dir));
  }
  const mult = mults[pos];
  const payout = Math.round(bet * mult * 100) / 100;
  u.balance = Math.round((u.balance + payout) * 100) / 100;
  if (payout > bet) u.totalWon = Math.round((u.totalWon + payout) * 100) / 100;
  pushLive({ user: u.first_name, game: `Plinko x${mult}`, amount: payout });
  saveDB();
  res.json({ ok: true, slot: pos, mult, payout, pathSteps, balance: u.balance });
});

app.post('/api/bet', (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const bet = Number(req.body.bet || 0);
  const payout = Math.max(0, Number(req.body.payout || 0));
  const gameName = String(req.body.game || 'Мини-игра');
  if (!(bet > 0) || u.balance < bet) return res.json({ ok: false, error: 'Недостаточно средств' });
  const safePayout = Math.min(payout, Math.round(bet * 25 * 100) / 100);
  u.balance = Math.round((u.balance - bet + safePayout) * 100) / 100;
  u.gamesPlayed += 1;
  if (safePayout > 0) {
    u.totalWon = Math.round((u.totalWon + safePayout) * 100) / 100;
    pushLive({ user: u.first_name, game: gameName, amount: safePayout });
  }
  saveDB();
  res.json({ ok: true, payout: safePayout, balance: u.balance });
});

app.post('/api/withdraw', async (req, res) => {
  const u = ensureUser(req.body.userId, req.body);
  const amount = Number(req.body.amount || 0);
  const dest = String(req.body.destination || '').trim();
  if (amount < 50 || u.balance < amount) return res.json({ ok: false, error: 'Минимум для вывода 50 ⭐' });
  if (!dest) return res.json({ ok: false, error: 'Укажите @username или кошелёк' });
  u.balance = Math.round((u.balance - amount) * 100) / 100;
  const reqItem = { id: `wd-${Date.now()}`, userId: u.id, username: u.username || u.first_name, amount, destination: dest, status: 'pending', createdAt: Date.now() };
  db.withdrawals.unshift(reqItem);
  saveDB();
  for (const adminId of ADMIN_IDS) {
    await tgApi('sendMessage', { chat_id: adminId, text: `💸 Заявка на вывод ${amount} ⭐ от ${u.first_name} (${u.id}) -> ${dest}` }).catch(() => {});
  }
  res.json({ ok: true, balance: u.balance, request: reqItem });
});

app.post('/telegram-webhook', async (req, res) => {
  const update = req.body || {};
  if (update.pre_checkout_query) {
    await tgApi('answerPreCheckoutQuery', { pre_checkout_query_id: update.pre_checkout_query.id, ok: true });
  }
  if (update.message && update.message.successful_payment) {
    try {
      const payload = JSON.parse(update.message.successful_payment.invoice_payload);
      const user = ensureUser(String(payload.userId), { first_name: update.message.from?.first_name, username: update.message.from?.username });
      const credit = Number(payload.credit) || 0;
      user.balance = Math.round((user.balance + credit) * 100) / 100;
      saveDB();
      await tgApi('sendMessage', { chat_id: update.message.chat.id, text: `🎄 Оплата прошла! На баланс TagUP зачислено +${credit} ⭐.` });
    } catch (e) {}
  }
  if (update.message && update.message.from) {
    const uid = String(update.message.from.id);
    const text = String(update.message.text || '').trim();
    const user = ensureUser(uid, { first_name: update.message.from.first_name, username: update.message.from.username });
    if (/^\/(deposit|pay|ton)(@\w+)?(\s|$)/i.test(text)) {
      const chk = await verifyCryptoDepositsForUser(user).catch(() => ({ creditedStars: 0 }));
      await tgApi('sendMessage', {
        chat_id: update.message.chat.id,
        text: `💎 *TON / USDT (TON)*\nКошелёк:\n\`${TON_WALLET}\`\nКомментарий (memo):\n\`${user.depositMemo}\`\nКурсы: 1 TON = *${TON_TO_STARS} ⭐*, 1 USDT = *${USDT_TO_STARS} ⭐*` + (chk.creditedStars > 0 ? `\n✅ Зачислено: *+${chk.creditedStars} ⭐*` : ''),
        parse_mode: 'Markdown'
      });
    } else if (/^\/(start|play)(@\w+)?(\s|$)/i.test(text)) {
      saveDB();
      const webAppUrl = `https://${req.headers.host}`;
      await tgApi('sendMessage', {
        chat_id: update.message.chat.id,
        text: `🎄 *TagUP* — игры и задания.\n⭐ Баланс: *${Math.floor(user.balance)} ⭐*`,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🚀 Открыть TagUP', web_app: { url: webAppUrl } }]] }
      });
    }
  }
  res.sendStatus(200);
});

const server = app.listen(PORT, async () => {
  console.log(`TagUP server listening on :${PORT}`);
  await persistence.bootstrap();
  if (BOT_TOKEN && process.env.RENDER_EXTERNAL_URL) {
    await tgApi('setWebhook', {
      url: `${process.env.RENDER_EXTERNAL_URL}/telegram-webhook`,
      allowed_updates: ['message', 'pre_checkout_query']
    }).catch(() => {});
  }
});

process.on('SIGTERM', async () => { server.close(); await persistence.shutdown(); process.exit(0); });
process.on('SIGINT', async () => { server.close(); await persistence.shutdown(); process.exit(0); });
