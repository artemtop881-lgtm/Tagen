process.on('unhandledRejection', (err) => {
  console.error('[UNHANDLED REJECTION]', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err && err.message ? err.message : err);
});

const express = require('express');
const fs = require('fs');
const path = require('path');
const { initYdb, loadStateFromYdb, scheduleSaveToYdb } = require('./ydb-storage');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const CHANNEL_USERNAME = 'tagenup';
const CHANNEL_TASK_REWARD = 25;
const RECEIVER_USERNAME = 'Twilikst';
const RECEIVER_ID = '8685882137';

const DEFAULT_ADMINS = ['8685882137', '7202265359'];
const ENV_ADMINS = (process.env.ADMIN_IDS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);
const ADMIN_IDS = [...new Set([...DEFAULT_ADMINS, ...ENV_ADMINS])];

const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_GAMES_DIR = path.join(PUBLIC_DIR, 'games');
const ROOT_GAMES_DIR = path.join(__dirname, 'games');

if (!fs.existsSync(PUBLIC_GAMES_DIR)) {
  fs.mkdirSync(PUBLIC_GAMES_DIR, { recursive: true });
}
if (!fs.existsSync(ROOT_GAMES_DIR)) {
  fs.mkdirSync(ROOT_GAMES_DIR, { recursive: true });
}

app.use(express.json({ limit: '256kb' }));

// ───────── Проверка подписи Telegram (initData) ─────────
// Клиент шлёт заголовок x-tg-init = Telegram.WebApp.initData.
// Идентификатор игрока берётся ТОЛЬКО из подписанных данных, а не из тела запроса.
const crypto = require('crypto');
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
    const expected = crypto.createHmac('sha256', secret).update(dataCheck).digest('hex');
    if (expected !== hash) return null;
    const authDate = Number(params.get('auth_date') || 0);
    // Ссылка initData живёт 24 часа
    if (!authDate || Math.floor(Date.now() / 1000) - authDate > 86400) return null;
    const rawUser = params.get('user');
    if (!rawUser) return null;
    const u = JSON.parse(rawUser);
    if (!u || !u.id) return null;
    return {
      id: String(u.id),
      username: u.username || '',
      first_name: u.first_name || 'Player',
      last_name: u.last_name || ''
    };
  } catch (_) {
    return null;
  }
}

// Для запросов, где передан userId (например, старые клиенты или публичные просмотры):
// если есть валидный x-tg-init — всегда берём id из него; если нет — отдаём null (401) для защищённых операций.
function getAuthedUser(req) {
  const initRaw = req.get('x-tg-init') || req.query.initData || '';
  const verified = verifyInitData(initRaw);
  if (verified) return verified;
  // Режим совместимости, если BOT_TOKEN не задан на сервере (локальный тест)
  if (!BOT_TOKEN) {
    const fallbackId = String(req.body?.userId || req.query?.userId || '').trim();
    if (fallbackId) {
      return { id: fallbackId, username: req.body?.username || '', first_name: req.body?.firstName || 'Player', last_name: '' };
    }
  }
  return null;
}

// Безопасный парсер суммы ставки: только конечное число в заданных пределах
function parseBet(raw, min = 1, max = 1000000) {
  const n = Number(raw);
  if (!Number.isFinite(n) || Number.isNaN(n)) return null;
  const rounded = Math.round(n * 100) / 100;
  if (rounded < min || rounded > max) return null;
  return rounded;
}

function isAdminId(uid) {
  return ADMIN_IDS.includes(String(uid || ''));
}

// ───────── Простая и надёжная база данных в JSON-файле ─────────
const DB_FILE = path.join(__dirname, 'tagup-db.json');

const DEFAULT_DB = {
  users: {},
  withdrawals: [],
  giftTransfers: [],
  promos: {
    'TAGUP': { reward: 50, uses: 0, maxUses: 100000 },
    'START100': { reward: 100, uses: 0, maxUses: 100000 },
    'WINTER26': { reward: 75, uses: 0, maxUses: 100000 }
  },
  news: [
    {
      id: 'n1',
      title: '🎄 Зимнее обновление TagUP!',
      text: 'Новые кейсы, апгрейдер, Mines, Crash-самолёт, плашка «Аутентичный» и праздничные гифты уже в мини-приложении.',
      date: new Date().toLocaleDateString('ru-RU')
    }
  ],
  businessConnectionId: '',
  seenGiftMessages: {},
  fair: {
    nonce: 1,
    serverSeedHash: ''
  },
  startVideoId: ''
};

function createServerSeed() {
  const seed = crypto.randomBytes(24).toString('hex');
  const hash = crypto.createHash('sha256').update(seed).digest('hex');
  return { seed, hash };
}

let db = JSON.parse(JSON.stringify(DEFAULT_DB));
let currentServerSeed = createServerSeed().seed;
db.fair.serverSeedHash = crypto.createHash('sha256').update(currentServerSeed).digest('hex');

function loadDB() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const raw = fs.readFileSync(DB_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      db = {
        ...DEFAULT_DB,
        ...parsed,
        users: parsed.users && typeof parsed.users === 'object' ? parsed.users : {},
        withdrawals: Array.isArray(parsed.withdrawals) ? parsed.withdrawals : [],
        giftTransfers: Array.isArray(parsed.giftTransfers) ? parsed.giftTransfers : [],
        promos: parsed.promos && typeof parsed.promos === 'object' ? parsed.promos : { ...DEFAULT_DB.promos },
        news: Array.isArray(parsed.news) && parsed.news.length ? parsed.news : [...DEFAULT_DB.news],
        seenGiftMessages: parsed.seenGiftMessages && typeof parsed.seenGiftMessages === 'object' ? parsed.seenGiftMessages : {},
        fair: parsed.fair && typeof parsed.fair === 'object' ? { ...DEFAULT_DB.fair, ...parsed.fair } : { ...DEFAULT_DB.fair },
        startVideoId: typeof parsed.startVideoId === 'string' ? parsed.startVideoId : ''
      };
      if (!db.fair.serverSeedHash) {
        db.fair.serverSeedHash = crypto.createHash('sha256').update(currentServerSeed).digest('hex');
      }
    } else {
      saveDB();
    }
  } catch (err) {
    console.error('Ошибка чтения базы данных:', err);
  }
}

function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  } catch (err) {
    console.error('Ошибка сохранения базы данных:', err);
  }
  scheduleSaveToYdb(() => ({
    users: db.users,
    withdrawals: db.withdrawals,
    giftTransfers: db.giftTransfers,
    promos: db.promos,
    news: db.news,
    businessConnectionId: db.businessConnectionId,
    seenGiftMessages: db.seenGiftMessages,
    fair: db.fair,
    startVideoId: db.startVideoId
  }));
}

loadDB();

