const express = require('express');
const fs = require('fs');
const path = require('path');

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
    // Режим разработки без токена: подпись проверить нечем.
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
  // Подменяем любые «чужие» идентификаторы на проверенный.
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

const DB_FILE = path.join(__dirname, 'db.json');

let db = {
  users: {},
  withdrawals: [],
  giftTransfers: [],
  promos: {},
  liveFeed: [],
  news: [
    {
      id: 'init-1',
      text: 'Новогодний сезон TagUP открыт! Магазин NFT, честный апгрейд, кейсы, Самолёт и Корова (RugPull).',
      photo: '',
      createdAt: Date.now()
    }
  ]
};

if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (loaded.users && typeof loaded.users === 'object') db.users = loaded.users;
    if (Array.isArray(loaded.withdrawals)) db.withdrawals = loaded.withdrawals;
    if (Array.isArray(loaded.giftTransfers)) db.giftTransfers = loaded.giftTransfers;
    if (loaded.promos && typeof loaded.promos === 'object') db.promos = loaded.promos;
    if (Array.isArray(loaded.news) && loaded.news.length) db.news = loaded.news;
    if (loaded.businessConnectionId) db.businessConnectionId = loaded.businessConnectionId;
    if (loaded.seenGiftMessages && typeof loaded.seenGiftMessages === 'object') db.seenGiftMessages = loaded.seenGiftMessages;
  } catch (e) {
    console.error('Ошибка чтения db.json:', e);
  }
}

function saveDB() {
  try {
    const payload = JSON.stringify(
      {
        users: db.users,
        withdrawals: db.withdrawals,
        giftTransfers: db.giftTransfers,
        promos: db.promos,
        news: db.news,
        businessConnectionId: db.businessConnectionId || null,
        seenGiftMessages: db.seenGiftMessages || {}
      },
      null,
      2
    );
    const tmpFile = `${DB_FILE}.tmp`;
    fs.writeFileSync(tmpFile, payload, 'utf8');
    fs.renameSync(tmpFile, DB_FILE);
  } catch (e) {
    console.error('Ошибка записи db.json:', e);
  }
}

function isAdminUser(uid) {
  return ADMIN_IDS.includes(String(uid || ''));
}

const rateBuckets = new Map();
function allowRate(key, gapMs = 200) {
  const now = Date.now();
  const prev = rateBuckets.get(key) || 0;
  if (now - prev < gapMs) return false;
  rateBuckets.set(key, now);
  return true;
}

function rejectIfBanned(user, res) {
  if (user && user.banned) {
    res.status(403).json({
      ok: false,
      banned: true,
      banReason: user.banReason || 'Нарушение правил',
      error: 'Аккаунт заблокирован'
    });
    return true;
  }
  return false;
}

function formatTitleFromSlug(slug) {
  if (String(slug).toLowerCase() === 'stickrun') return 'StickRun';
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

function scanGamesDirectory(dirPath, playersMap, seenSlugs) {
  const found = [];
  if (!fs.existsSync(dirPath)) return found;

  const iconNames = ['icon.png', 'icon.jpg', 'icon.jpeg', 'icon.webp', 'icon.svg', 'icon.gif'];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory()) {
      const slug = entry.name;
      if (!/^[a-zA-Z0-9_-]+$/.test(slug) || seenSlugs.has(slug)) continue;

      const gameDir = path.join(dirPath, slug);
      const files = fs.readdirSync(gameDir);

      let meta = {};
      for (const metaName of ['game.json', 'meta.json']) {
        const metaPath = path.join(gameDir, metaName);
        if (fs.existsSync(metaPath)) {
          try {
            meta = { ...meta, ...JSON.parse(fs.readFileSync(metaPath, 'utf8')) };
          } catch (e) {
            console.error(`Ошибка ${metaName} в игре ${slug}:`, e);
          }
        }
      }

      const htmlFile = files.includes('index.html')
        ? 'index.html'
        : files.find(f => f.toLowerCase().endsWith('.html'));
      if (!htmlFile) continue;

      seenSlugs.add(slug);

      const foundIcon = iconNames.find(name => files.includes(name));
      const iconUrl = meta.icon
        ? (String(meta.icon).startsWith('http') || String(meta.icon).startsWith('/')
            ? String(meta.icon)
            : `/games/${slug}/${String(meta.icon).replace(/^\/+/, '')}`)
        : foundIcon
          ? `/games/${slug}/${foundIcon}`
          : '';

      found.push({
        id: `custom_${slug}`,
        slug,
        title: String(meta.title || formatTitleFromSlug(slug)).slice(0, 60),
        badge: String(meta.badge || 'NEW').slice(0, 16),
        category: String(meta.category || 'custom').slice(0, 24),
        description: String(meta.description || '').slice(0, 160),
        icon: iconUrl,
        url: `/games/${slug}/${htmlFile}`,
        players: playersMap[slug] || 0
      });
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.html')) {
      const slug = entry.name.replace(/\.html$/i, '');
      if (!/^[a-zA-Z0-9_-]+$/.test(slug) || seenSlugs.has(slug)) continue;

      seenSlugs.add(slug);
      found.push({
        id: `custom_${slug}`,
        slug,
        title: formatTitleFromSlug(slug).slice(0, 60),
        badge: 'NEW',
        category: 'custom',
        description: '',
        icon: '',
        url: `/games/${entry.name}`,
        players: playersMap[slug] || 0
      });
    }
  }

  return found;
}

