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

// Пока данные не загружены из хранилища, игру и вебхук не обслуживаем:
// иначе можно было бы начать «с нуля» и затереть сохранённые балансы.
app.use((req, res, next) => {
  if (persistence.isReady()) return next();
  if (req.path.startsWith('/api') || req.path.startsWith('/telegram-webhook')) {
    res.set('Retry-After', '3');
    return res.status(503).json({ ok: false, error: 'Сервер запускается, повторите через несколько секунд' });
  }
  next();
});

let db = {
  users: {},
  withdrawals: [],
  giftTransfers: [],
  cryptoDeposits: [],
  cryptoOrders: [],
  cryptoWithdrawals: [],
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

function snapshotDB() {
  return {
    users: db.users,
    withdrawals: db.withdrawals,
    giftTransfers: db.giftTransfers,
    cryptoDeposits: db.cryptoDeposits || [],
    cryptoOrders: db.cryptoOrders || [],
    cryptoWithdrawals: db.cryptoWithdrawals || [],
    promos: db.promos,
    news: db.news,
    businessConnectionId: db.businessConnectionId || null,
    seenGiftMessages: db.seenGiftMessages || {},
    fair: db.fair || {},
    startVideoId: db.startVideoId || ''
  };
}

function applyLoaded(loaded) {
  if (loaded.users && typeof loaded.users === 'object') db.users = loaded.users;
  if (Array.isArray(loaded.withdrawals)) db.withdrawals = loaded.withdrawals;
  if (Array.isArray(loaded.giftTransfers)) db.giftTransfers = loaded.giftTransfers;
  if (Array.isArray(loaded.cryptoDeposits)) db.cryptoDeposits = loaded.cryptoDeposits;
  if (Array.isArray(loaded.cryptoOrders)) db.cryptoOrders = loaded.cryptoOrders;
  if (Array.isArray(loaded.cryptoWithdrawals)) db.cryptoWithdrawals = loaded.cryptoWithdrawals;
  if (loaded.promos && typeof loaded.promos === 'object') db.promos = loaded.promos;
  if (Array.isArray(loaded.news) && loaded.news.length) db.news = loaded.news;
  if (loaded.businessConnectionId) db.businessConnectionId = loaded.businessConnectionId;
  if (loaded.seenGiftMessages && typeof loaded.seenGiftMessages === 'object') db.seenGiftMessages = loaded.seenGiftMessages;
  if (loaded.fair && typeof loaded.fair === 'object') db.fair = loaded.fair;
  if (typeof loaded.startVideoId === 'string') db.startVideoId = loaded.startVideoId;
}

// Хранилище, которое переживает деплой (см. storage.js):
//   DATABASE_URL — Postgres (рекомендуется), DATA_DIR — постоянный диск Render,
//   иначе — файл + автокопия в Telegram.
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
  { id: 'g_heart', name: 'Сердце-валентинка', emoji: '💘', stars: 25, value: 25, category: 'all', badge: '' },
  { id: 'g_bear', name: 'Плюшевый мишка', emoji: '🧸', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_rose', name: 'Красная роза', emoji: '🌹', stars: 75, value: 75, category: 'all', badge: '' },
  { id: 'g_rocket', name: 'Праздничная ракета', emoji: '🚀', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_cake', name: 'Праздничный торт', emoji: '🎂', stars: 150, value: 150, category: 'all', badge: '' },
  { id: 'g_cup', name: 'Золотой кубок', emoji: '🏆', stars: 250, value: 250, category: 'all', badge: '' },
  { id: 'g_ring', name: 'Королевское кольцо', emoji: '💍', stars: 400, value: 400, category: 'all', badge: '' },
  { id: 'g_diamond', name: 'Ледяной бриллиант', emoji: '💎', stars: 600, value: 600, category: 'all', badge: '' },
  { id: 'c_santa', name: 'Шапка Санты', emoji: '🎅', stars: 900, value: 900, category: 'collectible', badge: 'NEON' },
  { id: 'c_lantern', name: 'Зимний фонарь', emoji: '🏮', stars: 1400, value: 1400, category: 'collectible', badge: 'NEON' },
  { id: 'c_snowglobe', name: 'Снежный шар', emoji: '🔮', stars: 2500, value: 2500, category: 'collectible', badge: 'RARE' },
  { id: 'c_crown', name: 'Шлем легенды', emoji: '👑', stars: 5000, value: 5000, category: 'collectible', badge: 'VIP' },
  { id: 'm_2', name: 'Подарок', emoji: '🎁', stars: 25, value: 25, category: 'market', badge: '' },
  { id: 'm_5', name: 'Букет', emoji: '🎁', stars: 50, value: 50, category: 'market', badge: '' },
  { id: 'm_10', name: 'Шампанское', emoji: '🎁', stars: 50, value: 50, category: 'market', badge: '' },
  { id: 'm_11', name: 'Факел', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_12', name: 'Мороженое', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_13', name: 'Хоккейная маска', emoji: '🎁', stars: 673, value: 673, category: 'market', badge: '' },
  { id: 'm_14', name: 'Пёс-рэпер', emoji: '🎁', stars: 460, value: 460, category: 'market', badge: '' },
  { id: 'm_15', name: 'Статуя Свободы', emoji: '🎁', stars: 443, value: 443, category: 'market', badge: '' },
  { id: 'm_16', name: 'Лапша', emoji: '🎁', stars: 412, value: 412, category: 'market', badge: '' },
  { id: 'm_17', name: 'Радужный леденец', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_19', name: 'Эскимо', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_20', name: 'Фламинго', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_21', name: 'Рюкзак', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_22', name: 'Пакетик', emoji: '🎁', stars: 472, value: 472, category: 'market', badge: '' },
  { id: 'm_23', name: 'Весенний капкейк', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_24', name: 'Леденцовая трость', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_25', name: 'Золотая брошь', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_26', name: 'Носки', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_27', name: 'Синяя коробка', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_28', name: 'Happy B-day', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_29', name: 'Змейка-Санта', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_30', name: 'Вишнёвый торт', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_31', name: 'Пасхальная корзина', emoji: '🎁', stars: 472, value: 472, category: 'market', badge: '' },
  { id: 'm_32', name: 'Световой меч', emoji: '🎁', stars: 531, value: 531, category: 'market', badge: '' },
  { id: 'm_33', name: 'Полумесяц', emoji: '🎁', stars: 472, value: 472, category: 'market', badge: '' },
  { id: 'm_34', name: 'Пряничное сердце', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_35', name: 'Пряничный человечек', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_36', name: 'Самокрутка', emoji: '🎁', stars: 1173, value: 1173, category: 'market', badge: 'RARE' },
  { id: 'm_37', name: 'Клавиша-сердце', emoji: '🎁', stars: 501, value: 501, category: 'market', badge: '' },
  { id: 'm_38', name: 'Праздничный торт', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_39', name: 'Медаль', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_40', name: 'Ракета Pro', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_41', name: 'Банка сердец', emoji: '🎁', stars: 443, value: 443, category: 'market', badge: '' },
  { id: 'm_42', name: 'Красная книга', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_43', name: 'Лунный кулон', emoji: '🎁', stars: 501, value: 501, category: 'market', badge: '' },
  { id: 'm_44', name: 'Календарь B-Day', emoji: '🎁', stars: 429, value: 429, category: 'market', badge: '' },
  { id: 'm_45', name: 'Мухомор', emoji: '🎁', stars: 555, value: 555, category: 'market', badge: '' },
  { id: 'm_46', name: 'Пионы', emoji: '🎁', stars: 442, value: 442, category: 'market', badge: '' },
  { id: 'm_47', name: 'Глаз', emoji: '🎁', stars: 679, value: 679, category: 'market', badge: '' },
  { id: 'm_48', name: 'Варежки', emoji: '🎁', stars: 643, value: 643, category: 'market', badge: '' },
  { id: 'm_49', name: 'Меховая шапка', emoji: '🎁', stars: 2065, value: 2065, category: 'market', badge: 'RARE' },
  { id: 'm_50', name: 'Любовное зелье', emoji: '🎁', stars: 1233, value: 1233, category: 'market', badge: 'RARE' },
  { id: 'm_51', name: 'Сердце-замок', emoji: '🎁', stars: 1652, value: 1652, category: 'market', badge: 'RARE' },
  { id: 'm_52', name: 'Роза под куполом', emoji: '🎁', stars: 2183, value: 2183, category: 'market', badge: 'RARE' },
  { id: 'm_53', name: 'Фен', emoji: '🎁', stars: 1151, value: 1151, category: 'market', badge: 'RARE' },
  { id: 'm_54', name: 'Кольцо в коробочке', emoji: '🎁', stars: 2738, value: 2738, category: 'market', badge: 'RARE' },
  { id: 'm_55', name: 'Паутинное сердце', emoji: '🎁', stars: 1357, value: 1357, category: 'market', badge: 'RARE' },
  { id: 'm_56', name: 'Свеча-сердце', emoji: '🎁', stars: 873, value: 873, category: 'market', badge: '' },
  { id: 'm_57', name: 'Цветок с черепом', emoji: '🎁', stars: 885, value: 885, category: 'market', badge: '' },
  { id: 'm_58', name: 'Метла', emoji: '🎁', stars: 944, value: 944, category: 'market', badge: '' },
  { id: 'm_59', name: 'Тыква', emoji: '🎁', stars: 844, value: 844, category: 'market', badge: '' },
  { id: 'm_61', name: 'Котёл', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_62', name: 'Шляпа ведьмы', emoji: '🎁', stars: 525, value: 525, category: 'market', badge: '' },
  { id: 'm_63', name: 'Бабочка', emoji: '🎁', stars: 443, value: 443, category: 'market', badge: '' },
  { id: 'm_65', name: 'Серф', emoji: '🎁', stars: 460, value: 460, category: 'market', badge: '' },
  { id: 'm_66', name: 'Клубника в шоколаде', emoji: '🎁', stars: 708, value: 708, category: 'market', badge: '' },
  { id: 'm_67', name: 'Кроличий капкейк', emoji: '🎁', stars: 702, value: 702, category: 'market', badge: '' },
  { id: 'm_68', name: 'Свеча', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_69', name: 'Звёздочка', emoji: '🎁', stars: 708, value: 708, category: 'market', badge: '' },
  { id: 'm_70', name: 'Колокольчики', emoji: '🎁', stars: 761, value: 761, category: 'market', badge: '' },
  { id: 'm_71', name: 'Цилиндр', emoji: '🎁', stars: 743, value: 743, category: 'market', badge: '' },
  { id: 'm_72', name: 'UFC-бокс', emoji: '🎁', stars: 1410, value: 1410, category: 'market', badge: 'RARE' },
  { id: 'm_73', name: 'Моти', emoji: '🎁', stars: 708, value: 708, category: 'market', badge: '' },
  { id: 'm_74', name: 'Коты в сердце', emoji: '🎁', stars: 1002, value: 1002, category: 'market', badge: 'RARE' },
  { id: 'm_75', name: 'Какао', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_76', name: 'Глинтвейн', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_77', name: 'Леденцы 2025', emoji: '🎁', stars: 408, value: 408, category: 'market', badge: '' },
  { id: 'm_78', name: 'Пасхальное яйцо', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_79', name: 'Перьевая ручка', emoji: '🎁', stars: 619, value: 619, category: 'market', badge: '' },
  { id: 'm_80', name: 'Венок', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_81', name: 'Леденец', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_82', name: 'Горшок с золотом', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_83', name: 'Шкатулка-сюрприз', emoji: '🎁', stars: 413, value: 413, category: 'market', badge: '' },
  { id: 'm_84', name: 'Бубенчик', emoji: '🎁', stars: 737, value: 737, category: 'market', badge: '' },
  { id: 'm_85', name: 'Сигара', emoji: '🎁', stars: 3245, value: 3245, category: 'market', badge: 'RARE' },
  { id: 'm_86', name: 'Перстень', emoji: '🎁', stars: 2489, value: 2489, category: 'market', badge: 'RARE' },
  { id: 'm_87', name: 'Кукла вуду', emoji: '🎁', stars: 3063, value: 3063, category: 'market', badge: 'RARE' },
  { id: 'm_88', name: 'Шлем с ушками', emoji: '🎁', stars: 2833, value: 2833, category: 'market', badge: 'RARE' },
  { id: 'm_89', name: 'Соска', emoji: '🎁', stars: 2006, value: 2006, category: 'market', badge: 'RARE' },
  { id: 'm_90', name: 'Губы вампира', emoji: '🎁', stars: 3541, value: 3541, category: 'market', badge: 'RARE' },
  { id: 'm_91', name: 'Золотые часы', emoji: '🎁', stars: 4355, value: 4355, category: 'market', badge: 'RARE' },
  { id: 'm_92', name: 'Череп', emoji: '🎁', stars: 2143, value: 2143, category: 'market', badge: 'RARE' },
  { id: 'm_93', name: 'Кристалл', emoji: '🎁', stars: 5724, value: 5724, category: 'market', badge: 'VIP' },
  { id: 'm_94', name: 'Ретро-авто', emoji: '🎁', stars: 5842, value: 5842, category: 'market', badge: 'VIP' },
  { id: 'm_95', name: 'Лягушка', emoji: '🎁', stars: 3835, value: 3835, category: 'market', badge: 'RARE' },
  { id: 'm_96', name: 'Плюш в капюшоне', emoji: '🎁', stars: 30685, value: 30685, category: 'market', badge: 'VIP' },
  { id: 'm_97', name: 'Золотая рука', emoji: '🎁', stars: 9147, value: 9147, category: 'market', badge: 'VIP' },
  { id: 'm_98', name: 'Чёрный кот', emoji: '🎁', stars: 18293, value: 18293, category: 'market', badge: 'VIP' },
  { id: 'm_99', name: 'Духи', emoji: '🎁', stars: 6099, value: 6099, category: 'market', badge: 'VIP' },
  { id: 'm_100', name: 'Лампа джинна', emoji: '🎁', stars: 2471, value: 2471, category: 'market', badge: 'RARE' },
  { id: 'm_101', name: 'Сумка', emoji: '🎁', stars: 9733, value: 9733, category: 'market', badge: 'VIP' },
  { id: 'm_102', name: 'Золотой браслет', emoji: '🎁', stars: 9795, value: 9795, category: 'market', badge: 'VIP' },
  { id: 'm_103', name: 'Статуэтка', emoji: '🎁', stars: 4927, value: 4927, category: 'market', badge: 'RARE' },
  { id: 'm_104', name: 'Очки', emoji: '🎁', stars: 11146, value: 11146, category: 'market', badge: 'VIP' },
  { id: 'm_105', name: 'Кирпич', emoji: '🎁', stars: 5712, value: 5712, category: 'market', badge: 'VIP' },
  { id: 'm_106', name: 'Зелье', emoji: '🎁', stars: 5015, value: 5015, category: 'market', badge: 'VIP' }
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
      tonBalance: 0,
      usdtBalance: 0,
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
    if (typeof db.users[uid].tonBalance !== 'number') db.users[uid].tonBalance = 0;
    if (typeof db.users[uid].usdtBalance !== 'number') db.users[uid].usdtBalance = 0;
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
// ───────── Приветствие бота: видео + текст ─────────
// Положите start.mp4 рядом с server.js (или в public/). Первый раз видео загружается,
// потом бот шлёт его по сохранённому file_id: быстро и без повторной загрузки.
async function sendStartVideo(chatId, caption, replyMarkup) {
  try {
    if (db.startVideoId) {
      const r = await tgApi('sendVideo', { chat_id: chatId, video: db.startVideoId, caption, parse_mode: 'Markdown', supports_streaming: true, reply_markup: replyMarkup });
      if (r.ok) return true;
      db.startVideoId = '';
    }
    const file = [path.join(__dirname, 'start.mp4'), path.join(__dirname, 'public', 'start.mp4')].find(f => fs.existsSync(f));
    if (!file || !BOT_TOKEN) return false;
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('caption', caption);
    form.append('parse_mode', 'Markdown');
    form.append('supports_streaming', 'true');
    form.append('reply_markup', JSON.stringify(replyMarkup));
    form.append('video', new Blob([fs.readFileSync(file)], { type: 'video/mp4' }), 'start.mp4');
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendVideo`, { method: 'POST', body: form });
    const j = await res.json();
    if (j.ok && j.result && j.result.video) { db.startVideoId = j.result.video.file_id; saveDB(); return true; }
    console.error('sendVideo не удалось:', j.description);
  } catch (e) { console.error('sendStartVideo:', e.message); }
  return false;
}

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

// ───────── Подключение модуля крипты (TON & USDT) из ./crypto.js ─────────
// Гарантируем, что /api/crypto/* и /api/rates работают даже если ./crypto.js
// использует другие имена полей или ожидает актуальный db / ensureUser / saveDB.
const cryptoModule = require('./crypto.js');
const cryptoCtx = {
  app,
  get db() { return db; },
  saveDB,
  ensureUser,
  tgApi,
  ADMIN_IDS,
  RECEIVER_USERNAME,
  RECEIVER_ID,
  rejectIfBanned,
  allowRate,
  botToken: BOT_TOKEN
};
if (typeof cryptoModule === 'function') {
  cryptoModule(app, cryptoCtx);
} else if (cryptoModule && typeof cryptoModule.register === 'function') {
  cryptoModule.register(app, cryptoCtx);
} else if (cryptoModule && typeof cryptoModule.registerCrypto === 'function') {
  cryptoModule.registerCrypto(app, cryptoCtx);
}

// Резервные обработчики TON / USDT на случай, если в ./crypto.js не зарегистрированы
// отдельные маршруты /api/rates, /api/crypto/deposit, /api/crypto/order или /api/crypto/withdraw.
const CRYPTO_RATES_FALLBACK = {
  tonUsd: Number(process.env.TON_USD_RATE || 5.2),
  usdtUsd: 1.0,
  starUsd: Number(process.env.STAR_USD_RATE || 0.015),
  tonWallet: process.env.TON_WALLET || '',
  usdtWallet: process.env.USDT_WALLET || process.env.TON_WALLET || '',
  updatedAt: Date.now()
};

function hasRoute(method, routePath) {
  const stack = (app && app.router && app.router.stack) || app._router?.stack || [];
  return stack.some(layer =>
    layer.route &&
    layer.route.path === routePath &&
    layer.route.methods &&
    layer.route.methods[method.toLowerCase()]
  );
}

if (!hasRoute('get', '/api/rates')) {
  app.get('/api/rates', (req, res) => {
    res.json({
      ok: true,
      rates: {
        ...CRYPTO_RATES_FALLBACK,
        tonStars: Math.round((CRYPTO_RATES_FALLBACK.tonUsd / CRYPTO_RATES_FALLBACK.starUsd) * 100) / 100,
        usdtStars: Math.round((CRYPTO_RATES_FALLBACK.usdtUsd / CRYPTO_RATES_FALLBACK.starUsd) * 100) / 100,
        tonUsdt: CRYPTO_RATES_FALLBACK.tonUsd,
        updatedAt: Date.now()
      }
    });
  });
}

if (!hasRoute('post', '/api/crypto/deposit')) {
  app.post('/api/crypto/deposit', async (req, res) => {
    const uid = String(req.body.userId || '');
    const user = ensureUser(uid);
    if (rejectIfBanned(user, res)) return;
    if (!allowRate('cdep_' + uid, 500)) return res.status(429).json({ ok: false, error: 'Слишком быстро' });

    const asset = String(req.body.asset || req.body.currency || 'TON').toUpperCase();
    if (!['TON', 'USDT'].includes(asset)) {
      return res.status(400).json({ ok: false, error: 'Поддерживаются только TON и USDT' });
    }
    const amount = Number(req.body.amount);
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1000000) {
      return res.status(400).json({ ok: false, error: 'Некорректная сумма пополнения' });
    }

    const usdVal = asset === 'TON' ? amount * CRYPTO_RATES_FALLBACK.tonUsd : amount * CRYPTO_RATES_FALLBACK.usdtUsd;
    const starsCredit = Math.round((usdVal / CRYPTO_RATES_FALLBACK.starUsd) * 100) / 100;
    const txHash = String(req.body.txHash || req.body.hash || '').trim().slice(0, 128);

    db.cryptoDeposits = db.cryptoDeposits || [];
    const depositItem = {
      id: 'cdep-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      userId: uid,
      username: user.username || '',
      first_name: user.first_name || 'Игрок',
      asset,
      amount: Math.round(amount * 1000000) / 1000000,
      starsCredit,
      txHash,
      status: 'pending',
      createdAt: Date.now()
    };
    db.cryptoDeposits.unshift(depositItem);
    if (db.cryptoDeposits.length > 200) db.cryptoDeposits.length = 200;
    saveDB();

    for (const adminId of ADMIN_IDS) {
      if (/^\d+$/.test(adminId)) {
        await tgApi('sendMessage', {
          chat_id: adminId,
          text:
            `💎 *Новая заявка на крипто-пополнение (${asset})*\n` +
            `💰 Сумма: *${depositItem.amount} ${asset}* (~${starsCredit} ⭐)\n` +
            `👤 Игрок: *${user.first_name}* ${user.username ? `(@${user.username})` : ''}\n` +
            `🆔 ID: \`${uid}\`\n` +
            (txHash ? `🔗 TX: \`${txHash}\`\n` : '') +
            `📌 Заявка: \`${depositItem.id}\``,
          parse_mode: 'Markdown'
        });
      }
    }

    res.json({
      ok: true,
      deposit: depositItem,
      wallet: asset === 'TON' ? CRYPTO_RATES_FALLBACK.tonWallet : CRYPTO_RATES_FALLBACK.usdtWallet,
      payloadComment: `TAGUP_${uid}_${depositItem.id}`
    });
  });
}

if (!hasRoute('post', '/api/crypto/order')) {
  app.post('/api/crypto/order', (req, res) => {
    const uid = String(req.body.userId || '');
    const user = ensureUser(uid);
    if (rejectIfBanned(user, res)) return;

    const asset = String(req.body.asset || req.body.currency || 'TON').toUpperCase();
    if (!['TON', 'USDT'].includes(asset)) {
      return res.status(400).json({ ok: false, error: 'Поддерживаются только TON и USDT' });
    }
    const starsAmount = Number(req.body.stars || req.body.amount || 0);
    if (!Number.isFinite(starsAmount) || starsAmount < 10 || starsAmount > 1000000) {
      return res.status(400).json({ ok: false, error: 'Укажите сумму в ⭐ от 10' });
    }

    const usdAmount = starsAmount * CRYPTO_RATES_FALLBACK.starUsd;
    const cryptoAmount = asset === 'TON'
      ? Math.round((usdAmount / CRYPTO_RATES_FALLBACK.tonUsd) * 10000) / 10000
      : Math.round((usdAmount / CRYPTO_RATES_FALLBACK.usdtUsd) * 100) / 100;

    db.cryptoOrders = db.cryptoOrders || [];
    const order = {
      id: 'cord-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      userId: uid,
      asset,
      stars: starsAmount,
      cryptoAmount,
      wallet: asset === 'TON' ? CRYPTO_RATES_FALLBACK.tonWallet : CRYPTO_RATES_FALLBACK.usdtWallet,
      comment: `TAGUP_${uid}`,
      expiresAt: Date.now() + 15 * 60 * 1000,
      createdAt: Date.now()
    };
    db.cryptoOrders.unshift(order);
    if (db.cryptoOrders.length > 200) db.cryptoOrders.length = 200;
    saveDB();

    res.json({ ok: true, order });
  });
}

if (!hasRoute('post', '/api/crypto/withdraw')) {
  app.post('/api/crypto/withdraw', async (req, res) => {
    const uid = String(req.body.userId || '');
    const user = db.users[uid];
    if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
    if (rejectIfBanned(user, res)) return;
    if (!allowRate('cwd_' + uid, 600)) return res.status(429).json({ ok: false, error: 'Слишком быстро' });

    const asset = String(req.body.asset || req.body.currency || 'TON').toUpperCase();
    if (!['TON', 'USDT'].includes(asset)) {
      return res.status(400).json({ ok: false, error: 'Вывод доступен только в TON или USDT' });
    }

    const address = String(req.body.address || req.body.wallet || '').trim().slice(0, 128);
    if (!address || address.length < 10) {
      return res.status(400).json({ ok: false, error: `Укажите корректный кошелёк ${asset}` });
    }

    const starsAmount = Math.floor(Number(req.body.stars || req.body.amount || 0));
    if (!Number.isFinite(starsAmount) || starsAmount < 50 || starsAmount > 1000000) {
      return res.status(400).json({ ok: false, error: 'Минимальная сумма вывода — 50 ⭐' });
    }
    if ((user.balance || 0) < starsAmount) {
      return res.status(400).json({ ok: false, error: 'Недостаточно звёзд на балансе' });
    }

    const usdAmount = starsAmount * CRYPTO_RATES_FALLBACK.starUsd;
    const cryptoAmount = asset === 'TON'
      ? Math.round((usdAmount / CRYPTO_RATES_FALLBACK.tonUsd) * 10000) / 10000
      : Math.round((usdAmount / CRYPTO_RATES_FALLBACK.usdtUsd) * 100) / 100;

    user.balance = Math.round((user.balance - starsAmount) * 100) / 100;

    db.cryptoWithdrawals = db.cryptoWithdrawals || [];
    const wdItem = {
      id: 'cwd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
      userId: uid,
      username: user.username || '',
      first_name: user.first_name || 'Игрок',
      asset,
      address,
      stars: starsAmount,
      cryptoAmount,
      status: 'pending',
      createdAt: Date.now()
    };
    db.cryptoWithdrawals.unshift(wdItem);
    if (db.cryptoWithdrawals.length > 200) db.cryptoWithdrawals.length = 200;
    saveDB();

    for (const adminId of ADMIN_IDS) {
      if (/^\d+$/.test(adminId)) {
        await tgApi('sendMessage', {
          chat_id: adminId,
          text:
            `🪙 *Новая заявка на крипто-вывод (${asset})*\n` +
            `⭐ Списано: *${starsAmount} ⭐* → *${cryptoAmount} ${asset}*\n` +
            `📬 Адрес: \`${address}\`\n` +
            `👤 Игрок: *${user.first_name}* ${user.username ? `(@${user.username})` : ''}\n` +
            `🆔 ID: \`${uid}\`\n` +
            `📌 Заявка: \`${wdItem.id}\``,
          parse_mode: 'Markdown'
        });
      }
    }

    res.json({
      ok: true,
      balance: user.balance,
      tonBalance: user.tonBalance || 0,
      usdtBalance: user.usdtBalance || 0,
      withdrawal: wdItem
    });
  });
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
        thumb: g.sticker && g.sticker.thumbnail ? `/api/file/${encodeURIComponent(g.sticker.thumbnail.file_id)}` : '',
        tgs: g.sticker && g.sticker.is_animated ? g.sticker.file_id : ''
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
      return { ...item, img: match.thumb, tgs: match.tgs };
    }
    return { ...item, img: '', tgs: '' };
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
  const via = ['Twilikst', 'Wsk3m'].includes(req.body.via) ? req.body.via : 'Twilikst';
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
    via,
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
          `📬 Вывод через: @${via}\n` +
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

// ───────── Честный движок (provably fair) ─────────
// Серверный сид хранится ТОЛЬКО на сервере (db.fair) и никогда не попадает в ответы API.
// Игрок видит sha256(сид) заранее; после смены сида сид раскрывается, и любой раунд можно перепроверить.
const sha256hex = (str) => crypto.createHash('sha256').update(str).digest('hex');
function fairOf(uid) {
  db.fair = db.fair || {};
  if (!db.fair[uid]) db.fair[uid] = { seed: crypto.randomBytes(32).toString('hex'), nonce: 0 };
  return db.fair[uid];
}
function fairRoll(uid, clientSeed) {
  const f = fairOf(uid);
  const h = crypto.createHmac('sha256', f.seed).update(`${clientSeed}:${f.nonce}`).digest('hex');
  const r = parseInt(h.slice(0, 13), 16) / 2 ** 52; // [0,1)
  return { r, nonce: f.nonce++ };
}
function recordGame(user, gameName, bet, win, mult) {
  user.gamesPlayed = (user.gamesPlayed || 0) + 1;
  user.turnover = Math.round(((user.turnover || 0) + bet) * 100) / 100;
  user.gameCounts = user.gameCounts || {};
  user.gameCounts[gameName] = (user.gameCounts[gameName] || 0) + 1;
  if (win > 0) {
    user.winsCount = (user.winsCount || 0) + 1;
    if (win > (user.bestWin || 0)) user.bestWin = Math.round(win * 100) / 100;
  }
  db.liveFeed.unshift({
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    user: user.first_name || user.username || 'Игрок', avatar: user.photo_url || '',
    game: gameName, gameSlug: '', bet: Math.round(bet), mult: Number(mult).toFixed(2),
    win: Math.round(win), itemWon: null, status: win > 0 ? 'win' : 'loss', time: Date.now()
  });
  if (db.liveFeed.length > 40) db.liveFeed.length = 40;
}

// ───────── Самолёт: общие раунды. 10 с ставки → полёт → краш. Точку краша решает сервер ─────────
const PLANE = { BET_MS: 10000, CRASH_MS: 4500, K: 0.16, no: 0, phase: 'crashed', phaseAt: 0, seed: '', hash: '', revealed: '', crashAt: 1, flyStart: 0, bets: {}, history: [] };
const planeMult = (t) => Math.floor((2.75 * Math.exp(PLANE.K * t) - 1.75) * 100) / 100; // t в секундах
function planeStartRound() {
  PLANE.no++;
  PLANE.seed = crypto.randomBytes(32).toString('hex');
  PLANE.hash = sha256hex(PLANE.seed);
  const h = crypto.createHmac('sha256', PLANE.seed).update('plane:' + PLANE.no).digest('hex');
  const r = parseInt(h.slice(0, 13), 16) / 2 ** 52;
  PLANE.crashAt = Math.min(1000, Math.max(1, Math.floor(96 / (1 - r)) / 100)); // ≈4% мат. преимущество казино
  PLANE.phase = 'bet'; PLANE.phaseAt = Date.now(); PLANE.bets = {}; PLANE.revealed = '';
}
function planeSettle(uid, mult) {
  const b = PLANE.bets[uid]; const u = db.users[uid];
  if (!b || b.done || !u) return;
  b.done = true; b.mult = mult;
  b.win = mult > 0 ? Math.floor(b.amount * mult * 100) / 100 : 0;
  if (b.win > 0) u.balance = Math.round((u.balance + b.win) * 100) / 100;
  recordGame(u, 'Самолёт', b.amount, b.win, mult);
}
function planeTick() {
  const now = Date.now();
  if (PLANE.phase === 'bet' && now - PLANE.phaseAt >= PLANE.BET_MS) { PLANE.phase = 'fly'; PLANE.flyStart = now; PLANE.phaseAt = now; }
  if (PLANE.phase === 'fly') {
    const m = planeMult((now - PLANE.flyStart) / 1000);
    for (const [uid, b] of Object.entries(PLANE.bets)) {
      if (!b.done && b.auto > 1 && b.auto < PLANE.crashAt && m >= b.auto) planeSettle(uid, b.auto);
    }
    if (m >= PLANE.crashAt) {
      for (const uid of Object.keys(PLANE.bets)) planeSettle(uid, 0);
      PLANE.history.unshift(PLANE.crashAt); if (PLANE.history.length > 14) PLANE.history.pop();
      PLANE.phase = 'crashed'; PLANE.phaseAt = now; PLANE.revealed = PLANE.seed;
      saveDB();
    }
  }
  if (PLANE.phase === 'crashed' && now - PLANE.phaseAt >= PLANE.CRASH_MS) planeStartRound();
}
planeStartRound();
setInterval(planeTick, 150);

function planeView(uid) {
  const me = PLANE.bets[uid];
  const list = Object.entries(PLANE.bets).map(([id, b]) => {
    const u = db.users[id] || {};
    return { name: u.first_name || u.username || 'Игрок', avatar: u.photo_url || '', bet: b.amount, done: !!b.done, mult: b.mult || 0, win: b.win || 0 };
  }).sort((a, b) => b.bet - a.bet).slice(0, 40);
  return {
    ok: true, no: PLANE.no, phase: PLANE.phase, now: Date.now(), phaseAt: PLANE.phaseAt, betMs: PLANE.BET_MS, crashMs: PLANE.CRASH_MS,
    flyStart: PLANE.flyStart, k: PLANE.K, hash: PLANE.hash, revealed: PLANE.revealed, history: PLANE.history,
    crashAt: PLANE.phase === 'crashed' ? PLANE.crashAt : null,
    players: list, bank: Object.values(PLANE.bets).reduce((x, b) => x + b.amount, 0),
    me: me ? { amount: me.amount, auto: me.auto, done: !!me.done, mult: me.mult || 0, win: me.win || 0 } : null,
    balance: (db.users[uid] || {}).balance || 0
  };
}
app.post('/api/plane/state', (req, res) => res.json(planeView(String(req.body.userId || ''))));
app.post('/api/plane/bet', (req, res) => {
  const uid = String(req.body.userId || ''); const u = db.users[uid];
  if (!u) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(u, res)) return;
  if (PLANE.phase !== 'bet') return res.json({ ok: false, error: 'Ставки закрыты — дождитесь следующего раунда' });
  if (PLANE.bets[uid]) return res.json({ ok: false, error: 'Ставка уже принята' });
  const amount = Math.floor(Number(req.body.amount));
  if (!(amount >= 1 && amount <= 50000)) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if ((u.balance || 0) < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });
  const auto = Number(req.body.auto) > 1 ? Math.min(100, Number(req.body.auto)) : 0;
  u.balance = Math.round((u.balance - amount) * 100) / 100;
  PLANE.bets[uid] = { amount, auto, done: false };
  saveDB();
  res.json(planeView(uid));
});
app.post('/api/plane/cashout', (req, res) => {
  const uid = String(req.body.userId || ''); const b = PLANE.bets[uid];
  if (!b || b.done || PLANE.phase !== 'fly') return res.json(Object.assign(planeView(uid), { ok: false, error: 'Нечего забирать' }));
  const m = planeMult((Date.now() - PLANE.flyStart) / 1000);
  if (m >= PLANE.crashAt) return res.json(Object.assign(planeView(uid), { ok: false, error: 'Самолёт улетел' }));
  planeSettle(uid, m); saveDB();
  res.json(planeView(uid));
});

// ───────── Банк (PvP): чем больше ставка, тем больше доля поля и шанс; 5% — комиссия ─────────
const BANK = { BET_MS: 12000, RUN_MS: 7500, END_MS: 5000, RAKE: 0.05, no: 0, phase: 'end', phaseAt: 0, seed: '', hash: '', revealed: '', bets: {}, win: null, hist: [] };
function bankStart() {
  BANK.no++; BANK.seed = crypto.randomBytes(32).toString('hex'); BANK.hash = sha256hex(BANK.seed);
  BANK.phase = 'bet'; BANK.phaseAt = Date.now(); BANK.bets = {}; BANK.win = null; BANK.revealed = '';
}
function bankPlayers() {
  return Object.entries(BANK.bets).map(([id, b]) => { const u = db.users[id] || {}; return { id, name: u.first_name || u.username || 'Игрок', avatar: u.photo_url || '', amount: b.amount }; })
    .sort((a, b) => b.amount - a.amount || (a.id < b.id ? -1 : 1));
}
function bankTick() {
  const now = Date.now();
  if (BANK.phase === 'bet' && now - BANK.phaseAt >= BANK.BET_MS) {
    const pl = bankPlayers();
    if (pl.length < 2) { // один игрок — возвращаем ставку
      for (const p of pl) { const u = db.users[p.id]; if (u) u.balance = Math.round((u.balance + p.amount) * 100) / 100; }
      BANK.bets = {}; BANK.win = { refund: true }; BANK.phase = 'end'; BANK.phaseAt = now; BANK.revealed = BANK.seed; saveDB(); return;
    }
    const total = pl.reduce((x, p) => x + p.amount, 0);
    const h = crypto.createHmac('sha256', BANK.seed).update('bank:' + BANK.no).digest('hex');
    const f = (i) => parseInt(h.slice(i * 13, i * 13 + 13), 16) / 2 ** 52;
    let acc = 0, w = pl[pl.length - 1]; const target = f(0) * total;
    for (const p of pl) { acc += p.amount; if (target < acc) { w = p; break; } }
    BANK.win = { uid: w.id, name: w.name, pot: total, prize: Math.floor(total * (1 - BANK.RAKE) * 100) / 100, px: f(1), py: f(2) };
    BANK.phase = 'run'; BANK.phaseAt = now;
  }
  if (BANK.phase === 'run' && now - BANK.phaseAt >= BANK.RUN_MS) {
    for (const p of bankPlayers()) {
      const u = db.users[p.id]; if (!u) continue;
      const win = p.id === BANK.win.uid ? BANK.win.prize : 0;
      if (win > 0) u.balance = Math.round((u.balance + win) * 100) / 100;
      recordGame(u, 'Банк', p.amount, win, win / p.amount);
    }
    BANK.hist.unshift({ name: BANK.win.name, prize: BANK.win.prize }); if (BANK.hist.length > 10) BANK.hist.pop();
    BANK.phase = 'end'; BANK.phaseAt = now; BANK.revealed = BANK.seed; saveDB();
  }
  if (BANK.phase === 'end' && now - BANK.phaseAt >= BANK.END_MS) bankStart();
}
bankStart(); setInterval(bankTick, 200);
function bankView(uid) {
  const pl = bankPlayers(); const me = BANK.bets[uid];
  const winIdx = BANK.win && BANK.win.uid ? pl.findIndex(p => p.id === BANK.win.uid) : -1;
  const showWin = BANK.phase === 'run' || BANK.phase === 'end';
  return { ok: true, no: BANK.no, phase: BANK.phase, now: Date.now(), phaseAt: BANK.phaseAt, betMs: BANK.BET_MS, runMs: BANK.RUN_MS, endMs: BANK.END_MS,
    hash: BANK.hash, revealed: BANK.revealed, players: pl.map(p => ({ name: p.name, avatar: p.avatar, amount: p.amount })), total: pl.reduce((x, p) => x + p.amount, 0),
    win: showWin && BANK.win ? { name: BANK.win.name, prize: BANK.win.prize, px: BANK.win.px, py: BANK.win.py, refund: !!BANK.win.refund, mine: BANK.win.uid === uid } : null,
    winIdx, me: me ? { amount: me.amount } : null, hist: BANK.hist, balance: (db.users[uid] || {}).balance || 0 };
}
app.post('/api/bank/state', (req, res) => res.json(bankView(String(req.body.userId || ''))));
app.post('/api/bank/bet', (req, res) => {
  const uid = String(req.body.userId || ''); const u = db.users[uid];
  if (!u) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(u, res)) return;
  if (BANK.phase !== 'bet') return res.json({ ok: false, error: 'Ставки закрыты — дождитесь следующего банка' });
  const amount = Math.floor(Number(req.body.amount));
  const have = BANK.bets[uid] ? BANK.bets[uid].amount : 0;
  if (!(amount >= 1) || have + amount > 100000) return res.json({ ok: false, error: 'Ставка от 1 до 100 000 ⭐' });
  if ((u.balance || 0) < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });
  u.balance = Math.round((u.balance - amount) * 100) / 100;
  BANK.bets[uid] = { amount: have + amount };
  saveDB(); res.json(bankView(uid));
});