// ───────── Наборы кейсов и подарков ─────────
const CASES = [
  {
    id: 'starter',
    name: '❄️ Снежный Старт',
    price: 25,
    badge: 'NEW YEAR',
    color: '#38bdf8',
    items: [
      { id: 's_10', name: '10 ⭐', emoji: '⭐', rarity: 'common', type: 'stars', value: 10, weight: 38 },
      { id: 's_25', name: '25 ⭐', emoji: '✨', rarity: 'common', type: 'stars', value: 25, weight: 28 },
      { id: 's_45', name: '45 ⭐', emoji: '❄️', rarity: 'rare', type: 'stars', value: 45, weight: 18 },
      { id: 's_rose', name: 'Мишка Тедди', emoji: '🧸', rarity: 'epic', type: 'gift', value: 65, weight: 10 },
      { id: 's_cake', name: 'Праздничный Торт', emoji: '🎂', rarity: 'mythic', type: 'gift', value: 120, weight: 4.5 },
      { id: 's_ring', name: 'Кольцо Света', emoji: '💍', rarity: 'legendary', type: 'gift', value: 240, weight: 1.5 }
    ]
  },
  {
    id: 'frost',
    name: '🧊 Ледяной Драйв',
    price: 75,
    badge: 'HOT',
    color: '#6366f1',
    items: [
      { id: 'f_30', name: '30 ⭐', emoji: '⭐', rarity: 'common', type: 'stars', value: 30, weight: 32 },
      { id: 'f_70', name: '70 ⭐', emoji: '💎', rarity: 'common', type: 'stars', value: 70, weight: 26 },
      { id: 'f_120', name: '120 ⭐', emoji: '⚡', rarity: 'rare', type: 'stars', value: 120, weight: 20 },
      { id: 'f_rocket', name: 'Зимняя Ракета', emoji: '🚀', rarity: 'epic', type: 'gift', value: 190, weight: 12 },
      { id: 'f_crown', name: 'Корона Мороза', emoji: '👑', rarity: 'mythic', type: 'gift', value: 340, weight: 7 },
      { id: 'f_dragon', name: 'Небесный Дракон', emoji: '🐉', rarity: 'legendary', type: 'gift', value: 650, weight: 3 }
    ]
  },
  {
    id: 'royal',
    name: '👑 Королевский Сейф',
    price: 200,
    badge: 'VIP',
    color: '#f59e0b',
    items: [
      { id: 'r_90', name: '90 ⭐', emoji: '⭐', rarity: 'common', type: 'stars', value: 90, weight: 30 },
      { id: 'r_180', name: '180 ⭐', emoji: '🌟', rarity: 'rare', type: 'stars', value: 180, weight: 26 },
      { id: 'r_320', name: '320 ⭐', emoji: '💠', rarity: 'epic', type: 'stars', value: 320, weight: 19 },
      { id: 'r_diamond', name: 'Бриллиант TagUP', emoji: '💎', rarity: 'epic', type: 'gift', value: 480, weight: 13 },
      { id: 'r_trophy', name: 'Кубок Чемпиона', emoji: '🏆', rarity: 'mythic', type: 'gift', value: 850, weight: 8.5 },
      { id: 'r_astral', name: 'Астральный Трон', emoji: '🌌', rarity: 'legendary', type: 'gift', value: 1600, weight: 3.5 }
    ]
  },
  {
    id: 'astral',
    name: '🌌 Астральный Премиум',
    price: 500,
    badge: 'MYTHIC',
    color: '#ec4899',
    items: [
      { id: 'a_250', name: '250 ⭐', emoji: '✨', rarity: 'common', type: 'stars', value: 250, weight: 28 },
      { id: 'a_480', name: '480 ⭐', emoji: '🌠', rarity: 'rare', type: 'stars', value: 480, weight: 25 },
      { id: 'a_800', name: '800 ⭐', emoji: '🔥', rarity: 'epic', type: 'stars', value: 800, weight: 20 },
      { id: 'a_phoenix', name: 'Феникс Зари', emoji: '🔥', rarity: 'mythic', type: 'gift', value: 1250, weight: 15 },
      { id: 'a_galaxy', name: 'Галактика TG', emoji: '🪐', rarity: 'legendary', type: 'gift', value: 2400, weight: 9 },
      { id: 'a_omni', name: 'Омни-Реликвия', emoji: '🧿', rarity: 'legendary', type: 'gift', value: 4500, weight: 3 }
    ]
  }
];

const UPGRADE_TARGETS = [
  { id: 'u_teddy', name: 'Плюшевый Мишка', emoji: '🧸', rarity: 'common', price: 35 },
  { id: 'u_gift', name: 'Праздничный Сюрприз', emoji: '🎁', rarity: 'common', price: 60 },
  { id: 'u_snowball', name: 'Снежный Шар', emoji: '🔮', rarity: 'rare', price: 110 },
  { id: 'u_star_gem', name: 'Звёздный Кристалл', emoji: '💠', rarity: 'rare', price: 180 },
  { id: 'u_crown', name: 'Золотая Корона', emoji: '👑', rarity: 'epic', price: 320 },
  { id: 'u_rocket', name: 'Космо-Ракета', emoji: '🚀', rarity: 'epic', price: 550 },
  { id: 'u_trophy', name: 'Кубок Легенды', emoji: '🏆', rarity: 'mythic', price: 950 },
  { id: 'u_dragon', name: 'Хранитель Зимы', emoji: '🐉', rarity: 'legendary', price: 1800 },
  { id: 'u_astral', name: 'Астральный Артефакт', emoji: '🌌', rarity: 'legendary', price: 3500 }
];

function formatNumber(n) {
  return Math.round(Number(n || 0) * 100) / 100;
}

function getUser(userId, profile = {}) {
  const id = String(userId);
  if (!db.users[id]) {
    const refCode = 'TG' + Buffer.from(id).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() + id.slice(-2);
    db.users[id] = {
      id,
      username: profile.username || '',
      firstName: profile.firstName || 'Игрок',
      lastName: profile.lastName || '',
      photoUrl: profile.photoUrl || '',
      balance: 100,
      totalWagered: 0,
      totalWon: 0,
      gamesPlayed: 0,
      inventory: [],
      usedPromos: [],
      channelClaimed: false,
      refCode,
      referredBy: null,
      referrals: [],
      refEarned: 0,
      authentic: false,
      authenticAt: null,
      lastDailyBonus: 0,
      createdAt: Date.now()
    };
  } else {
    const u = db.users[id];
    if (profile.username) u.username = profile.username;
    if (profile.firstName) u.firstName = profile.firstName;
    if (profile.lastName) u.lastName = profile.lastName;
    if (profile.photoUrl) u.photoUrl = profile.photoUrl;
    if (!Array.isArray(u.inventory)) u.inventory = [];
    if (!Array.isArray(u.usedPromos)) u.usedPromos = [];
    if (!Array.isArray(u.referrals)) u.referrals = [];
    if (typeof u.refEarned !== 'number') u.refEarned = 0;
    if (typeof u.channelClaimed !== 'boolean') u.channelClaimed = false;
    if (typeof u.authentic !== 'boolean') u.authentic = false;
    if (!u.refCode) {
      u.refCode = 'TG' + Buffer.from(id).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() + id.slice(-2);
    }
  }
  return db.users[id];
}

function addInventoryItem(user, item) {
  const existing = user.inventory.find(i => i.id === item.id && i.name === item.name);
  if (existing) {
    existing.count = (existing.count || 1) + 1;
  } else {
    user.inventory.push({
      uid: item.uid || (item.id + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6)),
      id: item.id,
      name: item.name,
      emoji: item.emoji || '🎁',
      rarity: item.rarity || 'common',
      type: item.type || 'gift',
      value: formatNumber(item.value || 10),
      count: 1
    });
  }
}

function recordGame(user, gameName, bet, win, mult) {
  user.gamesPlayed = (user.gamesPlayed || 0) + 1;
  user.totalWagered = formatNumber((user.totalWagered || 0) + bet);
  user.totalWon = formatNumber((user.totalWon || 0) + win);
  if (!Array.isArray(user.history)) user.history = [];
  user.history.unshift({
    id: Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    game: gameName,
    bet: formatNumber(bet),
    win: formatNumber(win),
    mult: formatNumber(mult || 0),
    time: new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
  });
  if (user.history.length > 25) user.history.length = 25;
}

function pickWeighted(items) {
  const total = items.reduce((sum, it) => sum + Number(it.weight || 1), 0);
  let r = Math.random() * total;
  for (const it of items) {
    r -= Number(it.weight || 1);
    if (r <= 0) return it;
  }
  return items[items.length - 1];
}

// ───────── Telegram Bot API helper ─────────
async function tgApi(method, body = {}) {
  if (!BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN не задан в Render' };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    clearTimeout(timer);
    return await res.json();
  } catch (err) {
    console.error(`[TG API ${method}] Сетевая ошибка (не критично):`, err && err.message ? err.message : err);
    return { ok: false, description: err && err.message ? err.message : 'Network error' };
  }
}

async function getTelegramFileUrl(fileId) {
  // Раньше тут возвращалась ссылка с BOT_TOKEN внутри — её видели все игроки.
  // Теперь отдаём внутренний адрес-прокси, токен наружу не уходит.
  if (!fileId || !BOT_TOKEN) return '';
  return `/api/file/${encodeURIComponent(fileId)}`;
}