function loadCustomGames() {
  try {
    const playersMap = computeRealGamePlayers();
    const seenSlugs = new Set();
    const fromPublic = scanGamesDirectory(PUBLIC_GAMES_DIR, playersMap, seenSlugs);
    const fromRoot = scanGamesDirectory(ROOT_GAMES_DIR, playersMap, seenSlugs);
    return [...fromPublic, ...fromRoot];
  } catch (e) {
    console.error('Ошибка чтения папок игр:', e);
    return [];
  }
}

async function tgApi(method, body = {}) {
  if (!BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN не задан в Render' };
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

async function getTelegramFileUrl(fileId) {
  // Раньше тут возвращалась ссылка с BOT_TOKEN внутри — её видели все игроки.
  // Теперь отдаём внутренний адрес-прокси, токен наружу не уходит.
  if (!fileId || !BOT_TOKEN) return '';
  return `/api/file/${encodeURIComponent(fileId)}`;
}

app.get('/api/file/:fileId', async (req, res) => {
  try {
    const info = await tgApi('getFile', { file_id: req.params.fileId });
    if (!info.ok || !info.result || !info.result.file_path) return res.sendStatus(404);
    const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${info.result.file_path}`);
    if (!r.ok) return res.sendStatus(404);
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('Content-Type', r.headers.get('content-type') || 'application/octet-stream');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.sendStatus(500);
  }
});

const TG_GIFTS_CATALOG = [
  { id: 'g_heart', name: 'Love Heart', emoji: '💘', stars: 25, value: 25, category: 'all', badge: '' },
  { id: 'g_bear', name: 'Teddy Bear', emoji: '🧸', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_rose', name: 'Red Rose', emoji: '🌹', stars: 75, value: 75, category: 'all', badge: '' },
  { id: 'g_rocket', name: 'Holiday Rocket', emoji: '🚀', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_cake', name: 'Festive Cake', emoji: '🎂', stars: 150, value: 150, category: 'all', badge: '' },
  { id: 'g_cup', name: 'Golden Cup', emoji: '🏆', stars: 250, value: 250, category: 'all', badge: '' },
  { id: 'g_ring', name: 'Royal Ring', emoji: '💍', stars: 400, value: 400, category: 'all', badge: '' },
  { id: 'g_diamond', name: 'Ice Diamond', emoji: '💎', stars: 600, value: 600, category: 'all', badge: '' },
  { id: 'c_santa', name: 'Santa Hat', emoji: '🎅', stars: 900, value: 900, category: 'collectible', badge: 'NEON' },
  { id: 'c_lantern', name: 'Winter Lantern', emoji: '🏮', stars: 1400, value: 1400, category: 'collectible', badge: 'NEON' },
  { id: 'c_snowglobe', name: 'Snow Globe', emoji: '🔮', stars: 2500, value: 2500, category: 'collectible', badge: 'RARE' },
  { id: 'c_crown', name: 'Frost Crown', emoji: '👑', stars: 5000, value: 5000, category: 'collectible', badge: 'VIP' }
];

async function checkChannelSubscription(userId) {
  if (!/^\d+$/.test(String(userId))) {
    return { ok: false, error: 'Проверка подписки доступна только для аккаунтов Telegram' };
  }
  const resp = await tgApi('getChatMember', {
    chat_id: `@${CHANNEL_USERNAME}`,
    user_id: Number(userId)
  });

  if (!resp.ok || !resp.result) {
    return {
      ok: false,
      error: 'Бот не может проверить канал @tagenup. Убедитесь, что бот добавлен в канал.'
    };
  }

  const status = resp.result.status;
  const subscribed = ['creator', 'administrator', 'member'].includes(status);
  return { ok: true, subscribed, status };
}

function ensureUser(id, profile = {}) {
  const uid = String(id).slice(0, 64);
  if (!db.users[uid]) {
    db.users[uid] = {
      id: uid,
      username: String(profile.username || '').slice(0, 64),
      first_name: String(profile.first_name || 'Игрок').slice(0, 64),
      photo_url: String(profile.photo_url || '').slice(0, 300),
      balance: uid === 'guest_demo' ? 500 : 100,
      banned: false,
      banReason: '',
      gamesPlayed: 0,
      winsCount: 0,
      turnover: 0,
      bestWin: 0,
      bestGame: 'Апгрейд',
      gameCounts: {},
      gifts: [],
      usedPromos: [],
      channelTaskClaimed: false,
      referrals: [],
      referredBy: null,
      lastDaily: 0,
      lastSeen: Date.now(),
      createdAt: Date.now()
    };
  } else {
    if (profile.first_name) db.users[uid].first_name = String(profile.first_name).slice(0, 64);
    if (profile.username) db.users[uid].username = String(profile.username).slice(0, 64);
    if (profile.photo_url) db.users[uid].photo_url = String(profile.photo_url).slice(0, 300);
    if (typeof db.users[uid].banned !== 'boolean') db.users[uid].banned = false;
    if (typeof db.users[uid].banReason !== 'string') db.users[uid].banReason = '';
    if (typeof db.users[uid].gamesPlayed !== 'number') db.users[uid].gamesPlayed = 0;
    if (typeof db.users[uid].winsCount !== 'number') db.users[uid].winsCount = 0;
    if (typeof db.users[uid].turnover !== 'number') db.users[uid].turnover = 0;
    if (typeof db.users[uid].bestWin !== 'number') db.users[uid].bestWin = 0;
    if (!db.users[uid].bestGame) db.users[uid].bestGame = 'Апгрейд';
    if (!db.users[uid].gameCounts || typeof db.users[uid].gameCounts !== 'object') db.users[uid].gameCounts = {};
    if (!Array.isArray(db.users[uid].gifts)) db.users[uid].gifts = [];
    if (!Array.isArray(db.users[uid].usedPromos)) db.users[uid].usedPromos = [];
    if (typeof db.users[uid].channelTaskClaimed !== 'boolean') db.users[uid].channelTaskClaimed = false;
    if (!Array.isArray(db.users[uid].referrals)) db.users[uid].referrals = [];
    db.users[uid].lastSeen = Date.now();
  }
  return db.users[uid];
}

function createOrUpdatePromo(rawCode, amount, maxUses = 50) {
  const code = String(rawCode || '').trim().toUpperCase().slice(0, 24);
  const reward = Number(amount);
  const limit = Math.max(1, Math.min(10000, parseInt(maxUses, 10) || 50));
  if (!code || !Number.isFinite(reward) || reward <= 0 || reward > 5000) {
    return { ok: false, error: 'Укажите промокод и сумму от 1 до 5000 ⭐' };
  }
  db.promos[code] = {
    code,
    amount: Math.round(reward * 100) / 100,
    maxUses: limit,
    uses: db.promos[code]?.uses || 0,
    createdAt: Date.now()
  };
  saveDB();
  return { ok: true, promo: db.promos[code], promos: Object.values(db.promos) };
}

function redeemPromoCode(userId, rawCode) {
  const user = db.users[String(userId || '')];
  if (!user) return { ok: false, error: 'Пользователь не найден' };
  if (user.banned) return { ok: false, banned: true, banReason: user.banReason, error: 'Аккаунт заблокирован' };

  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) return { ok: false, error: 'Введите промокод' };

  const promo = db.promos[code];
  if (!promo) return { ok: false, error: 'Промокод не найден' };

  if (user.usedPromos.includes(code)) {
    return { ok: false, error: 'Вы уже активировали этот промокод' };
  }
  if (promo.uses >= promo.maxUses) {
    return { ok: false, error: 'Лимит активаций промокода исчерпан' };
  }

  promo.uses += 1;
  user.usedPromos.push(code);
  user.balance = Math.round((user.balance + promo.amount) * 100) / 100;
  saveDB();

  return {
    ok: true,
    reward: promo.amount,
    balance: user.balance,
    code
  };
}

function computeRealGamePlayers() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  const activeSets = {
    upgrade: new Set(),
    mines: new Set(),
    cases: new Set(),
    plane: new Set(),
    cow: new Set()
  };

  for (const ev of db.liveFeed) {
    if (ev.time && ev.time >= cutoff) {
      const keyName = `${ev.user}_${ev.game}`;
      if (ev.game === 'Апгрейд') activeSets.upgrade.add(keyName);
      else if (ev.game === 'Мины') activeSets.mines.add(keyName);
      else if (ev.game === 'Кейсы') activeSets.cases.add(keyName);
      else if (ev.game === 'Самолёт' || ev.game === 'Самолётик') activeSets.plane.add(keyName);
      else if (ev.game === 'Корова') activeSets.cow.add(keyName);
      else if (ev.gameSlug) {
        if (!activeSets[ev.gameSlug]) activeSets[ev.gameSlug] = new Set();
        activeSets[ev.gameSlug].add(keyName);
      }
    }
  }

  const result = {};
  for (const [key, set] of Object.entries(activeSets)) {
    result[key] = set.size;
  }
  return result;
}

function applyReferral(inviterId, inviteeId) {
  const inviterUid = String(inviterId || '');
  const inviteeUid = String(inviteeId || '');
  if (!inviterUid || !inviteeUid || inviterUid === inviteeUid) return { applied: false };

  const inviter = db.users[inviterUid];
  const invitee = ensureUser(inviteeUid);

  if (!inviter || inviter.banned || invitee.banned) return { applied: false };
  if (invitee.referredBy) return { applied: false, reason: 'already_referred' };
  if (inviter.referrals.includes(inviteeUid)) return { applied: false, reason: 'duplicate' };

  invitee.referredBy = inviterUid;
  inviter.referrals.push(inviteeUid);
  inviter.balance = Math.round((inviter.balance + 30) * 100) / 100;
  saveDB();

  return { applied: true, reward: 30, inviter };
}

let botUsernameCache = '';
async function getBotUsername() {
  if (botUsernameCache) return botUsernameCache;
  const me = await tgApi('getMe', {});
  if (me.ok && me.result && me.result.username) {
    botUsernameCache = me.result.username;
  }
  return botUsernameCache || 'Twilicasebot';
}

function addNewsItem({ text, photo }) {
  const item = {
    id: 'news-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    text: String(text || '').trim().slice(0, 400),
    photo: photo ? String(photo).trim().slice(0, 300) : '',
    createdAt: Date.now()
  };
  db.news.unshift(item);
  if (db.news.length > 20) db.news.length = 20;
  saveDB();
  return item;
}

app.get('/api/games', (req, res) => {
  res.json({ ok: true, games: loadCustomGames() });
});

app.get('/api/players', (req, res) => {
  const list = Object.values(db.users || {})
    .sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0))
    .slice(0, 120)
    .map(u => ({
      id: String(u.id),
      first_name: u.first_name || 'Игрок',
      username: u.username || '',
      photo_url: u.photo_url || '',
      banned: Boolean(u.banned),
      banReason: u.banReason || ''
    }));
  res.json({ ok: true, players: list });
});

// Картинки настоящих подарков Telegram (миниатюры стикеров), кэш на 1 час.
let giftArtCache = { at: 0, list: [] };
async function loadGiftArt() {
  if (Date.now() - giftArtCache.at < 3600000) return giftArtCache.list;
  const r = await tgApi('getAvailableGifts', {});
  if (r.ok && r.result && Array.isArray(r.result.gifts)) {
    giftArtCache = {
      at: Date.now(),
      list: r.result.gifts.map(g => ({
        id: g.id,
        stars: g.star_count,
        emoji: g.sticker && g.sticker.emoji || '🎁',
        thumb: g.sticker && g.sticker.thumbnail ? `/api/file/${encodeURIComponent(g.sticker.thumbnail.file_id)}` : ''
      }))
    };
  }
  return giftArtCache.list;
}

app.get('/api/tg-gifts', async (req, res) => {
  // Подбираем к каждому подарку магазина картинку Telegram с ближайшей ценой.
  let art = [];
  try { art = await loadGiftArt(); } catch (e) {}
  const used = new Set();
  const gifts = TG_GIFTS_CATALOG.map(item => {
    const match = art
      .filter(a => a.thumb && !used.has(a.id))
      .sort((x, y) => Math.abs(x.stars - item.stars) - Math.abs(y.stars - item.stars))[0];
    if (match && Math.abs(match.stars - item.stars) <= Math.max(25, item.stars * 0.5)) {
      used.add(match.id);
      return { ...item, img: match.thumb };
    }
    return { ...item, img: '' };
  });
  res.json({ ok: true, gifts });
});

app.post('/api/shop/buy-nft', (req, res) => {
  const { userId, giftId } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
  if (rejectIfBanned(user, res)) return;

  const catalogItem = TG_GIFTS_CATALOG.find(g => g.id === giftId);
  if (!catalogItem) return res.status(404).json({ ok: false, error: 'NFT не найден' });

  const price = Number(catalogItem.stars || catalogItem.value || 50);
  if (user.balance < price) {
    return res.status(400).json({ ok: false, error: 'Недостаточно звёзд на балансе' });
  }

  user.balance = Math.round((user.balance - price) * 100) / 100;
  const boughtGift = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: catalogItem.id,
    name: catalogItem.name,
    emoji: catalogItem.emoji,
    stars: Number(catalogItem.stars),
    value: Number(catalogItem.value || catalogItem.stars),
    createdAt: Date.now()
  };

  user.gifts.unshift(boughtGift);
  if (user.gifts.length > 150) user.gifts.length = 150;
  saveDB();

  res.json({
    ok: true,
    balance: user.balance,
    gift: boughtGift,
    gifts: user.gifts
  });
});

// Подарки теперь зачисляются ТОЛЬКО автоматически, когда Telegram сообщает боту
// о реально полученном подарке (business_message → gift). Клиенту доверять нельзя:
// раньше любой мог вызвать этот метод и «создать» себе подарок на любую сумму.
app.post('/api/gifts/add-transfer', (req, res) => {
  res.json({
    ok: false,
    error: 'Отправьте подарок аккаунту @' + RECEIVER_USERNAME + ' в Telegram — он зачислится автоматически.',
    receiver: RECEIVER_USERNAME
  });
});

app.get('/api/gifts/receiver', (req, res) => {
  res.json({ ok: true, receiver: RECEIVER_USERNAME, url: `https://t.me/${RECEIVER_USERNAME}` });
});

app.post('/api/gifts/use-in-game', (req, res) => {
  const { userId, giftId } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
  if (rejectIfBanned(user, res)) return;

  const idx = (user.gifts || []).findIndex(g => g.id === giftId);
  if (idx === -1) return res.status(404).json({ ok: false, error: 'NFT не найден в инвентаре' });

  const [removed] = user.gifts.splice(idx, 1);
  saveDB();
  res.json({ ok: true, gift: removed, gifts: user.gifts });
});

app.post('/api/gifts/return-win', (req, res) => {
  const { userId, gift } = req.body;
  const user = db.users[String(userId || '')];
  if (!user || !gift) return res.status(404).json({ ok: false, error: 'Данные не найдены' });
  if (rejectIfBanned(user, res)) return;

  const starsVal = Math.max(1, Math.min(500000, Number(gift.stars || gift.value || 50)));
  const wonGift = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: gift.catalogId || 'g_heart',
    name: String(gift.name || 'Gift').slice(0, 64),
    emoji: String(gift.emoji || '🎁').slice(0, 12),
    stars: starsVal,
    value: starsVal,
    recipientUsername: RECEIVER_USERNAME,
    recipientId: RECEIVER_ID,
    createdAt: Date.now()
  };

  user.gifts.unshift(wonGift);
  if (user.gifts.length > 150) user.gifts.length = 150;
  saveDB();
  res.json({ ok: true, gift: wonGift, gifts: user.gifts });
});

app.post('/api/promo/redeem', (req, res) => {
  const { userId, code } = req.body;
  const result = redeemPromoCode(userId, code);
  res.json(result);
});

app.post('/api/withdraw', async (req, res) => {
  const { userId, amount } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
  if (rejectIfBanned(user, res)) return;

  const sum = Math.floor(Number(amount));
  if (!Number.isFinite(sum) || sum < 50 || sum > 1000000) {
    return res.status(400).json({ ok: false, error: 'Минимальная сумма вывода — 50 ⭐' });
  }
  if (user.balance < sum) {
    return res.status(400).json({ ok: false, error: 'Недостаточно звёзд на балансе' });
  }

  user.balance = Math.round((user.balance - sum) * 100) / 100;

  const reqItem = {
    id: 'wd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5),
    userId: String(user.id),
    username: user.username || '',
    first_name: user.first_name || 'Игрок',
    amount: sum,
    status: 'pending',
    createdAt: Date.now()
  };

  db.withdrawals.unshift(reqItem);
  if (db.withdrawals.length > 100) db.withdrawals.length = 100;
  saveDB();

  for (const adminId of ADMIN_IDS) {
    if (/^\d+$/.test(adminId)) {
      const profileUrl = user.username ? `https://t.me/${user.username}` : `tg://user?id=${user.id}`;
      await tgApi('sendMessage', {
        chat_id: adminId,
        text:
          `💸 *Новая заявка на вывод*\n` +
          `⭐ Сумма: *${sum} ⭐*\n` +
          `👤 Игрок: *${user.first_name}* ${user.username ? `(@${user.username})` : ''}\n` +
          `🆔 ID: \`${user.id}\``,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '👤 Аккаунт игрока', url: profileUrl }]]
        }
      });
    }
  }

  res.json({ ok: true, balance: user.balance, withdrawal: reqItem });
});