// ───────── Plinko: путь шарика считает сервер (биномиальное распределение, RTP ≈ 96%) ─────────
function plinkoTable(rows, risk) {
  const g = { low: 1.5, mid: 2.5, high: 4 }[risk] || 2.5, base = { low: 0.45, mid: 0.2, high: 0.06 }[risk] || 0.2;
  const probs = []; let c = 1;
  for (let i = 0; i <= rows; i++) { probs.push(c / 2 ** rows); c = c * (rows - i) / (i + 1); }
  const raw = probs.map((_, i) => base + Math.pow(Math.abs(i - rows / 2) / (rows / 2), g));
  const k = 0.96 / raw.reduce((x, r, i) => x + r * probs[i], 0);
  return raw.map(r => Math.round(r * k * 100) / 100);
}
app.post('/api/game/plinko', (req, res) => {
  const uid = String(req.body.userId || ''); const user = db.users[uid];
  if (!user) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(user, res)) return;
  if (!allowRate('pk_' + uid, 450)) return res.status(429).json({ ok: false, error: 'Слишком быстро' });
  const rows = Math.min(16, Math.max(8, Math.floor(Number(req.body.rows) || 12)));
  const risk = ['low', 'mid', 'high'].includes(req.body.risk) ? req.body.risk : 'mid';
  const amount = Math.floor(Number(req.body.amount));
  if (!(amount >= 1 && amount <= 50000)) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
  if ((user.balance || 0) < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });
  const cs = String(req.body.clientSeed || 'tagup').replace(/[^\w-]/g, '').slice(0, 24) || 'tagup';
  const f = fairOf(uid);
  const h = crypto.createHmac('sha256', f.seed).update(`${cs}:${f.nonce}`).digest('hex');
  const nonce = f.nonce++;
  const path = []; for (let i = 0; i < rows; i++) path.push(parseInt(h[i], 16) >= 8 ? 1 : 0);
  const slot = path.reduce((x, y) => x + y, 0);
  const table = plinkoTable(rows, risk), mult = table[slot];
  const win = Math.floor(amount * mult * 100) / 100;
  user.balance = Math.round((user.balance - amount + win) * 100) / 100;
  recordGame(user, 'Plinko', amount, win, mult); saveDB();
  res.json({ ok: true, path, slot, mult, win, table, balance: user.balance, proof: { nonce, clientSeed: cs, hash: sha256hex(f.seed) } });
});