// Прокси отдачи файлов Telegram через сервер (BOT_TOKEN не светится в HTML/JS)
app.get('/api/file/:fileId', async (req, res) => {
  try {
    if (!BOT_TOKEN) return res.status(404).end();
    const info = await tgApi('getFile', { file_id: req.params.fileId });
    if (!info || !info.ok || !info.result || !info.result.file_path) return res.status(404).end();
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${info.result.file_path}`);
    if (!r.ok) return res.status(404).end();
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(buf);
  } catch (_) {
    res.status(502).end();
  }
});

// ───────── API Routes ─────────
app.get('/api/config', async (req, res) => {
  let botUsername = process.env.BOT_USERNAME || 'Twilicasebot';
  if (BOT_TOKEN && !process.env.BOT_USERNAME) {
    try {
      const me = await tgApi('getMe');
      if (me && me.ok && me.result && me.result.username) {
        botUsername = me.result.username;
      }
    } catch (_) {}
  }
  res.json({
    ok: true,
    channelUsername: CHANNEL_USERNAME,
    channelReward: CHANNEL_TASK_REWARD,
    botUsername,
    receiverUsername: RECEIVER_USERNAME,
    cases: CASES,
    upgradeTargets: UPGRADE_TARGETS,
    news: db.news,
    fair: {
      serverSeedHash: db.fair.serverSeedHash,
      nonce: db.fair.nonce
    }
  });
});

app.post('/api/auth', async (req, res) => {
  try {
    const authUser = getAuthedUser(req);
    if (!authUser) {
      return res.status(401).json({ ok: false, error: 'Неверная или отсутствующая подпись Telegram initData' });
    }
    const userId = authUser.id;
    const { startParam } = req.body || {};
    let photoUrl = req.body?.photoUrl || '';

    if (!photoUrl && BOT_TOKEN) {
      try {
        const photos = await tgApi('getUserProfilePhotos', { user_id: Number(userId), limit: 1 });
        const sizes = photos?.result?.photos?.[0];
        if (sizes && sizes.length) {
          const best = sizes[sizes.length - 1];
          photoUrl = await getTelegramFileUrl(best.file_id);
        }
      } catch (_) {}
    }

    const user = getUser(userId, {
      username: authUser.username,
      firstName: authUser.first_name,
      lastName: authUser.last_name,
      photoUrl
    });

    // Обработка реферального кода при первом входе
    if (startParam && !user.referredBy) {
      const cleanParam = String(startParam).trim();
      const inviter = Object.values(db.users).find(u => u.id !== user.id && u.refCode === cleanParam);
      if (inviter) {
        user.referredBy = inviter.id;
        if (!inviter.referrals.includes(user.id)) {
          inviter.referrals.push(user.id);
        }
        const refBonus = 25;
        user.balance = formatNumber(user.balance + refBonus);
        inviter.balance = formatNumber(inviter.balance + refBonus);
        inviter.refEarned = formatNumber((inviter.refEarned || 0) + refBonus);
      }
    }

    saveDB();
    res.json({ ok: true, user, isAdmin: isAdminId(user.id) });
  } catch (err) {
    console.error('Auth error:', err);
    res.status(500).json({ ok: false, error: 'Ошибка авторизации' });
  }
});

app.get('/api/user/:userId', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser || authUser.id !== String(req.params.userId)) {
    return res.status(403).json({ ok: false, error: 'Доступ запрещён' });
  }
  const user = getUser(authUser.id);
  res.json({ ok: true, user, isAdmin: isAdminId(user.id) });
});

// Проверка подписки на канал и выдача награды
app.post('/api/tasks/channel', async (req, res) => {
  try {
    const authUser = getAuthedUser(req);
    if (!authUser) {
      return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
    }
    const user = getUser(authUser.id, { username: authUser.username, firstName: authUser.first_name });
    if (user.channelClaimed) {
      return res.json({ ok: false, error: 'Награда за подписку на канал уже получена', user });
    }

    let subscribed = false;
    if (BOT_TOKEN) {
      const resp = await tgApi('getChatMember', {
        chat_id: `@${CHANNEL_USERNAME}`,
        user_id: Number(user.id)
      });
      const status = resp?.result?.status;
      if (status && ['creator', 'administrator', 'member'].includes(status)) {
        subscribed = true;
      }
    }

    if (!subscribed) {
      return res.json({
        ok: false,
        error: `Подпишитесь на канал @${CHANNEL_USERNAME} и нажмите «Проверить» снова`
      });
    }

    user.channelClaimed = true;
    user.balance = formatNumber(user.balance + CHANNEL_TASK_REWARD);
    saveDB();

    res.json({
      ok: true,
      reward: CHANNEL_TASK_REWARD,
      user
    });
  } catch (err) {
    console.error('Channel task error:', err);
    res.status(500).json({ ok: false, error: 'Не удалось проверить подписку' });
  }
});

// Ежедневный бонус
app.post('/api/bonus/daily', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const user = getUser(authUser.id);
  const now = Date.now();
  const cooldown = 24 * 60 * 60 * 1000;
  const elapsed = now - (user.lastDailyBonus || 0);
  if (elapsed < cooldown) {
    const leftMin = Math.ceil((cooldown - elapsed) / 60000);
    return res.json({ ok: false, error: `Бонус будет доступен через ${leftMin} мин.` });
  }
  const reward = 20;
  user.lastDailyBonus = now;
  user.balance = formatNumber(user.balance + reward);
  saveDB();
  res.json({ ok: true, reward, user });
});

// Активация промокода
app.post('/api/promo/redeem', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { code } = req.body || {};
  const cleanCode = String(code || '').trim().toUpperCase();
  if (!cleanCode) return res.json({ ok: false, error: 'Введите промокод' });

  const user = getUser(authUser.id);
  const promo = db.promos[cleanCode];
  if (!promo) return res.json({ ok: false, error: 'Промокод не найден' });
  if (user.usedPromos.includes(cleanCode)) {
    return res.json({ ok: false, error: 'Вы уже активировали этот промокод' });
  }
  if (promo.maxUses && promo.uses >= promo.maxUses) {
    return res.json({ ok: false, error: 'Лимит активаций промокода исчерпан' });
  }

  promo.uses += 1;
  user.usedPromos.push(cleanCode);
  user.balance = formatNumber(user.balance + Number(promo.reward || 0));
  saveDB();

  res.json({ ok: true, reward: promo.reward, user });
});

// Открытие кейса
app.post('/api/cases/open', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { caseId } = req.body || {};
  const box = CASES.find(c => c.id === caseId);
  if (!box) return res.json({ ok: false, error: 'Кейс не найден' });

  const user = getUser(authUser.id);
  if (user.balance < box.price) {
    return res.json({ ok: false, error: 'Недостаточно ⭐ на балансе' });
  }

  user.balance = formatNumber(user.balance - box.price);
  const won = pickWeighted(box.items);
  const wonItem = {
    uid: won.id + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    id: won.id,
    name: won.name,
    emoji: won.emoji,
    rarity: won.rarity,
    type: won.type,
    value: formatNumber(won.value)
  };

  if (wonItem.type === 'stars') {
    user.balance = formatNumber(user.balance + wonItem.value);
  } else {
    addInventoryItem(user, wonItem);
  }

  recordGame(user, `Кейс ${box.name}`, box.price, wonItem.value, wonItem.value / box.price);
  saveDB();

  res.json({
    ok: true,
    wonItem,
    user
  });
});

// Апгрейдер
app.post('/api/upgrade', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { invUid, extraBet, targetId } = req.body || {};
  const user = getUser(authUser.id);
  const target = UPGRADE_TARGETS.find(t => t.id === targetId);
  if (!target) return res.json({ ok: false, error: 'Выберите предмет для апгрейда' });

  let baseValue = 0;
  let invIndex = -1;
  if (invUid) {
    invIndex = user.inventory.findIndex(i => i.uid === invUid || i.id === invUid);
    if (invIndex === -1) return res.json({ ok: false, error: 'Предмет не найден в инвентаре' });
    baseValue = Number(user.inventory[invIndex].value || 0);
  }

  const addStars = parseBet(extraBet || 0, 0, 100000);
  if (addStars === null) return res.json({ ok: false, error: 'Некорректная доплата' });
  if (user.balance < addStars) return res.json({ ok: false, error: 'Недостаточно ⭐ для доплаты' });

  const totalInput = formatNumber(baseValue + addStars);
  if (totalInput <= 0) return res.json({ ok: false, error: 'Выберите предмет или укажите доплату' });

  const rawChance = (totalInput / Number(target.price)) * 85;
  const chance = Math.max(5, Math.min(80, Math.round(rawChance * 10) / 10));

  user.balance = formatNumber(user.balance - addStars);
  if (invIndex !== -1) {
    const item = user.inventory[invIndex];
    if ((item.count || 1) > 1) item.count -= 1;
    else user.inventory.splice(invIndex, 1);
  }

  const roll = Math.random() * 100;
  const success = roll < chance;

  if (success) {
    const upgradedItem = {
      uid: target.id + '_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
      id: target.id,
      name: target.name,
      emoji: target.emoji,
      rarity: target.rarity,
      type: 'gift',
      value: formatNumber(target.price)
    };
    addInventoryItem(user, upgradedItem);
    recordGame(user, `Апгрейд → ${target.name}`, totalInput, target.price, target.price / totalInput);
    saveDB();
    return res.json({ ok: true, success: true, chance, wonItem: upgradedItem, user });
  } else {
    recordGame(user, `Апгрейд → ${target.name}`, totalInput, 0, 0);
    saveDB();
    return res.json({ ok: true, success: false, chance, user });
  }
});

// Продажа предмета из инвентаря за звёзды
app.post('/api/inventory/sell', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { invUid } = req.body || {};
  const user = getUser(authUser.id);
  const idx = user.inventory.findIndex(i => i.uid === invUid || i.id === invUid);
  if (idx === -1) return res.json({ ok: false, error: 'Предмет не найден' });

  const item = user.inventory[idx];
  const sellPrice = formatNumber(Number(item.value || 10) * 0.85);
  if ((item.count || 1) > 1) item.count -= 1;
  else user.inventory.splice(idx, 1);

  user.balance = formatNumber(user.balance + sellPrice);
  saveDB();
  res.json({ ok: true, sellPrice, user });
});

// Вывод предмета / подарка пользователю
app.post('/api/inventory/withdraw', async (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { invUid } = req.body || {};
  const user = getUser(authUser.id);
  const idx = user.inventory.findIndex(i => i.uid === invUid || i.id === invUid);
  if (idx === -1) return res.json({ ok: false, error: 'Предмет не найден' });

  const item = user.inventory[idx];
  if ((item.count || 1) > 1) item.count -= 1;
  else user.inventory.splice(idx, 1);

  const requestObj = {
    id: 'WD_' + Date.now(),
    userId: user.id,
    username: user.username || '',
    firstName: user.firstName || '',
    itemName: item.name,
    emoji: item.emoji,
    value: item.value,
    status: 'pending',
    createdAt: new Date().toLocaleString('ru-RU')
  };
  db.withdrawals.unshift(requestObj);
  saveDB();

  if (BOT_TOKEN) {
    for (const adminId of ADMIN_IDS) {
      await tgApi('sendMessage', {
        chat_id: Number(adminId),
        text: `🎁 *Заявка на вывод подарка*\nID заявки: \`${requestObj.id}\`\nИгрок: ${user.firstName} (@${user.username || 'нет'}, ID: \`${user.id}\`)\nПредмет: ${item.emoji} *${item.name}* (${item.value} ⭐)`,
        parse_mode: 'Markdown'
      });
    }
  }

  res.json({ ok: true, request: requestObj, user });
});