app.post('/api/task/channel', async (req, res) => {
  const { userId } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
  if (rejectIfBanned(user, res)) return;

  if (user.channelTaskClaimed) {
    return res.json({
      ok: false,
      alreadyClaimed: true,
      error: 'Вы уже получили этот подарок (задание одноразовое)'
    });
  }

  const check = await checkChannelSubscription(user.id);
  if (!check.ok) {
    return res.json({ ok: false, error: check.error });
  }

  if (!check.subscribed) {
    return res.json({
      ok: false,
      notSubscribed: true,
      error: 'Сначала подпишитесь на канал @tagenup, затем нажмите «Проверить и забрать»'
    });
  }

  user.channelTaskClaimed = true;
  user.balance = Math.round((user.balance + CHANNEL_TASK_REWARD) * 100) / 100;
  saveDB();

  res.json({
    ok: true,
    reward: CHANNEL_TASK_REWARD,
    balance: user.balance,
    channelTaskClaimed: true
  });
});

app.post('/api/auth', async (req, res) => {
  const { id, username, first_name, photo_url, startParam } = req.body;
  const user = ensureUser(id || 'guest_demo', { username, first_name, photo_url });

  let refBonusApplied = false;
  if (!user.banned && startParam && String(startParam).startsWith('ref_')) {
    const refId = String(startParam).replace('ref_', '');
    const r = applyReferral(refId, user.id);
    if (r.applied) {
      refBonusApplied = true;
      if (BOT_TOKEN && /^\d+$/.test(refId)) {
        await tgApi('sendMessage', {
          chat_id: refId,
          text: `🎉 По вашей реферальной ссылке перешёл друг (${user.first_name})! Начислено +30 ⭐.`
        });
      }
    }
  }

  saveDB();
  const botUser = await getBotUsername();

  res.json({
    ok: true,
    user,
    giftsCatalog: TG_GIFTS_CATALOG,
    customGames: loadCustomGames(),
    news: db.news,
    gamePlayers: computeRealGamePlayers(),
    refBonusApplied,
    referralLink: `https://t.me/${botUser}?start=ref_${user.id}`,
    isAdmin: isAdminUser(user.id)
  });
});