// ───────── Адвент: только звёзды и подарки из маркета, одно окно в день (по Москве) ─────────
function adventReward(k) { // 0..30 → 1–31 декабря, 31..34 → 1–4 января
  const special = { 11: { g: 'g_cup' }, 24: { g: 'c_santa' }, 30: { g: 'c_snowglobe' }, 31: { g: 'c_lantern' } };
  if (special[k]) return special[k];
  if (k % 4 === 2) return { g: ['g_heart', 'g_bear', 'g_rose', 'g_rocket', 'g_cake', 'g_diamond'][(k >> 2) % 6] };
  return { s: [5, 10, 15, 25, 50, 75, 100][k % 7] };
}
function adventToday() {
  const m = new Date(Date.now() + 3 * 3600e3), mo = m.getUTCMonth(), d = m.getUTCDate();
  if (mo === 11) return d - 1;
  if (mo === 0 && d <= 4) return 30 + d;
  return -1;
}
function adventView(u) {
  const claimed = (u.advent && u.advent.claimed) || {};
  const days = Array.from({ length: 35 }, (_, i) => {
    const r = adventReward(i), c = r.g ? TG_GIFTS_CATALOG.find(x => x.id === r.g) : null;
    return { i, label: i < 31 ? i + 1 : i - 30, stars: r.s || 0, gift: c ? { id: c.id, name: c.name, stars: c.stars } : null, claimed: !!claimed[i] };
  });
  return { ok: true, today: adventToday(), days, nextMs: 86400e3 - ((Date.now() + 3 * 3600e3) % 86400e3), balance: u.balance, gifts: u.gifts || [] };
}
app.post('/api/advent/state', (req, res) => {
  const u = db.users[String(req.body.userId || '')];
  if (!u) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  res.json(adventView(u));
});
app.post('/api/advent/claim', (req, res) => {
  const u = db.users[String(req.body.userId || '')];
  if (!u) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(u, res)) return;
  const k = adventToday();
  if (k < 0) return res.json(Object.assign(adventView(u), { ok: false, error: 'Календарь сейчас закрыт' }));
  u.advent = u.advent || { claimed: {} };
  if (u.advent.claimed[k]) return res.json(Object.assign(adventView(u), { ok: false, error: 'Сегодняшний подарок уже забран' }));
  const r = adventReward(k); let got;
  if (r.g) {
    const c = TG_GIFTS_CATALOG.find(x => x.id === r.g);
    const rec = { id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), catalogId: c.id, name: c.name, emoji: c.emoji, stars: c.stars, value: c.value || c.stars, source: 'advent', createdAt: Date.now() };
    u.gifts = u.gifts || []; u.gifts.unshift(rec); got = { gift: rec };
  } else { u.balance = Math.round((u.balance + r.s) * 100) / 100; got = { stars: r.s }; }
  u.advent.claimed[k] = Date.now(); saveDB();
  res.json(Object.assign(adventView(u), { got }));
});