// ───────── Игры: Mines, Dice/Slots, Crash, Coinflip, Roulette, Towers, Plinko, Advent ─────────
const activeMines = new Map();

app.post('/api/games/mines/start', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { bet, minesCount } = req.body || {};
  const user = getUser(authUser.id);
  const amount = parseBet(bet, 1, 50000);
  const mines = Number(minesCount);
  if (!amount) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if (!Number.isInteger(mines) || mines < 2 || mines > 24) {
    return res.json({ ok: false, error: 'Количество мин от 2 до 24' });
  }
  if (user.balance < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  user.balance = formatNumber(user.balance - amount);

  const positions = Array.from({ length: 25 }, (_, i) => i);
  for (let i = positions.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [positions[i], positions[j]] = [positions[j], positions[i]];
  }
  const mineSet = new Set(positions.slice(0, mines));

  activeMines.set(String(user.id), {
    bet: amount,
    mines,
    mineSet,
    revealed: [],
    currentMult: 1
  });
  saveDB();

  res.json({ ok: true, mult: 1, nextMult: calcMinesMult(mines, 1), user });
});

function calcMinesMult(mines, safeClicks) {
  let mult = 0.96;
  for (let i = 0; i < safeClicks; i++) {
    const remainingTiles = 25 - i;
    const remainingSafe = 25 - mines - i;
    mult *= remainingTiles / remainingSafe;
  }
  return Math.max(1.01, Math.round(mult * 100) / 100);
}

app.post('/api/games/mines/click', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { tile } = req.body || {};
  const uid = String(authUser.id);
  const user = getUser(uid);
  const game = activeMines.get(uid);
  if (!game) return res.json({ ok: false, error: 'Активная игра Mines не найдена' });
  const idx = Number(tile);
  if (!Number.isInteger(idx) || idx < 0 || idx > 24 || game.revealed.includes(idx)) {
    return res.json({ ok: false, error: 'Некорректная клетка' });
  }

  if (game.mineSet.has(idx)) {
    const allMines = [...game.mineSet];
    activeMines.delete(uid);
    recordGame(user, 'Mines', game.bet, 0, 0);
    saveDB();
    return res.json({ ok: true, boom: true, mines: allMines, user });
  }

  game.revealed.push(idx);
  const mult = calcMinesMult(game.mines, game.revealed.length);
  game.currentMult = mult;
  const maxSafe = 25 - game.mines;

  if (game.revealed.length >= maxSafe) {
    const win = formatNumber(game.bet * mult);
    const allMines = [...game.mineSet];
    activeMines.delete(uid);
    user.balance = formatNumber(user.balance + win);
    recordGame(user, 'Mines', game.bet, win, mult);
    saveDB();
    return res.json({ ok: true, boom: false, autoCashout: true, win, mult, mines: allMines, user });
  }

  const nextMult = calcMinesMult(game.mines, game.revealed.length + 1);
  res.json({
    ok: true,
    boom: false,
    revealed: game.revealed,
    mult,
    nextMult,
    potentialWin: formatNumber(game.bet * mult)
  });
});

app.post('/api/games/mines/cashout', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const uid = String(authUser.id);
  const user = getUser(uid);
  const game = activeMines.get(uid);
  if (!game || game.revealed.length === 0) {
    return res.json({ ok: false, error: 'Откройте хотя бы одну клетку' });
  }

  const win = formatNumber(game.bet * game.currentMult);
  const allMines = [...game.mineSet];
  activeMines.delete(uid);
  user.balance = formatNumber(user.balance + win);
  recordGame(user, 'Mines', game.bet, win, game.currentMult);
  saveDB();

  res.json({ ok: true, win, mult: game.currentMult, mines: allMines, user });
});

// Dice / Crash / Coinflip быстрая игра
app.post('/api/games/quick', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const { game, bet, targetMult, choice } = req.body || {};
  const user = getUser(authUser.id);
  const amount = parseBet(bet, 1, 50000);
  if (!amount) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if (user.balance < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  user.balance = formatNumber(user.balance - amount);

  if (game === 'coinflip') {
    const side = choice === 'tails' ? 'tails' : 'heads';
    const rolled = Math.random() < 0.5 ? 'heads' : 'tails';
    const win = side === rolled ? formatNumber(amount * 1.92) : 0;
    if (win > 0) user.balance = formatNumber(user.balance + win);
    recordGame(user, 'Coinflip', amount, win, win > 0 ? 1.92 : 0);
    saveDB();
    return res.json({ ok: true, rolled, win, mult: win > 0 ? 1.92 : 0, user });
  }

  // Crash / Multiplier
  const multTarget = Math.max(1.1, Math.min(25, Number(targetMult) || 2));
  const r = Math.random();
  const crashPoint = r < 0.04 ? 1.0 : Math.max(1.0, Math.min(25, Math.round((0.96 / (1 - r * 0.96)) * 100) / 100));
  const won = crashPoint >= multTarget;
  const win = won ? formatNumber(amount * multTarget) : 0;
  if (win > 0) user.balance = formatNumber(user.balance + win);
  recordGame(user, 'Crash', amount, win, won ? multTarget : 0);
  saveDB();
  return res.json({ ok: true, crashPoint, won, win, mult: won ? multTarget : 0, user });
});