app.post('/api/bet', (req, res) => {
  const { userId, game, gameSlug, bet, win, mult, itemWon, newBalance, countGame } = req.body;
  const uid = String(userId || 'guest_demo');
  const user = db.users[uid];

  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });
  if (rejectIfBanned(user, res)) return;
  if (!allowRate('bet_' + uid, 150)) {
    return res.status(429).json({ ok: false, error: 'Слишком быстро' });
  }

  user.lastSeen = Date.now();

  if (typeof newBalance === 'number' && Number.isFinite(newBalance) && newBalance >= 0) {
    user.balance = Math.min(10000000, Math.round(newBalance * 100) / 100);
  }

  const numBet = Math.max(0, Math.min(10000000, Number(bet || 0)));
  const numWin = Math.max(0, Math.min(10000000, Number(win || 0)));

  if (countGame && numBet > 0) {
    user.gamesPlayed = (user.gamesPlayed || 0) + 1;
    user.turnover = Math.round((user.turnover + numBet) * 100) / 100;
    if (game) {
      user.gameCounts[game] = (user.gameCounts[game] || 0) + 1;
      let topGame = game;
      let topCount = 0;
      for (const [gName, cnt] of Object.entries(user.gameCounts)) {
        if (cnt > topCount) {
          topCount = cnt;
          topGame = gName;
        }
      }
      user.bestGame = topGame;
    }
    if (numWin > 0) {
      user.winsCount = (user.winsCount || 0) + 1;
      if (numWin > user.bestWin) {
        user.bestWin = Math.round(numWin * 100) / 100;
      }
    }
  }

  if (game && numBet > 0) {
    const isWin = numWin > 0;
    db.liveFeed.unshift({
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      user: user.first_name || user.username || 'Игрок',
      avatar: user.photo_url || '',
      game: String(game).slice(0, 32),
      gameSlug: gameSlug ? String(gameSlug).slice(0, 40) : '',
      bet: Math.round(numBet),
      mult: Math.min(999, Number(mult || 0)).toFixed(2),
      win: Math.round(numWin),
      itemWon: itemWon ? String(itemWon).slice(0, 64) : null,
      status: isWin ? 'win' : 'loss',
      time: Date.now()
    });
    if (db.liveFeed.length > 40) db.liveFeed.length = 40;
  }

  saveDB();
  res.json({
    ok: true,
    user,
    balance: user.balance,
    gamesPlayed: user.gamesPlayed,
    gamePlayers: computeRealGamePlayers(),
    liveFeed: db.liveFeed
  });
});