// ───────── Апгрейд: шанс = 96% · ставка / цена цели. Бросок и выдача — только на сервере ─────────
app.post('/api/game/upgrade', (req, res) => {
  const uid = String(req.body.userId || ''); const user = db.users[uid];
  if (!user) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(user, res)) return;
  if (!allowRate('up_' + uid, 700)) return res.status(429).json({ ok: false, error: 'Слишком быстро' });
  const target = TG_GIFTS_CATALOG.find(x => x.id === req.body.targetId);
  if (!target) return res.json({ ok: false, error: 'Выберите цель' });
  user.gifts = user.gifts || [];
  let stakeVal = 0, giftIdx = -1, amount = 0;
  if (req.body.giftId) {
    giftIdx = user.gifts.findIndex(g => g.id === req.body.giftId);
    if (giftIdx < 0) return res.json({ ok: false, error: 'Подарок не найден в инвентаре' });
    stakeVal = Number(user.gifts[giftIdx].value || user.gifts[giftIdx].stars) || 0;
  } else {
    amount = Math.floor(Number(req.body.amount));
    if (!(amount >= 1 && amount <= 50000)) return res.json({ ok: false, error: 'Ставка от 1 до 50 000 ⭐' });
    if ((user.balance || 0) < amount) return res.json({ ok: false, error: 'Недостаточно ⭐' });
    stakeVal = amount;
  }
  if (!(target.stars > stakeVal)) return res.json({ ok: false, error: 'Цель должна быть дороже ставки' });
  const chance = Math.round(Math.min(0.95, 0.96 * stakeVal / target.stars) * 10000) / 10000;
  if (chance < 0.01) return res.json({ ok: false, error: 'Шанс меньше 1% — выберите цель подешевле' });
  const cs = String(req.body.clientSeed || 'tagup').replace(/[^\w-]/g, '').slice(0, 24) || 'tagup';
  const { r, nonce } = fairRoll(uid, cs);
  const win = r < chance;
  if (giftIdx >= 0) user.gifts.splice(giftIdx, 1); else user.balance = Math.round((user.balance - amount) * 100) / 100;
  if (win) {
    user.gifts.unshift({ id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6), catalogId: target.id, name: target.name, emoji: target.emoji, stars: target.stars, value: target.value || target.stars, source: 'upgrade', createdAt: Date.now() });
    if (user.gifts.length > 150) user.gifts.length = 150;
  }
  recordGame(user, 'Апгрейд', stakeVal, win ? target.stars : 0, win ? target.stars / stakeVal : 0);
  saveDB();
  res.json({ ok: true, win, roll: r, chance, balance: user.balance, gifts: user.gifts, target: { id: target.id, name: target.name, stars: target.stars }, proof: { nonce, clientSeed: cs, hash: sha256hex(fairOf(uid).seed) } });
});