// ───────── Серверные раунды Crash (Самолёт) ─────────
// Клиент подключается к общему раунду: взлёт идёт в реальном времени, можно забрать ставку на любом множителе.
const CRASH = {
  phase: 'betting', // 'betting' | 'flying' | 'crashed'
  phaseAt: Date.now(),
  crashAt: 2.0,
  mult: 1.0,
  bets: {}, // userId -> { amount, cashedOutAt, win, name }
  history: [2.34, 1.45, 5.12, 1.18, 3.07, 1.89, 4.20]
};

function genCrashPoint() {
  const r = Math.random();
  if (r < 0.05) return 1.0 + Math.random() * 0.15;
  const raw = 0.96 / Math.max(0.04, 1 - r * 0.95);
  return Math.max(1.05, Math.min(25.0, Math.round(raw * 100) / 100));
}

function crashView(uid) {
  const myBet = uid && CRASH.bets[uid] ? CRASH.bets[uid] : null;
  const activePlayers = Object.values(CRASH.bets).map(b => ({
    name: b.name,
    amount: b.amount,
    cashedOutAt: b.cashedOutAt || null,
    win: b.win || 0
  }));
  return {
    phase: CRASH.phase,
    mult: CRASH.mult,
    countdown: CRASH.phase === 'betting' ? Math.max(0, Math.ceil((5000 - (Date.now() - CRASH.phaseAt)) / 1000)) : 0,
    crashAt: CRASH.phase === 'crashed' ? CRASH.crashAt : null,
    history: CRASH.history.slice(0, 10),
    myBet,
    players: activePlayers
  };
}

setInterval(() => {
  const now = Date.now();
  if (CRASH.phase === 'betting') {
    if (now - CRASH.phaseAt >= 5000) {
      CRASH.phase = 'flying';
      CRASH.phaseAt = now;
      CRASH.crashAt = genCrashPoint();
      CRASH.mult = 1.0;
    }
  } else if (CRASH.phase === 'flying') {
    const elapsedSec = (now - CRASH.phaseAt) / 1000;
    // Плавный разгон: на 1 сек ~1.18x, на 5 сек ~2.5x, на 10 сек ~6.5x
    const cur = Math.round(Math.pow(1.18, elapsedSec * 1.35) * 100) / 100;
    CRASH.mult = cur;
    if (CRASH.mult >= CRASH.crashAt) {
      CRASH.mult = CRASH.crashAt;
      CRASH.phase = 'crashed';
      CRASH.phaseAt = now;
      CRASH.history.unshift(CRASH.crashAt);
      if (CRASH.history.length > 15) CRASH.history.length = 15;
      // Незабранные ставки сгорают
      for (const [uid, b] of Object.entries(CRASH.bets)) {
        if (!b.cashedOutAt) {
          const u = db.users[uid];
          if (u) recordGame(u, 'Crash', b.amount, 0, 0);
        }
      }
      saveDB();
    }
  } else if (CRASH.phase === 'crashed') {
    if (now - CRASH.phaseAt >= 2600) {
      CRASH.phase = 'betting';
      CRASH.phaseAt = now;
      CRASH.mult = 1.0;
      CRASH.bets = {};
    }
  }
}, 100);

app.get('/api/games/crash/state', (req, res) => {
  const authUser = getAuthedUser(req);
  res.json({ ok: true, crash: crashView(authUser ? authUser.id : null) });
});

app.post('/api/games/crash/bet', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const uid = String(authUser.id);
  const user = getUser(uid, { username: authUser.username, firstName: authUser.first_name });
  if (CRASH.phase !== 'betting') {
    return res.json({ ok: false, error: 'Дождитесь начала следующего раунда' });
  }
  if (CRASH.bets[uid]) {
    return res.json({ ok: false, error: 'Ставка на этот раунд уже принята' });
  }
  const amount = parseBet(req.body?.bet, 1, 50000);
  if (!amount) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if (user.balance < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  user.balance = formatNumber(user.balance - amount);
  CRASH.bets[uid] = {
    amount,
    cashedOutAt: null,
    win: 0,
    name: user.firstName || user.username || 'Игрок'
  };
  saveDB();
  res.json({ ok: true, user, crash: crashView(uid) });
});

app.post('/api/games/crash/cashout', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const uid = String(authUser.id);
  const user = getUser(uid);
  const betObj = CRASH.bets[uid];
  if (!betObj || betObj.cashedOutAt) {
    return res.json({ ok: false, error: 'Нет активной ставки для вывода' });
  }
  if (CRASH.phase !== 'flying') {
    return res.json({ ok: false, error: 'Раунд уже завершён' });
  }
  const mult = Math.min(CRASH.mult, CRASH.crashAt);
  const win = formatNumber(betObj.amount * mult);
  betObj.cashedOutAt = mult;
  betObj.win = win;
  user.balance = formatNumber(user.balance + win);
  recordGame(user, 'Crash', betObj.amount, win, mult);
  saveDB();
  res.json({ ok: true, win, mult, user, crash: crashView(uid) });
});

// ───────── Рулетка (Красное / Чёрное / Зелёное x14) ─────────
const ROULETTE_POCKETS = [
  { n: 0, c: 'green' },
  { n: 1, c: 'red' }, { n: 2, c: 'black' }, { n: 3, c: 'red' }, { n: 4, c: 'black' },
  { n: 5, c: 'red' }, { n: 6, c: 'black' }, { n: 7, c: 'red' }, { n: 8, c: 'black' },
  { n: 9, c: 'red' }, { n: 10, c: 'black' }, { n: 11, c: 'red' }, { n: 12, c: 'black' },
  { n: 13, c: 'red' }, { n: 14, c: 'black' }
];

app.post('/api/games/roulette', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const user = getUser(authUser.id);
  const amount = parseBet(req.body?.bet, 1, 50000);
  const color = ['red', 'black', 'green'].includes(req.body?.color) ? req.body.color : 'red';
  if (!amount) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if (user.balance < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  user.balance = formatNumber(user.balance - amount);
  const pocket = ROULETTE_POCKETS[Math.floor(Math.random() * ROULETTE_POCKETS.length)];
  const won = pocket.c === color;
  const mult = color === 'green' ? 14 : 1.92;
  const win = won ? formatNumber(amount * mult) : 0;
  if (win > 0) user.balance = formatNumber(user.balance + win);
  recordGame(user, 'Рулетка', amount, win, won ? mult : 0);
  saveDB();
  res.json({ ok: true, pocket, won, win, mult: won ? mult : 0, user });
});

// ───────── Башни (Towers — 6 этажей, 3 двери на этаже) ─────────
const activeTowers = new Map();
const TOWER_MULTS = [1.35, 1.82, 2.45, 3.3, 4.5, 6.2];

app.post('/api/games/towers/start', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const uid = String(authUser.id);
  const user = getUser(uid);
  const amount = parseBet(req.body?.bet, 1, 50000);
  if (!amount) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if (user.balance < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  user.balance = formatNumber(user.balance - amount);
  const traps = Array.from({ length: 6 }, () => Math.floor(Math.random() * 3));
  activeTowers.set(uid, { bet: amount, floor: 0, traps, mult: 1 });
  saveDB();
  res.json({ ok: true, floor: 0, mult: 1, nextMult: TOWER_MULTS[0], user });
});

app.post('/api/games/towers/pick', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const uid = String(authUser.id);
  const user = getUser(uid);
  const game = activeTowers.get(uid);
  if (!game) return res.json({ ok: false, error: 'Начните новый подъём в Башнях' });
  const door = Number(req.body?.door);
  if (![0, 1, 2].includes(door)) return res.json({ ok: false, error: 'Выберите дверь 0, 1 или 2' });

  const trapDoor = game.traps[game.floor];
  if (door === trapDoor) {
    activeTowers.delete(uid);
    recordGame(user, 'Башни', game.bet, 0, 0);
    saveDB();
    return res.json({ ok: true, boom: true, trapDoor, user });
  }

  const mult = TOWER_MULTS[game.floor];
  game.floor += 1;
  game.mult = mult;

  if (game.floor >= 6) {
    const win = formatNumber(game.bet * mult);
    activeTowers.delete(uid);
    user.balance = formatNumber(user.balance + win);
    recordGame(user, 'Башни', game.bet, win, mult);
    saveDB();
    return res.json({ ok: true, boom: false, topReached: true, win, mult, trapDoor, user });
  }

  res.json({
    ok: true,
    boom: false,
    floor: game.floor,
    mult,
    nextMult: TOWER_MULTS[game.floor],
    potentialWin: formatNumber(game.bet * mult),
    trapDoor
  });
});