app.get('/api/live', (req, res) => {
  const realUsersCount = Object.keys(db.users).filter(k => k !== 'guest_demo').length;
  res.json({
    ok: true,
    online: Math.max(1, realUsersCount),
    gamePlayers: computeRealGamePlayers(),
    customGames: loadCustomGames(),
    news: db.news,
    liveFeed: db.liveFeed
  });
});

app.post('/api/daily', (req, res) => {
  const { userId } = req.body;
  const user = db.users[String(userId)];
  if (!user) return res.status(404).json({ ok: false });
  if (rejectIfBanned(user, res)) return;

  const now = Date.now();
  const cooldown = 24 * 60 * 60 * 1000;
  if (now - (user.lastDaily || 0) < cooldown) {
    return res.json({ ok: false, remaining: cooldown - (now - user.lastDaily) });
  }

  const reward = 50;
  user.balance = Math.round((user.balance + reward) * 100) / 100;
  user.lastDaily = now;
  saveDB();
  res.json({ ok: true, reward, balance: user.balance });
});

app.post('/api/admin/state', (req, res) => {
  const { adminId } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });

  const usersList = Object.values(db.users).map(u => ({
    id: u.id,
    first_name: u.first_name,
    username: u.username,
    balance: u.balance,
    banned: Boolean(u.banned),
    banReason: u.banReason || '',
    gamesPlayed: u.gamesPlayed || 0,
    referralsCount: (u.referrals || []).length
  }));

  res.json({
    ok: true,
    stats: {
      totalUsers: usersList.length,
      totalBalance: usersList.reduce((s, u) => s + (u.balance || 0), 0),
      totalGames: usersList.reduce((s, u) => s + (u.gamesPlayed || 0), 0)
    },
    withdrawals: db.withdrawals,
    giftTransfers: db.giftTransfers,
    promos: Object.values(db.promos),
    customGames: loadCustomGames(),
    news: db.news,
    users: usersList.slice(0, 100)
  });
});