app.post('/api/fair/info', (req, res) => {
  const f = fairOf(String(req.body.userId || ''));
  saveDB();
  res.json({ ok: true, hash: sha256hex(f.seed), nonce: f.nonce });
});
app.post('/api/fair/rotate', (req, res) => {
  const uid = String(req.body.userId || '');
  const old = fairOf(uid);
  const revealed = old.seed;
  db.fair[uid] = { seed: crypto.randomBytes(32).toString('hex'), nonce: 0 };
  saveDB();
  res.json({ ok: true, revealed, lastNonce: old.nonce, nextHash: sha256hex(db.fair[uid].seed) });
});

// Рулетка (европейская, 0–36). Ставки считаются ТОЛЬКО здесь.
const RL_RED = new Set([1, 3, 5, 7, 9, 12, 14, 16, 18, 19, 21, 23, 25, 27, 30, 32, 34, 36]);
const RL_KEY = /^(red|black|green|even|odd|low|high|d[123]|c[123]|n([0-9]|[12][0-9]|3[0-6]))$/;
function rlMultiplier(k, n) {
  const red = RL_RED.has(n);
  if (k === 'green' || k === 'n0') return n === 0 ? 36 : 0;
  if (k[0] === 'n') return Number(k.slice(1)) === n ? 36 : 0;
  if (n === 0) return 0;
  switch (k) {
    case 'red': return red ? 2 : 0;
    case 'black': return !red ? 2 : 0;
    case 'even': return n % 2 === 0 ? 2 : 0;
    case 'odd': return n % 2 === 1 ? 2 : 0;
    case 'low': return n <= 18 ? 2 : 0;
    case 'high': return n >= 19 ? 2 : 0;
    case 'd1': return n <= 12 ? 3 : 0;
    case 'd2': return n >= 13 && n <= 24 ? 3 : 0;
    case 'd3': return n >= 25 ? 3 : 0;
    case 'c1': return n % 3 === 1 ? 3 : 0;
    case 'c2': return n % 3 === 2 ? 3 : 0;
    case 'c3': return n % 3 === 0 ? 3 : 0;
  }
  return 0;
}
app.post('/api/game/roulette', (req, res) => {
  const uid = String(req.body.userId || '');
  const user = db.users[uid];
  if (!user) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(user, res)) return;
  if (!allowRate('rl_' + uid, 900)) return res.status(429).json({ ok: false, error: 'Слишком быстро' });

  const bets = {};
  for (const b of (Array.isArray(req.body.bets) ? req.body.bets.slice(0, 60) : [])) {
    const k = String(b && b.k || ''), a = Math.floor(Number(b && b.a));
    if (RL_KEY.test(k) && a >= 1 && a <= 100000) bets[k] = (bets[k] || 0) + a;
  }
  const total = Object.values(bets).reduce((x, y) => x + y, 0);
  if (!total) return res.json({ ok: false, error: 'Сделайте ставку' });
  if (total > 200000) return res.json({ ok: false, error: 'Слишком большая ставка' });
  if ((user.balance || 0) < total) return res.json({ ok: false, error: 'Недостаточно ⭐' });

  const clientSeed = String(req.body.clientSeed || 'tagup').replace(/[^\w-]/g, '').slice(0, 24) || 'tagup';
  const { r, nonce } = fairRoll(uid, clientSeed);
  const number = Math.floor(r * 37);
  let win = 0;
  for (const [k, a] of Object.entries(bets)) win += a * rlMultiplier(k, number);

  user.balance = Math.round((user.balance - total + win) * 100) / 100;
  user.lastSeen = Date.now();
  recordGame(user, 'Рулетка', total, win, total ? win / total : 0);
  saveDB();
  res.json({
    ok: true, number, color: number === 0 ? 'green' : RL_RED.has(number) ? 'red' : 'black',
    total, win, balance: user.balance,
    proof: { nonce, clientSeed, hash: sha256hex(fairOf(uid).seed) },
    liveFeed: db.liveFeed
  });
});