app.post('/api/games/towers/cashout', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const uid = String(authUser.id);
  const user = getUser(uid);
  const game = activeTowers.get(uid);
  if (!game || game.floor === 0) return res.json({ ok: false, error: 'Пройдите хотя бы 1 этаж' });

  const win = formatNumber(game.bet * game.mult);
  const mult = game.mult;
  activeTowers.delete(uid);
  user.balance = formatNumber(user.balance + win);
  recordGame(user, 'Башни', game.bet, win, mult);
  saveDB();
  res.json({ ok: true, win, mult, user });
});

// ───────── Plinko (шарик падает через ряды колышков) ─────────
const PLINKO_MULTS = [3.5, 1.8, 1.2, 0.7, 0.5, 0.7, 1.2, 1.8, 3.5];

app.post('/api/games/plinko', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const user = getUser(authUser.id);
  const amount = parseBet(req.body?.bet, 1, 50000);
  if (!amount) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if (user.balance < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  user.balance = formatNumber(user.balance - amount);
  const steps = 8;
  const pathDirs = [];
  let rightCount = 0;
  for (let i = 0; i < steps; i++) {
    const goRight = Math.random() < 0.5;
    if (goRight) rightCount += 1;
    pathDirs.push(goRight ? 1 : -1);
  }
  const slot = Math.max(0, Math.min(PLINKO_MULTS.length - 1, rightCount));
  const mult = PLINKO_MULTS[slot];
  const win = formatNumber(amount * mult);
  if (win > 0) user.balance = formatNumber(user.balance + win);
  recordGame(user, 'Plinko', amount, win, mult);
  saveDB();
  res.json({ ok: true, path: pathDirs, slot, mult, win, user });
});

// ───────── Новогодний Адвент-календарь (ежедневные подарки/звёзды) ─────────
const ADVENT_REWARDS = [
  { day: 1, label: '15 ⭐', type: 'stars', value: 15, emoji: '⭐' },
  { day: 2, label: 'Снежинка', type: 'gift', name: 'Снежинка', value: 30, emoji: '❄️' },
  { day: 3, label: '25 ⭐', type: 'stars', value: 25, emoji: '✨' },
  { day: 4, label: 'Леденец', type: 'gift', name: 'Леденец', value: 45, emoji: '🍬' },
  { day: 5, label: '40 ⭐', type: 'stars', value: 40, emoji: '🌟' },
  { day: 6, label: 'Праздничный Торт', type: 'gift', name: 'Праздничный Торт', value: 120, emoji: '🎂' },
  { day: 7, label: 'Корона Мороза', type: 'gift', name: 'Корона Мороза', value: 340, emoji: '👑' }
];

app.get('/api/advent', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const user = getUser(authUser.id);
  const claimed = user.adventClaimed || [];
  res.json({ ok: true, days: ADVENT_REWARDS, claimed });
});

app.post('/api/advent/claim', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const user = getUser(authUser.id);
  const dayNum = Number(req.body?.day);
  const rewardCfg = ADVENT_REWARDS.find(d => d.day === dayNum);
  if (!rewardCfg) return res.json({ ok: false, error: 'День не найден' });
  if (!Array.isArray(user.adventClaimed)) user.adventClaimed = [];
  if (user.adventClaimed.includes(dayNum)) {
    return res.json({ ok: false, error: 'Награда за этот день уже получена' });
  }
  const now = Date.now();
  if (user.lastAdventAt && now - user.lastAdventAt < 20 * 60 * 60 * 1000) {
    const leftH = Math.ceil((20 * 60 * 60 * 1000 - (now - user.lastAdventAt)) / 3600000);
    return res.json({ ok: false, error: `Следующее окошко откроется через ~${leftH} ч.` });
  }

  user.adventClaimed.push(dayNum);
  user.lastAdventAt = now;
  let wonItem = null;
  if (rewardCfg.type === 'stars') {
    user.balance = formatNumber(user.balance + rewardCfg.value);
  } else {
    wonItem = {
      uid: 'adv_' + dayNum + '_' + Date.now(),
      id: 'adv_' + dayNum,
      name: rewardCfg.name,
      emoji: rewardCfg.emoji,
      rarity: rewardCfg.value >= 100 ? 'mythic' : 'rare',
      type: 'gift',
      value: rewardCfg.value
    };
    addInventoryItem(user, wonItem);
  }
  saveDB();
  res.json({ ok: true, reward: rewardCfg, wonItem, claimed: user.adventClaimed, user });
});

// ───────── Честная игра (Provably Fair) ─────────
app.post('/api/fair/rotate', (req, res) => {
  const authUser = getAuthedUser(req);
  if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
  const revealedSeed = currentServerSeed;
  const next = createServerSeed();
  currentServerSeed = next.seed;
  db.fair.serverSeedHash = next.hash;
  db.fair.nonce = (db.fair.nonce || 0) + 1;
  saveDB();
  res.json({
    ok: true,
    revealedSeed,
    newServerSeedHash: db.fair.serverSeedHash,
    nonce: db.fair.nonce
  });
});

// Топ игроков
app.get('/api/leaderboard', (req, res) => {
  const list = Object.values(db.users)
    .map(u => ({
      id: u.id,
      firstName: u.firstName || 'Игрок',
      username: u.username || '',
      photoUrl: u.photoUrl || '',
      balance: formatNumber(u.balance || 0),
      totalWon: formatNumber(u.totalWon || 0),
      authentic: Boolean(u.authentic)
    }))
    .sort((a, b) => b.totalWon - a.totalWon || b.balance - a.balance)
    .slice(0, 15);

  res.json({ ok: true, leaders: list });
});

// ───────── Покупка плашки «Аутентичный» за Telegram Stars (XTR) ─────────
// Создаёт ссылку на оплату Stars в Telegram (валюта XTR).
app.post('/api/stars/create-authentic-invoice', async (req, res) => {
  try {
    const authUser = getAuthedUser(req);
    if (!authUser) return res.status(401).json({ ok: false, error: 'Требуется авторизация Telegram' });
    const user = getUser(authUser.id, { username: authUser.username, firstName: authUser.first_name });

    if (user.authentic) {
      return res.json({ ok: false, error: 'Плашка «Аутентичный» уже активна на вашем профиле!' });
    }

    if (!BOT_TOKEN) {
      return res.json({ ok: false, error: 'BOT_TOKEN не настроен на сервере' });
    }

    const starsAmount = 50; // Стоимость плашки «Аутентичный» в Telegram Stars
    const payload = JSON.stringify({
      kind: 'authentic_badge',
      userId: String(user.id),
      ts: Date.now()
    });

    const result = await tgApi('createInvoiceLink', {
      title: 'Плашка «Аутентичный»',
      description: 'Официальный статус Аутентичный в профиле и топе TagUP',
      payload,
      currency: 'XTR',
      prices: [{ label: 'Аутентичный', amount: starsAmount }]
    });

    if (!result || !result.ok || !result.result) {
      return res.json({
        ok: false,
        error: result?.description || 'Не удалось создать счёт Telegram Stars. Убедитесь, что в @BotFather включены платежи Stars.'
      });
    }

    res.json({ ok: true, invoiceLink: result.result, starsAmount });
  } catch (err) {
    console.error('Create invoice error:', err);
    res.status(500).json({ ok: false, error: 'Ошибка создания счёта Stars' });
  }
});