app.post('/api/admin/ban', (req, res) => {
  const { adminId, targetUserId, banned, reason, banReason } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const uid = String(targetUserId || '').trim();
  const target = db.users[uid];
  if (!target) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (isAdminUser(uid)) return res.status(400).json({ ok: false, error: 'Нельзя заблокировать администратора' });

  target.banned = Boolean(banned);
  const rawReason = reason || banReason || 'Нарушение правил';
  target.banReason = target.banned ? String(rawReason).trim().slice(0, 140) : '';
  saveDB();
  res.json({ ok: true, target });
});

app.post('/api/admin/gift/give', (req, res) => {
  const { adminId, targetUserId, giftId } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const uid = String(targetUserId || '').trim();
  const target = db.users[uid];
  if (!target) return res.status(404).json({ ok: false, error: 'Игрок не найден' });

  const catalogItem = TG_GIFTS_CATALOG.find(g => g.id === giftId);
  if (!catalogItem) return res.status(400).json({ ok: false, error: 'Подарок не найден' });

  target.gifts = Array.isArray(target.gifts) ? target.gifts : [];
  const grantedGift = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: catalogItem.id,
    name: catalogItem.name,
    emoji: catalogItem.emoji,
    stars: Number(catalogItem.stars || 25),
    value: Number(catalogItem.value || catalogItem.stars || 25),
    grantedByAdmin: true,
    createdAt: Date.now()
  };

  target.gifts.unshift(grantedGift);
  if (target.gifts.length > 150) target.gifts.length = 150;
  saveDB();
  res.json({ ok: true, gifts: target.gifts, grantedGift });
});

app.post('/api/admin/promo/create', (req, res) => {
  const { adminId, code, amount, reward, maxUses } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });
  const sum = amount !== undefined ? amount : reward;
  const created = createOrUpdatePromo(code, sum, maxUses);
  res.json(created);
});

app.post('/api/admin/promo/delete', (req, res) => {
  const { adminId, code } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  const normalized = String(code || '').trim().toUpperCase();
  if (normalized && db.promos[normalized]) {
    delete db.promos[normalized];
    saveDB();
  }
  res.json({ ok: true, promos: Object.values(db.promos) });
});

async function resolveWithdrawalItem(requestId, action) {
  const item = db.withdrawals.find(w => w.id === requestId);
  if (!item) return { ok: false, statusCode: 404, error: 'Заявка не найдена' };
  if (item.status !== 'pending') {
    return { ok: false, statusCode: 200, error: 'Заявка уже обработана' };
  }

  const targetUser = ensureUser(item.userId);

  if (action === 'approve') {
    item.status = 'paid';
    if (/^\d+$/.test(item.userId)) {
      await tgApi('sendMessage', {
        chat_id: item.userId,
        text: `✅ Ваша заявка на вывод *${item.amount} ⭐* выполнена!`,
        parse_mode: 'Markdown'
      });
    }
  } else if (action === 'reject') {
    item.status = 'rejected';
    targetUser.balance = Math.round((targetUser.balance + item.amount) * 100) / 100;
    if (/^\d+$/.test(item.userId)) {
      await tgApi('sendMessage', {
        chat_id: item.userId,
        text: `↩️ Заявка на вывод *${item.amount} ⭐* отклонена. Средства возвращены на игровой баланс.`,
        parse_mode: 'Markdown'
      });
    }
  }

  saveDB();
  return { ok: true, statusCode: 200, withdrawals: db.withdrawals };
}