// ───────── Кейсы: состав, шансы и розыгрыш — только на сервере ─────────
const CASE_DEFS = [{"id": "ny_snow", "name": "Снеговики", "cat": "ny", "even": false, "items": ["m_26", "m_24", "m_48", "m_75", "m_76", "m_80", "c_santa"]}, {"id": "ny_frost", "name": "Мороз", "cat": "ny", "even": false, "items": ["m_29", "m_35", "m_34", "m_77", "m_70", "c_snowglobe", "c_santa"]}, {"id": "ny_santa", "name": "Дед Мороз", "cat": "ny", "even": false, "items": ["m_84", "m_83", "m_70", "m_35", "c_lantern", "c_snowglobe", "m_91"]}, {"id": "f_bear", "name": "Мишка или торт", "cat": "fifty", "even": true, "items": ["g_bear", "g_cake"]}, {"id": "f_rose", "name": "Роза или алмаз", "cat": "fifty", "even": true, "items": ["g_rose", "g_diamond"]}, {"id": "f_ice", "name": "Мороженое или ягоды", "cat": "fifty", "even": true, "items": ["m_12", "m_66"]}, {"id": "c_small", "name": "Мелочь", "cat": "change", "even": false, "items": ["g_heart", "g_bear", "g_rose", "m_2", "m_5", "m_10", "g_rocket"]}, {"id": "c_cozy", "name": "Уют", "cat": "change", "even": false, "items": ["m_26", "m_75", "m_76", "m_78", "m_81", "m_82"]}, {"id": "p_gold", "name": "Золото", "cat": "premium", "even": false, "items": ["m_91", "m_97", "m_102", "m_103", "m_100", "m_101"]}, {"id": "p_vip", "name": "VIP", "cat": "premium", "even": false, "items": ["m_99", "m_104", "m_93", "m_94", "m_96", "m_98", "c_crown"]}];
let caseViewCache = null;
function caseViews() {
  if (caseViewCache) return caseViewCache;
  caseViewCache = CASE_DEFS.map(def => {
    const items = def.items.map(id => TG_GIFTS_CATALOG.find(g => g.id === id)).filter(Boolean);
    const w = items.map(g => def.even ? 1 : 1 / Math.pow(g.stars, 1.25));
    const sum = w.reduce((a, b) => a + b, 0);
    const p = w.map(x => x / sum);
    const ev = items.reduce((t, g, i) => t + p[i] * g.stars, 0);   // возврат игроку ≈ 92%
    let price = Math.max(10, Math.round(ev / 0.92));
    price = price > 1000 ? Math.round(price / 10) * 10 : price > 100 ? Math.round(price / 5) * 5 : price;
    return { id: def.id, name: def.name, cat: def.cat, price,
      pool: items.map((g, i) => ({ id: g.id, name: g.name, stars: g.stars, chance: Number((p[i] * 100).toFixed(2)), p: p[i] })) };
  });
  return caseViewCache;
}
app.get('/api/cases', (req, res) => {
  res.json({ ok: true, cases: caseViews().map(c => ({ ...c, pool: c.pool.map(({ p, ...rest }) => rest) })) });
});
app.post('/api/game/case/open', (req, res) => {
  const uid = String(req.body.userId || '');
  const user = db.users[uid];
  if (!user) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (rejectIfBanned(user, res)) return;
  if (!allowRate('case_' + uid, 800)) return res.status(429).json({ ok: false, error: 'Слишком быстро' });
  const c = caseViews().find(x => x.id === String(req.body.caseId || ''));
  if (!c) return res.json({ ok: false, error: 'Кейс не найден' });
  if ((user.balance || 0) < c.price) return res.json({ ok: false, error: 'Недостаточно ⭐' });
  const clientSeed = String(req.body.clientSeed || 'tagup').replace(/[^\w-]/g, '').slice(0, 24) || 'tagup';
  const { r, nonce } = fairRoll(uid, clientSeed);
  let acc = 0, won = c.pool[c.pool.length - 1];
  for (const it of c.pool) { acc += it.p; if (r < acc) { won = it; break; } }
  user.balance = Math.round((user.balance - c.price) * 100) / 100;
  const cat = TG_GIFTS_CATALOG.find(g => g.id === won.id);
  user.gifts = user.gifts || [];
  user.gifts.unshift({ id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: cat.id, name: cat.name, emoji: cat.emoji, stars: cat.stars, value: cat.value, source: 'case', createdAt: Date.now() });
  if (user.gifts.length > 150) user.gifts.length = 150;
  recordGame(user, 'Кейсы', c.price, won.stars, won.stars / c.price);
  saveDB();
  res.json({ ok: true, item: { id: won.id, name: won.name, stars: won.stars }, balance: user.balance, gifts: user.gifts,
    proof: { nonce, clientSeed, hash: sha256hex(fairOf(uid).seed) }, liveFeed: db.liveFeed });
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
    tonBalance: u.tonBalance || 0,
    usdtBalance: u.usdtBalance || 0,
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
    cryptoDeposits: db.cryptoDeposits || [],
    cryptoOrders: db.cryptoOrders || [],
    cryptoWithdrawals: db.cryptoWithdrawals || [],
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

app.post('/api/admin/crypto/withdraw/resolve', async (req, res) => {
  const { adminId, requestId, withdrawalId, action } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const id = withdrawalId || requestId;
  db.cryptoWithdrawals = db.cryptoWithdrawals || [];
  const item = db.cryptoWithdrawals.find(w => w.id === id);
  if (!item) return res.status(404).json({ ok: false, error: 'Крипто-заявка не найдена' });
  if (item.status !== 'pending') return res.json({ ok: false, error: 'Заявка уже обработана' });

  const targetUser = ensureUser(item.userId);
  if (action === 'approve') {
    item.status = 'paid';
    if (/^\d+$/.test(item.userId)) {
      await tgApi('sendMessage', {
        chat_id: item.userId,
        text: `✅ Крипто-вывод *${item.cryptoAmount} ${item.asset}* (${item.stars} ⭐) на адрес \`${item.address}\` выполнен!`,
        parse_mode: 'Markdown'
      });
    }
  } else if (action === 'reject') {
    item.status = 'rejected';
    targetUser.balance = Math.round((targetUser.balance + item.stars) * 100) / 100;
    if (/^\d+$/.test(item.userId)) {
      await tgApi('sendMessage', {
        chat_id: item.userId,
        text: `↩️ Крипто-вывод *${item.cryptoAmount} ${item.asset}* отклонён. Возвращено *${item.stars} ⭐* на баланс.`,
        parse_mode: 'Markdown'
      });
    }
  }
  saveDB();
  res.json({ ok: true, cryptoWithdrawals: db.cryptoWithdrawals });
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
          stickerFileId: gift.sticker && gift.sticker.is_animated ? gift.sticker.file_id : '',
          stickerThumb: gift.sticker && gift.sticker.thumbnail ? gift.sticker.thumbnail.file_id : '',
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

    if (/^\/backup(@\w+)?(\s|$)/i.test(rawText) && ADMIN_IDS.includes(String(uid))) {
      const form = new FormData();
      form.append('chat_id', String(msg.chat.id));
      form.append('caption', `💾 Резервная копия TagUP · игроков: ${Object.keys(db.users).length}`);
      form.append('document', new Blob([persistence.snapshotString()], { type: 'application/json' }), 'db.json');
      await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, { method: 'POST', body: form });
      return res.sendStatus(200);
    }

    if (/^\/profile(@\w+)?(\s|$)/i.test(rawText)) {
      const user = ensureUser(uid, { first_name: tgFrom.first_name || 'Игрок', username: tgFrom.username || '' });
      saveDB();
      const botUser = await getBotUsername();
      const webAppUrl = `https://${req.headers.host}`;
      await tgApi('sendMessage', {
        chat_id: msg.chat.id,
        text:
          `👤 *Профиль TagUP*\n` +
          `Игрок: *${user.first_name}*${user.username ? ` (@${user.username})` : ''}\n` +
          `🆔 ID: \`${uid}\`\n\n` +
          `⭐ Баланс: *${Math.floor(user.balance)} ⭐*\n` +
          `🪙 TON / USDT: *${user.tonBalance || 0} TON* · *${user.usdtBalance || 0} USDT*\n` +
          `🎁 Подарков в инвентаре: *${(user.gifts || []).length}*\n` +
          `🎮 Игр сыграно: *${user.gamesPlayed || 0}*\n` +
          `🏆 Лучший выигрыш: *${Math.floor(user.bestWin || 0)} ⭐*\n` +
          `📈 Оборот: *${Math.floor(user.turnover || 0)} ⭐*\n` +
          `👥 Друзей приглашено: *${(user.referrals || []).length}*\n\n` +
          `🔗 Реферальная ссылка:\n\`https://t.me/${botUser}?start=ref_${uid}\``,
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: [[{ text: '🎮 Играть', web_app: { url: webAppUrl } }], [{ text: '🛟 Тех. поддержка', url: 'https://t.me/Twilikst' }]] }
      });
      return res.sendStatus(200);
    }

    if (/^\/(start|play)(@\w+)?(\s|$)/i.test(rawText)) {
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

      const caption =
        `👑TagUp — игры и задания за которые реально платят.\n\n` +
        `❄️ *Статистика TagUP*\n` +
        `👤 Игрок: *${user.first_name}*\n` +
        `⭐ Баланс: *${Math.floor(user.balance)} ⭐*\n` +
        `🪙 TON / USDT: *${user.tonBalance || 0} TON* · *${user.usdtBalance || 0} USDT*\n` +
        `🎁 NFT в инвентаре: *${(user.gifts || []).length}*\n` +
        `🎮 Сыграно игр: *${user.gamesPlayed || 0}*\n` +
        `👥 Приглашено друзей: *${(user.referrals || []).length}*\n\n` +
        `🔗 Ваша реферальная ссылка:\n\`${refLink}\``;
      const markup = { inline_keyboard: [[{ text: '🎄 Открыть TagUP', web_app: { url: webAppUrl } }]] };
      const sent = await sendStartVideo(msg.chat.id, caption, markup);
      if (!sent) await tgApi('sendMessage', { chat_id: msg.chat.id, text: caption, parse_mode: 'Markdown', reply_markup: markup });
    }
  }

  res.sendStatus(200);
});

const server = app.listen(PORT, async () => {
  console.log(`TagUP Server running on port ${PORT}`);
  persistence.bootstrap().catch((e) => {
    console.error('КРИТИЧНО: хранилище недоступно, сервер остановлен, чтобы не затереть данные.', e.message);
    process.exit(1);
  });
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

// Деплой/перезапуск: Render шлёт SIGTERM → дописываем данные и только потом выходим.
let exiting = false;
async function gracefulExit(sig) {
  if (exiting) return; exiting = true;
  console.log(`${sig}: сохраняю данные перед остановкой…`);
  try {
    server.close();
    await new Promise((r) => setTimeout(r, 400));
    await persistence.shutdown();
    console.log('Данные сохранены. Выход.');
  } catch (e) { console.error('Ошибка при остановке:', e); }
  process.exit(0);
}
process.on('SIGTERM', () => gracefulExit('SIGTERM'));
process.on('SIGINT', () => gracefulExit('SIGINT'));