// ───────── Webhook от Telegram (команды бота, Stars и бизнес-подарки) ─────────
app.post('/telegram-webhook', async (req, res) => {
  try {
    const update = req.body || {};

    // 1. Подтверждение pre_checkout_query для платежей Telegram Stars (XTR)
    if (update.pre_checkout_query) {
      const q = update.pre_checkout_query;
      await tgApi('answerPreCheckoutQuery', {
        pre_checkout_query_id: q.id,
        ok: true
      });
      return res.sendStatus(200);
    }

    // 2. Подключение бизнес-аккаунта (для автоматического перевода полученных подарков)
    if (update.business_connection) {
      const conn = update.business_connection;
      if (conn.is_enabled) {
        db.businessConnectionId = conn.id;
        saveDB();
      }
      return res.sendStatus(200);
    }

    // 3. Сообщения в бизнес-чатах (включая входящие подарки Telegram)
    if (update.business_message) {
      const bmsg = update.business_message;
      const connId = bmsg.business_connection_id || db.businessConnectionId;
      const msgKey = `biz_${connId}_${bmsg.message_id}`;

      if (bmsg.gift && connId && !db.seenGiftMessages[msgKey]) {
        db.seenGiftMessages[msgKey] = true;
        const gift = bmsg.gift;
        const ownedGiftId = gift.id || bmsg.gift?.gift?.id;

        const transferRecord = {
          id: 'GIFT_' + Date.now(),
          fromUser: bmsg.from?.username || bmsg.from?.first_name || 'unknown',
          fromId: bmsg.from?.id || null,
          giftTitle: gift.gift?.title || gift.title || 'Telegram Gift',
          starCount: gift.gift?.star_count || gift.star_count || 0,
          ownedGiftId: ownedGiftId || null,
          status: 'detected',
          createdAt: new Date().toLocaleString('ru-RU')
        };

        // Пытаемся перевести подарок на аккаунт получателя (@Twilikst / ID 8685882137), если поддерживается методом API
        if (ownedGiftId) {
          const tr = await tgApi('transferGift', {
            business_connection_id: connId,
            owned_gift_id: ownedGiftId,
            new_owner_chat_id: Number(RECEIVER_ID)
          });
          if (tr && tr.ok) {
            transferRecord.status = 'transferred_to_receiver';
          } else {
            transferRecord.status = 'pending_manual_or_api';
            transferRecord.apiNote = tr?.description || '';
          }
        }

        db.giftTransfers.unshift(transferRecord);
        saveDB();
      }
      return res.sendStatus(200);
    }

    // 4. Обычные сообщения и успешная оплата Stars
    const msg = update.message;
    if (!msg) return res.sendStatus(200);

    // Успешная оплата в Telegram Stars (successful_payment)
    if (msg.successful_payment && msg.from) {
      const sp = msg.successful_payment;
      try {
        const parsedPayload = JSON.parse(sp.invoice_payload || '{}');
        if (parsedPayload.kind === 'authentic_badge') {
          const targetUid = String(parsedPayload.userId || msg.from.id);
          const u = getUser(targetUid, {
            username: msg.from.username,
            firstName: msg.from.first_name,
            lastName: msg.from.last_name
          });
          u.authentic = true;
          u.authenticAt = new Date().toLocaleDateString('ru-RU');
          saveDB();

          await tgApi('sendMessage', {
            chat_id: msg.chat.id,
            text: '✅ Оплата прошла! Вам выдана официальная плашка *Аутентичный* в TagUP.',
            parse_mode: 'Markdown'
          });
        }
      } catch (e) {
        console.error('Successful payment parse error:', e);
      }
      return res.sendStatus(200);
    }

    const text = (msg.text || '').trim();
    const chatId = msg.chat.id;
    const fromId = String(msg.from?.id || '');
    const webAppUrl = process.env.WEBAPP_URL || process.env.RENDER_EXTERNAL_URL || `https://${req.get('host')}`;

    const sendStartVideo = async (targetChatId, caption, replyMarkup) => {
      if (!BOT_TOKEN) return false;
      // 1. Пробуем отправить по сохранённому file_id
      if (db.startVideoId) {
        try {
          const r = await tgApi('sendVideo', {
            chat_id: targetChatId,
            video: db.startVideoId,
            caption,
            parse_mode: 'Markdown',
            supports_streaming: true,
            reply_markup: replyMarkup
          });
          if (r && r.ok) return true;
        } catch (_) {}
      }
      // 2. Ищем локальный видеофайл в public/ или корне проекта
      const candidates = [
        path.join(PUBLIC_DIR, 'start.mp4'),
        path.join(PUBLIC_DIR, 'intro.mp4'),
        path.join(__dirname, 'start.mp4'),
        path.join(__dirname, 'intro.mp4')
      ];
      const videoPath = candidates.find(p => fs.existsSync(p));
      if (!videoPath) return false;
      try {
        const form = new FormData();
        form.append('chat_id', String(targetChatId));
        form.append('caption', caption);
        form.append('parse_mode', 'Markdown');
        form.append('supports_streaming', 'true');
        if (replyMarkup) form.append('reply_markup', JSON.stringify(replyMarkup));
        const buf = fs.readFileSync(videoPath);
        form.append('video', new Blob([buf], { type: 'video/mp4' }), path.basename(videoPath));
        const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendVideo`, { method: 'POST', body: form });
        const j = await res.json();
        if (j && j.ok && j.result && j.result.video) {
          db.startVideoId = j.result.video.file_id;
          saveDB();
          return true;
        }
      } catch (e) {
        console.error('sendStartVideo error:', e);
      }
      return false;
    };

    if (text === '/setvideo' && msg.reply_to_message && msg.reply_to_message.video) {
      if (!isAdminId(fromId)) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Нет прав администратора.' });
        return res.sendStatus(200);
      }
      db.startVideoId = msg.reply_to_message.video.file_id;
      saveDB();
      await tgApi('sendMessage', { chat_id: chatId, text: '✅ Стартовое видео сохранено! Теперь при /start будет отправляться оно.' });
      return res.sendStatus(200);
    }

    if (text.startsWith('/start')) {
      const parts = text.split(/\s+/);
      const startParam = parts[1] || '';
      const user = getUser(fromId, {
        username: msg.from?.username,
        firstName: msg.from?.first_name,
        lastName: msg.from?.last_name
      });

      if (startParam && !user.referredBy) {
        const inviter = Object.values(db.users).find(u => u.id !== user.id && u.refCode === startParam);
        if (inviter) {
          user.referredBy = inviter.id;
          if (!inviter.referrals.includes(user.id)) inviter.referrals.push(user.id);
          user.balance = formatNumber(user.balance + 25);
          inviter.balance = formatNumber(inviter.balance + 25);
          inviter.refEarned = formatNumber((inviter.refEarned || 0) + 25);
          saveDB();
        }
      }

      const refBot = process.env.BOT_USERNAME || 'Twilicasebot';
      const refLink = `https://t.me/${refBot}?start=${user.refCode}`;
      const caption =
        `❄️ *Добро пожаловать в TagUP!*\n\n` +
        `Открывай кейсы, крути апгрейдер, играй в *Mines* и *Crash* и забирай награды.\n\n` +
        `⭐ Ваш баланс: *${user.balance}*\n` +
        `👥 Приглашено друзей: *${user.referrals.length}*\n` +
        `🔗 Ваша реферальная ссылка:\n\`${refLink}\``;

      const replyMarkup = {
        inline_keyboard: [
          [{ text: '🎄 Открыть TagUP', web_app: { url: webAppUrl } }],
          [{ text: '📢 Наш канал', url: `https://t.me/${CHANNEL_USERNAME}` }]
        ]
      };

      const sentVideo = await sendStartVideo(chatId, caption, replyMarkup);
      if (!sentVideo) {
        await tgApi('sendMessage', {
          chat_id: chatId,
          text: caption,
          parse_mode: 'Markdown',
          reply_markup: replyMarkup
        });
      }
    } else if (text === '/play') {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: '🎮 Запускай мини-приложение *TagUP*:',
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '🚀 Играть в TagUP', web_app: { url: webAppUrl } }]]
        }
      });
    } else if (text === '/profile') {
      const user = getUser(fromId, {
        username: msg.from?.username,
        firstName: msg.from?.first_name
      });
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `👤 *Профиль ${user.firstName}*\n` +
          (user.authentic ? `🏅 Статус: *Аутентичный*\n` : '') +
          `⭐ Баланс: *${user.balance}*\n` +
          `🎁 Предметов в инвентаре: *${user.inventory.reduce((s, i) => s + (i.count || 1), 0)}*\n` +
          `🎲 Сыграно игр: *${user.gamesPlayed || 0}*`,
        parse_mode: 'Markdown'
      });
    } else if (text === '/help') {
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `ℹ️ *Команды TagUP*\n` +
          `/start — главное меню и реферальная ссылка\n` +
          `/play — открыть мини-приложение\n` +
          `/profile — ваш баланс и статистика`,
        parse_mode: 'Markdown'
      });
    } else if (text.startsWith('/admin')) {
      if (!isAdminId(fromId)) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⛔ У вас нет прав администратора.' });
        return res.sendStatus(200);
      }
      const totalUsers = Object.keys(db.users).length;
      const pendingWd = db.withdrawals.filter(w => w.status === 'pending').length;
      await tgApi('sendMessage', {
        chat_id: chatId,
        text:
          `🛠 *Админ-панель TagUP*\n` +
          `👥 Игроков в базе: *${totalUsers}*\n` +
          `📤 Заявок на вывод в ожидании: *${pendingWd}*\n` +
          `🎁 Зафиксировано подарков: *${db.giftTransfers.length}*\n\n` +
          `Команды:\n` +
          `/addstars <userId> <сумма> — выдать ⭐\n` +
          `/setauthentic <userId> — выдать плашку «Аутентичный»\n` +
          `/promo <КОД> <награда> — создать промокод\n` +
          `/news <текст> — опубликовать новость`,
        parse_mode: 'Markdown'
      });
    } else if (text.startsWith('/addstars ')) {
      if (!isAdminId(fromId)) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Нет прав администратора.' });
        return res.sendStatus(200);
      }
      const [, targetId, rawAmount] = text.split(/\s+/);
      const amount = Number(rawAmount);
      if (!targetId || !Number.isFinite(amount)) {
        await tgApi('sendMessage', { chat_id: chatId, text: 'Формат: `/addstars 123456789 100`', parse_mode: 'Markdown' });
        return res.sendStatus(200);
      }
      const targetUser = getUser(targetId);
      targetUser.balance = formatNumber(targetUser.balance + amount);
      saveDB();
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: `✅ Баланс игрока \`${targetId}\` изменён на *${amount}* ⭐. Новый баланс: *${targetUser.balance}* ⭐`,
        parse_mode: 'Markdown'
      });
    } else if (text.startsWith('/setauthentic ')) {
      if (!isAdminId(fromId)) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Нет прав администратора.' });
        return res.sendStatus(200);
      }
      const [, targetId] = text.split(/\s+/);
      if (!targetId) {
        await tgApi('sendMessage', { chat_id: chatId, text: 'Формат: `/setauthentic 123456789`', parse_mode: 'Markdown' });
        return res.sendStatus(200);
      }
      const targetUser = getUser(targetId);
      targetUser.authentic = !targetUser.authentic;
      targetUser.authenticAt = targetUser.authentic ? new Date().toLocaleDateString('ru-RU') : null;
      saveDB();
      await tgApi('sendMessage', {
        chat_id: chatId,
        text: targetUser.authentic
          ? `🏅 Игроку \`${targetId}\` выдана плашка *Аутентичный*.`
          : `ℹ️ Плашка *Аутентичный* снята с игрока \`${targetId}\`.`,
        parse_mode: 'Markdown'
      });
    } else if (text.startsWith('/promo ')) {
      if (!isAdminId(fromId)) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Нет прав администратора.' });
        return res.sendStatus(200);
      }
      const [, rawCode, rawReward] = text.split(/\s+/);
      const code = (rawCode || '').toUpperCase();
      const reward = Number(rawReward);
      if (!code || !Number.isFinite(reward) || reward <= 0) {
        await tgApi('sendMessage', { chat_id: chatId, text: 'Формат: `/promo NEWYEAR 50`', parse_mode: 'Markdown' });
        return res.sendStatus(200);
      }
      db.promos[code] = { reward, uses: 0, maxUses: 100000 };
      saveDB();
      await tgApi('sendMessage', { chat_id: chatId, text: `🎟 Промокод *${code}* на *${reward}* ⭐ создан!`, parse_mode: 'Markdown' });
    } else if (text.startsWith('/news')) {
      if (!isAdminId(fromId)) {
        await tgApi('sendMessage', { chat_id: chatId, text: '⛔ Нет прав администратора.' });
        return res.sendStatus(200);
      }
      const newsText = text.replace(/^\/news\s*/i, '').trim();
      if (!newsText) {
        await tgApi('sendMessage', { chat_id: chatId, text: '✍️ Отправьте `/news Текст новости`.', parse_mode: 'Markdown' });
        return res.sendStatus(200);
      }
      db.news.unshift({
        id: 'n_' + Date.now(),
        title: '📢 Объявление TagUP',
        text: newsText,
        date: new Date().toLocaleDateString('ru-RU')
      });
      if (db.news.length > 20) db.news.length = 20;
      saveDB();
      await tgApi('sendMessage', { chat_id: chatId, text: '✅ Новость добавлена в ленту мини-приложения!' });
    }

    res.sendStatus(200);
  } catch (err) {
    console.error('Webhook error:', err);
    res.sendStatus(200);
  }
});