app.post('/api/admin/withdraw/resolve', async (req, res) => {
  const { adminId, requestId, action } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const out = await resolveWithdrawalItem(requestId, action);
  res.status(out.statusCode).json(out);
});

app.post('/api/admin/withdraw', async (req, res) => {
  const { adminId, withdrawalId, requestId, action } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const out = await resolveWithdrawalItem(withdrawalId || requestId, action);
  res.status(out.statusCode).json(out);
});

app.post('/api/admin/balance', (req, res) => {
  const { adminId, targetUserId, amount, mode } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const target = ensureUser(String(targetUserId));
  const val = Number(amount);
  if (!Number.isFinite(val) || val < 0 || val > 50000) {
    return res.status(400).json({ ok: false, error: 'Сумма должна быть от 0 до 50 000 ⭐' });
  }

  if (mode === 'set') {
    target.balance = Math.max(0, Math.min(500000, Math.round(val * 100) / 100));
  } else {
    target.balance = Math.max(0, Math.min(500000, Math.round((target.balance + val) * 100) / 100));
  }

  saveDB();
  res.json({ ok: true, target });
});

app.post('/api/admin/news', (req, res) => {
  const { adminId, text, photo } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });
  if (!String(text || '').trim() && !String(photo || '').trim()) {
    return res.status(400).json({ ok: false, error: 'Введите текст или укажите фото' });
  }
  const item = addNewsItem({ text, photo });
  res.json({ ok: true, item, news: db.news });
});

app.post('/api/admin/news/delete', (req, res) => {
  const { adminId, newsId } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });
  db.news = db.news.filter(n => n.id !== newsId);
  saveDB();
  res.json({ ok: true, news: db.news });
});

app.post('/api/create-invoice', async (req, res) => {
  const { userId, stars } = req.body;
  const user = db.users[String(userId || '')];
  if (user && rejectIfBanned(user, res)) return;

  const amount = Math.max(1, Math.min(50000, parseInt(stars, 10) || 50));

  let bonus = 0;
  if (amount >= 1000) bonus = Math.round(amount * 0.05);
  else if (amount >= 500) bonus = 20;
  else if (amount >= 100) bonus = 5;

  const totalCredit = amount + bonus;

  const result = await tgApi('createInvoiceLink', {
    title: 'Пополнение баланса TagUP',
    description: `Зачисление ${totalCredit} ⭐ на игровой баланс TagUP`,
    payload: JSON.stringify({ userId: String(userId), credit: totalCredit, stars: amount }),
    provider_token: '',
    currency: 'XTR',
    prices: [{ label: `${amount} Stars`, amount: amount }]
  });

  if (result.ok) {
    res.json({ ok: true, invoiceUrl: result.result, credit: totalCredit });
  } else {
    res.json({ ok: false, error: result.description || 'Не удалось создать счет Stars' });
  }
});