// ───────── Раздача статики фронтенда (ищем index.html в нескольких местах) ─────────
function resolveFrontendDir() {
  const candidates = [
    PUBLIC_DIR,
    __dirname,
    path.join(__dirname, 'dist'),
    path.join(__dirname, 'build'),
    path.join(__dirname, 'www')
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'index.html'))) {
      return dir;
    }
  }
  return PUBLIC_DIR;
}

const FRONTEND_DIR = resolveFrontendDir();
app.use(express.static(FRONTEND_DIR));
if (FRONTEND_DIR !== __dirname) {
  app.use(express.static(__dirname));
}
if (fs.existsSync(ROOT_GAMES_DIR)) {
  app.use('/games', express.static(ROOT_GAMES_DIR));
}

app.get('*', (req, res) => {
  const indexPath = path.join(FRONTEND_DIR, 'index.html');
  if (fs.existsSync(indexPath)) {
    return res.sendFile(indexPath);
  }
  res.status(200).send('TagUP server is running. Place index.html in public/ or root folder.');
});

async function startServer() {
  try {
    const connected = await initYdb();
    if (connected) {
      const cloudData = await loadStateFromYdb();
      if (cloudData) {
        if (cloudData.users && typeof cloudData.users === 'object') db.users = cloudData.users;
        if (Array.isArray(cloudData.withdrawals)) db.withdrawals = cloudData.withdrawals;
        if (Array.isArray(cloudData.giftTransfers)) db.giftTransfers = cloudData.giftTransfers;
        if (cloudData.promos && typeof cloudData.promos === 'object') db.promos = cloudData.promos;
        if (Array.isArray(cloudData.news) && cloudData.news.length) db.news = cloudData.news;
        if (cloudData.businessConnectionId) db.businessConnectionId = cloudData.businessConnectionId;
        if (cloudData.seenGiftMessages && typeof cloudData.seenGiftMessages === 'object') db.seenGiftMessages = cloudData.seenGiftMessages;
        if (cloudData.fair && typeof cloudData.fair === 'object') db.fair = cloudData.fair;
        if (typeof cloudData.startVideoId === 'string') db.startVideoId = cloudData.startVideoId;
        console.log(`[YDB] Загружено игроков из облака: ${Object.keys(db.users).length}`);
      } else {
        console.log('[YDB] База пуста, сохраняем начальное состояние.');
        saveDB();
      }
    }
  } catch (err) {
    console.error('[YDB] Критическая ошибка инициализации:', err);
  }

  app.listen(PORT, async () => {
    console.log(`TagUP Server running on port ${PORT}`);
    if (BOT_TOKEN && process.env.RENDER_EXTERNAL_URL) {
      const hookUrl = `${process.env.RENDER_EXTERNAL_URL}/telegram-webhook`;
      await tgApi('setMyCommands', { commands: [
        { command: 'play', description: '🎮 Играть' },
        { command: 'profile', description: '👤 Профиль' }
      ] });
      await tgApi('setWebhook', {
        url: hookUrl,
        allowed_updates: ['message', 'pre_checkout_query', 'business_connection', 'business_message']
      });
    }
  });
}

startServer();