app.post('/telegram-webhook', async (req, res) => {
  const update = req.body;

  if (update.pre_checkout_query) {
    await tgApi('answerPreCheckoutQuery', {
      pre_checkout_query_id: update.pre_checkout_query.id,
      ok: true
    });
  }

  // Подключение бизнес-аккаунта к боту (Настройки Telegram → Business → Чат-боты)
  if (update.business_connection) {
    const bc = update.business_connection;
    db.businessConnectionId = bc.is_enabled ? bc.id : null;
    saveDB();
    console.log('Business connection:', bc.id, 'enabled:', bc.is_enabled);
  }

  // Реальный подарок, полученный бизнес-аккаунтом: зачисляем отправителю в инвентарь.
  if (update.business_message && update.business_message.gift) {
    try {
      const bm = update.business_message;
      const fromId = String(bm.from && bm.from.id || '');
      const info = bm.gift;                     // GiftInfo
      const gift = info.gift || {};
      const dedupeKey = `${bm.business_connection_id}:${bm.chat && bm.chat.id}:${bm.message_id}`;
      db.seenGiftMessages = db.seenGiftMessages || {};
      if (fromId && fromId !== RECEIVER_ID && !db.seenGiftMessages[dedupeKey]) {
        db.seenGiftMessages[dedupeKey] = Date.now();
        const stars = Math.max(1, Number(gift.star_count || info.convert_star_count || 1));
        const user = ensureUser(fromId, {
          first_name: bm.from.first_name,
          username: bm.from.username
        });
        const rec = {
          id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
          catalogId: 'tg_' + String(gift.id || 'gift'),
          name: 'Telegram Gift',
          emoji: (gift.sticker && gift.sticker.emoji) || '🎁',
          stickerFileId: gift.sticker && gift.sticker.thumbnail ? gift.sticker.thumbnail.file_id : '',
          stars,
          value: stars,
          source: 'telegram',
          createdAt: Date.now()
        };
        user.gifts.unshift(rec);
        if (user.gifts.length > 150) user.gifts.length = 150;
        db.giftTransfers.unshift({
          id: rec.id, userId: fromId, username: user.username || '',
          first_name: user.first_name || 'Игрок',
          recipientUsername: RECEIVER_USERNAME, recipientId: RECEIVER_ID,
          name: rec.name, emoji: rec.emoji, stars, value: stars, createdAt: Date.now()
        });
        if (db.giftTransfers.length > 150) db.giftTransfers.length = 150;
        saveDB();
        await tgApi('sendMessage', {
          chat_id: fromId,
          text: `🎁 Подарок на ${stars} ⭐ получен и добавлен в ваш инвентарь TagUP!`
        });
      }
    } catch (e) {
      console.error('Ошибка обработки подарка:', e);
    }
    return res.sendStatus(200);
  }

  if (update.message && update.message.successful_payment) {
    try {
      const payload = JSON.parse(update.message.successful_payment.invoice_payload);
      const uid = String(payload.userId);
      const credit = Number(payload.credit) || 0;
      const user = ensureUser(uid, {
        first_name: update.message.from?.first_name,
        username: update.message.from?.username
      });
      user.balance = Math.round((user.balance + credit) * 100) / 100;
      saveDB();

      await tgApi('sendMessage', {
        chat_id: update.message.chat.id,
        text: `🎄 Оплата прошла успешно! На баланс TagUP зачислено +${credit} ⭐.`
      });
    } catch (e) {
      console.error('Ошибка обработки successful_payment:', e);
    }
  }

  if (update.message) {
    const msg = update.message;
    const tgFrom = msg.from || {};
    const uid = String(tgFrom.id || '');
    const rawText = String(msg.text || msg.caption || '').trim();

    if (rawText.startsWith('/promo')) {
      if (!isAdminUser(uid)) {
        await tgApi('sendMessage', { chat_id: msg.chat.id, text: '⛔ У вас нет прав администратора.' });
        return res.sendStatus(200);
      }
      const parts = rawText.split(/\s+/);
      const created = createOrUpdatePromo(parts[1] || '', Number(parts[2] || 0), parts[3] ? Number(parts[3]) : 50);
      if (!created.ok) {
        await tgApi('sendMessage', {
          chat_id: msg.chat.id,
          text: `⚠️ ${created.error}\nФормат: \`/promo КОД СУММА ЛИМИТ\``,
          parse_mode: 'Markdown'
        });
      } else {
        await tgApi('sendMessage', {
          chat_id: msg.chat.id,
          text:
            `🎟 *Промокод сохранён*\nКод: \`${created.promo.code}\`\nНаграда: *${created.promo.amount} ⭐*\nЛимит: *${created.promo.maxUses}*`,
          parse_mode: 'Markdown'
        });
      }
      return res.sendStatus(200);
    }

    if (rawText.startsWith('/news')) {
      if (!isAdminUser(uid)) {
        await tgApi('sendMessage', { chat_id: msg.chat.id, text: '⛔ Нет прав администратора.' });
        return res.sendStatus(200);
      }
      const newsText = rawText.replace(/^\/news\s*/i, '').trim();
      let photoUrl = '';
      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1];
        photoUrl = await getTelegramFileUrl(largest.file_id);
      }
      if (!newsText && !photoUrl) {
        await tgApi('sendMessage', { chat_id: msg.chat.id, text: '✍️ Отправьте `/news Текст новости`.' });
        return res.sendStatus(200);
      }
      const item = addNewsItem({ text: newsText || 'Новая публикация TagUP', photo: photoUrl });
      await tgApi('sendMessage', {
        chat_id: msg.chat.id,
        text: `📰 *Новость опубликована:*\n\n${item.text}`,
        parse_mode: 'Markdown'
      });
      return res.sendStatus(200);
    }

    if (rawText.startsWith('/start')) {
      const parts = rawText.split(/\s+/);
      const startParam = parts[1] || '';

      const user = ensureUser(uid, {
        first_name: tgFrom.first_name || 'Игрок',
        username: tgFrom.username || ''
      });

      if (startParam.startsWith('ref_')) {
        const inviterId = startParam.replace('ref_', '');
        const refRes = applyReferral(inviterId, uid);
        if (refRes.applied && /^\d+$/.test(inviterId)) {
          await tgApi('sendMessage', {
            chat_id: inviterId,
            text: `👥 По вашей реферальной ссылке перешёл друг (${user.first_name})! Вам начислено +30 ⭐.`
          });
        }
      }

      saveDB();
      const botUser = await getBotUsername();
      const refLink = `https://t.me/${botUser}?start=ref_${uid}`;
      const webAppUrl = `https://${req.headers.host}`;

      await tgApi('sendMessage', {
        chat_id: msg.chat.id,
        text:
          `❄️ *Статистика TagUP*\n` +
          `👤 Игрок: *${user.first_name}*\n` +
          `⭐ Баланс: *${Math.floor(user.balance)} ⭐*\n` +
          `🎁 NFT в инвентаре: *${(user.gifts || []).length}*\n` +
          `🎮 Сыграно игр: *${user.gamesPlayed || 0}*\n` +
          `👥 Приглашено друзей: *${(user.referrals || []).length}*\n\n` +
          `🔗 Ваша реферальная ссылка:\n\`${refLink}\``,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '🎄 Открыть TagUP', web_app: { url: webAppUrl } }]]
        }
      });
    }
  }

  res.sendStatus(200);
});

app.listen(PORT, async () => {
  console.log(`TagUP Server running on port ${PORT}`);
  if (BOT_TOKEN && process.env.RENDER_EXTERNAL_URL) {
    const hookUrl = `${process.env.RENDER_EXTERNAL_URL}/telegram-webhook`;
    await tgApi('setWebhook', {
      url: hookUrl,
      allowed_updates: ['message', 'pre_checkout_query', 'business_connection', 'business_message']
    });
  }
});
