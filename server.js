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

const GAMES_DIR = path.join(__dirname, 'games');
if (!fs.existsSync(GAMES_DIR)) {
  fs.mkdirSync(GAMES_DIR, { recursive: true });
}

app.use(express.json({ limit: '256kb' }));
app.use('/games', express.static(GAMES_DIR));
app.use(express.static(path.join(__dirname, 'public')));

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
      text: 'Новогодний сезон TagUP открыт! Подарки, кейсы, мины и апгрейд уже в игре.',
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
        news: db.news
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
function allowRate(key, gapMs = 250) {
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
  return String(slug || '')
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, ch => ch.toUpperCase());
}

function loadCustomGames() {
  try {
    if (!fs.existsSync(GAMES_DIR)) return [];
    const entries = fs.readdirSync(GAMES_DIR, { withFileTypes: true });
    const iconNames = ['icon.png', 'icon.jpg', 'icon.jpeg', 'icon.webp', 'icon.svg', 'icon.gif'];
    const games = [];

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const slug = entry.name;
      if (!/^[a-zA-Z0-9_-]+$/.test(slug)) continue;

      const gameDir = path.join(GAMES_DIR, slug);
      const files = fs.readdirSync(gameDir);

      let meta = {};
      const metaPath = path.join(gameDir, 'game.json');
      if (fs.existsSync(metaPath)) {
        try {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        } catch (e) {
          console.error(`Ошибка game.json в игре ${slug}:`, e);
        }
      }

      const htmlFile =
        files.includes('index.html')
          ? 'index.html'
          : files.find(f => f.toLowerCase().endsWith('.html')) || 'index.html';

      const foundIcon = iconNames.find(name => files.includes(name));
      const iconUrl = meta.icon
        ? (String(meta.icon).startsWith('http') || String(meta.icon).startsWith('/')
            ? String(meta.icon)
            : `/games/${slug}/${String(meta.icon).replace(/^\/+/, '')}`)
        : foundIcon
          ? `/games/${slug}/${foundIcon}`
          : '';

      games.push({
        id: `custom_${slug}`,
        slug,
        title: String(meta.title || formatTitleFromSlug(slug)).slice(0, 60),
        badge: String(meta.badge || 'NEW').slice(0, 16),
        category: String(meta.category || 'custom').slice(0, 24),
        description: String(meta.description || '').slice(0, 160),
        icon: iconUrl,
        url: `/games/${slug}/${htmlFile}`,
        players: computeRealGamePlayers()[slug] || 0
      });
    }

    return games;
  } catch (e) {
    console.error('Ошибка чтения папки games:', e);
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
  if (!fileId || !BOT_TOKEN) return '';
  const info = await tgApi('getFile', { file_id: fileId });
  if (info.ok && info.result && info.result.file_path) {
    return `https://api.telegram.org/file/bot${BOT_TOKEN}/${info.result.file_path}`;
  }
  return '';
}

const TG_GIFTS_CATALOG = [
  { id: 'g_heart', name: 'Love Heart', emoji: '💘', stars: 15, value: 15, category: 'all', badge: '' },
  { id: 'g_bear', name: 'Teddy Bear', emoji: '🧸', stars: 15, value: 15, category: 'all', badge: '' },
  { id: 'g_box', name: 'Holiday Box', emoji: '🎁', stars: 25, value: 25, category: 'all', badge: '' },
  { id: 'g_rose', name: 'Red Rose', emoji: '🌹', stars: 25, value: 25, category: 'all', badge: '' },
  { id: 'g_cake', name: 'Festive Cake', emoji: '🎂', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_bouquet', name: 'Winter Bouquet', emoji: '💐', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_rocket', name: 'Holiday Rocket', emoji: '🚀', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_cup', name: 'Golden Cup', emoji: '🏆', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_ring', name: 'Royal Ring', emoji: '💍', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_diamond', name: 'Ice Diamond', emoji: '💎', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_champagne', name: 'New Year Fizz', emoji: '🍾', stars: 50, value: 50, category: 'all', badge: '' },

  { id: 'c_torch', name: 'Torch', emoji: '🔥', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_coffee', name: 'TG Coffee', emoji: '🥤', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_mask', name: 'Neon Mask', emoji: '🎭', stars: 673, value: 673, category: 'collectible', badge: 'NEON' },
  { id: 'c_dogcap', name: 'Cap Dog', emoji: '🐶', stars: 460, value: 460, category: 'collectible', badge: 'NEON' },
  { id: 'c_liberty', name: 'Liberty', emoji: '🗽', stars: 443, value: 443, category: 'collectible', badge: 'NEON' },
  { id: 'c_noodles', name: 'Noodles', emoji: '🍜', stars: 412, value: 412, category: 'collectible', badge: 'NEON' },
  { id: 'c_swirl', name: 'Candy Swirl', emoji: '🍭', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_lantern', name: 'Winter Lantern', emoji: '🏮', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_icecream', name: 'Frost Cone', emoji: '🍨', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_flamingo', name: 'Flamingo', emoji: '🦩', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_backpack', name: 'Backpack', emoji: '🎒', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_stash', name: 'Shopping Bag', emoji: '🛍️', stars: 472, value: 472, category: 'collectible', badge: 'NEON' },
  { id: 'c_muffin', name: 'Cupcake 8', emoji: '🧁', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_poop', name: 'Poo Emoji', emoji: '💩', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_2025', name: 'Snake 2025', emoji: '🐍', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_sock', name: 'Christmas Sock', emoji: '🧦', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_candy', name: 'Sweet Candy', emoji: '🍬', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_clover', name: 'Lucky Clover', emoji: '🍀', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_socks', name: 'Frost Socks', emoji: '🧦', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_owl', name: 'Hoodie Owl', emoji: '🦉', stars: 30685, value: 30685, category: 'collectible', badge: 'VIP' },
  { id: 'c_hand', name: 'Golden Hand', emoji: '🤟', stars: 9147, value: 9147, category: 'collectible', badge: 'VIP' },
  { id: 'c_cat', name: 'Black Cat', emoji: '🐈‍⬛', stars: 18293, value: 18293, category: 'collectible', badge: 'VIP' },
  { id: 'c_perfume', name: 'Perfume N5', emoji: '🧴', stars: 6099, value: 6099, category: 'collectible', badge: 'RARE' },
  { id: 'c_lamp', name: 'Genie Lamp', emoji: '🪔', stars: 2471, value: 2471, category: 'collectible', badge: 'RARE' },
  { id: 'c_bag', name: 'Luxury Bag', emoji: '👜', stars: 9733, value: 9733, category: 'collectible', badge: 'VIP' },
  { id: 'c_nail', name: 'Crystal Ring', emoji: '💍', stars: 9795, value: 9795, category: 'collectible', badge: 'VIP' },
  { id: 'c_oscar', name: 'Gold Trophy', emoji: '🏆', stars: 4927, value: 4927, category: 'collectible', badge: 'RARE' },
  { id: 'c_glasses', name: 'Neon Shades', emoji: '🕶️', stars: 11146, value: 11146, category: 'collectible', badge: 'VIP' },
  { id: 'c_brick', name: 'Gold Brick', emoji: '🧱', stars: 5712, value: 5712, category: 'collectible', badge: 'RARE' },
  { id: 'c_potion', name: 'Magic Potion', emoji: '🧪', stars: 5015, value: 5015, category: 'collectible', badge: 'RARE' },
  { id: 'c_helmet', name: 'Steel Helmet', emoji: '🪖', stars: 13277, value: 13277, category: 'collectible', badge: 'VIP' },
  { id: 'c_bicep', name: 'Power Flex', emoji: '💪', stars: 2006, value: 2006, category: 'collectible', badge: 'RARE' },
  { id: 'c_plum', name: 'Frost Plum', emoji: '🫐', stars: 2597, value: 2597, category: 'collectible', badge: 'RARE' },
  { id: 'c_cap', name: 'Street Cap', emoji: '🧢', stars: 973, value: 973, category: 'collectible', badge: 'NEON' },
  { id: 'c_bell', name: 'Jingle Bell', emoji: '🔔', stars: 737, value: 737, category: 'collectible', badge: 'NEON' },
  { id: 'c_cigar', name: 'Gold Cigar', emoji: '🚬', stars: 3245, value: 3245, category: 'collectible', badge: 'RARE' },
  { id: 'c_signet', name: 'Signet Ring', emoji: '💍', stars: 2489, value: 2489, category: 'collectible', badge: 'RARE' },
  { id: 'c_voodoo', name: 'Plush Doll', emoji: '🧸', stars: 3063, value: 3063, category: 'collectible', badge: 'RARE' },
  { id: 'c_cathelm', name: 'Rider Helm', emoji: '🏍️', stars: 2833, value: 2833, category: 'collectible', badge: 'RARE' },
  { id: 'c_pacifier', name: 'Baby Pacifier', emoji: '👶', stars: 2006, value: 2006, category: 'collectible', badge: 'RARE' },
  { id: 'c_lips', name: 'Neon Lips', emoji: '💋', stars: 3541, value: 3541, category: 'collectible', badge: 'RARE' },
  { id: 'c_watch', name: 'Chrono Watch', emoji: '⌚', stars: 4355, value: 4355, category: 'collectible', badge: 'RARE' },
  { id: 'c_skull', name: 'Frost Skull', emoji: '💀', stars: 2143, value: 2143, category: 'collectible', badge: 'RARE' },
  { id: 'c_crystal', name: 'Ice Crystal', emoji: '💠', stars: 5724, value: 5724, category: 'collectible', badge: 'RARE' },
  { id: 'c_car', name: 'Snow SUV', emoji: '🚙', stars: 5842, value: 5842, category: 'collectible', badge: 'RARE' },
  { id: 'c_frog', name: 'Frost Frog', emoji: '🐸', stars: 3835, value: 3835, category: 'collectible', badge: 'RARE' },
  { id: 'c_mittens', name: 'Winter Mittens', emoji: '🧤', stars: 643, value: 643, category: 'collectible', badge: 'NEON' },
  { id: 'c_papakha', name: 'Papakha', emoji: '🎩', stars: 2065, value: 2065, category: 'collectible', badge: 'RARE' },
  { id: 'c_heartpot', name: 'Love Bottle', emoji: '🍾', stars: 1233, value: 1233, category: 'collectible', badge: 'NEON' },
  { id: 'c_locket', name: 'Key Locket', emoji: '🔑', stars: 1652, value: 1652, category: 'collectible', badge: 'NEON' },
  { id: 'c_roseglass', name: 'Glass Rose', emoji: '🥀', stars: 2183, value: 2183, category: 'collectible', badge: 'RARE' },
  { id: 'c_hairdryer', name: 'Turbo Dryer', emoji: '💨', stars: 1151, value: 1151, category: 'collectible', badge: 'NEON' },
  { id: 'c_ringbox', name: 'Ring Box', emoji: '💍', stars: 2738, value: 2738, category: 'collectible', badge: 'RARE' },
  { id: 'c_webheart', name: 'Web Heart', emoji: '🕸️', stars: 1357, value: 1357, category: 'collectible', badge: 'NEON' },
  { id: 'c_candle', name: 'Winter Candle', emoji: '🕯️', stars: 873, value: 873, category: 'collectible', badge: 'NEON' },
  { id: 'c_skullflower', name: 'Skull Blossom', emoji: '🌺', stars: 885, value: '885', category: 'collectible', badge: 'NEON' },
  { id: 'c_broom', name: 'Magic Broom', emoji: '🧹', stars: 944, value: 944, category: 'collectible', badge: 'NEON' },
  { id: 'c_pumpkin', name: 'Frost Pumpkin', emoji: '🎃', stars: 844, value: 844, category: 'collectible', badge: 'NEON' },
  { id: 'c_vinyl', name: 'Neon Vinyl', emoji: '💿', stars: 708, value: 708, category: 'collectible', badge: 'NEON' },
  { id: 'c_santa', name: 'Santa Hat', emoji: '🎅', stars: 584, value: 584, category: 'collectible', badge: 'NEON' },
  { id: 'c_cauldron', name: 'Witch Cauldron', emoji: '🧪', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_witchhat', name: 'Wizard Hat', emoji: '🧙', stars: 525, value: 525, category: 'collectible', badge: 'NEON' },
  { id: 'c_bowtie', name: 'Holiday Bow', emoji: '🎀', stars: 443, value: 443, category: 'collectible', badge: 'NEON' },
  { id: 'c_snowglobe', name: 'Snow Globe', emoji: '🔮', stars: 574, value: 574, category: 'collectible', badge: 'NEON' },
  { id: 'c_surf', name: 'Winter Surf', emoji: '🏄', stars: 460, value: 460, category: 'collectible', badge: 'NEON' },
  { id: 'c_berry', name: 'Frost Berry', emoji: '🍓', stars: 708, value: 708, category: 'collectible', badge: 'NEON' },
  { id: 'c_tophat', name: 'Top Hat', emoji: '🎩', stars: 743, value: 743, category: 'collectible', badge: 'NEON' },
  { id: 'c_orb', name: 'Skull Orb', emoji: '🔮', stars: 501, value: 501, category: 'collectible', badge: 'NEON' },
  { id: 'c_heels', name: 'Neon Heels', emoji: '👠', stars: 619, value: 619, category: 'collectible', badge: 'NEON' },
  { id: 'c_choco', name: 'Choco Bar', emoji: '🍫', stars: 472, value: 472, category: 'collectible', badge: 'NEON' },
  { id: 'c_ufc', name: 'Fight Gloves', emoji: '🥊', stars: 1410, value: 1410, category: 'collectible', badge: 'NEON' },
  { id: 'c_mochi', name: 'Sweet Mochi', emoji: '🍡', stars: 708, value: 708, category: 'collectible', badge: 'NEON' },
  { id: 'c_cats', name: 'Love Cats', emoji: '🐱', stars: 1002, value: 1002, category: 'collectible', badge: 'NEON' },
  { id: 'c_cocoa', name: 'Hot Cocoa', emoji: '☕', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_mulled', name: 'Mulled Wine', emoji: '🍷', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_egg', name: 'Frost Egg', emoji: '🥚', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_pen', name: 'Gold Quill', emoji: '✒️', stars: 619, value: 619, category: 'collectible', badge: 'NEON' },
  { id: 'c_wreath', name: 'Pine Wreath', emoji: '🎄', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_pot', name: 'Clay Pot', emoji: '🏺', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_horse', name: 'Frost Pony', emoji: '🐴', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_keycap', name: 'Neon Keycap', emoji: '⌨️', stars: 501, value: 501, category: 'collectible', badge: 'NEON' },
  { id: 'c_medal', name: 'Star Medal', emoji: '🏅', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_book', name: 'Winter Book', emoji: '📕', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_moon', name: 'Crescent Moon', emoji: '🌙', stars: 501, value: 501, category: 'collectible', badge: 'NEON' },
  { id: 'c_bday', name: 'B-Day Card', emoji: '🗓️', stars: 429, value: 429, category: 'collectible', badge: 'NEON' },
  { id: 'c_mushroom', name: 'Neon Shroom', emoji: '🍄', stars: 555, value: 555, category: 'collectible', badge: 'NEON' },
  { id: 'c_eye', name: 'Cyber Eye', emoji: '👁️', stars: 679, value: 679, category: 'collectible', badge: 'NEON' },
  { id: 'c_tamagotchi', name: 'Retro Pet', emoji: '🕹️', stars: 442, value: 442, category: 'collectible', badge: 'NEON' },
  { id: 'c_ginger', name: 'Gingerbread', emoji: '🍪', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_saber', name: 'Frost Saber', emoji: '🗡️', stars: 531, value: 531, category: 'collectible', badge: 'NEON' },
  { id: 'c_sparkler', name: 'Sparkler', emoji: '🎆', stars: 413, value: 413, category: 'collectible', badge: 'NEON' },
  { id: 'c_jug', name: 'Frost Jug', emoji: '🫙', stars: 413, value: 413, category: 'collectible', badge: 'NEON' }
].map(item => ({ ...item, value: Number(item.value) }));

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
      balance: uid === 'guest_demo' ? 500 : 50,
      banned: false,
      banReason: '',
      gamesPlayed: 0,
      winsCount: 0,
      turnover: 0,
      bestWin: 0,
      bestGame: 'Мины',
      gameCounts: { 'Апгрейд': 0, 'Мины': 0, 'Кейсы': 0 },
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
    if (!db.users[uid].bestGame) db.users[uid].bestGame = 'Мины';
    if (!db.users[uid].gameCounts) db.users[uid].gameCounts = { 'Апгрейд': 0, 'Мины': 0, 'Кейсы': 0 };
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
    return { ok: false, error: 'Укажите промокод и сумму от 1 до 5000 ₽' };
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
    cases: new Set()
  };

  for (const ev of db.liveFeed) {
    if (ev.time && ev.time >= cutoff) {
      const keyName = `${ev.user}_${ev.game}`;
      if (ev.game === 'Апгрейд') activeSets.upgrade.add(keyName);
      else if (ev.game === 'Мины') activeSets.mines.add(keyName);
      else if (ev.game === 'Кейсы') activeSets.cases.add(keyName);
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

// Динамический список игр из папки /games
app.get('/api/games', (req, res) => {
  res.json({ ok: true, games: loadCustomGames() });
});

// Список игроков (ник, username, ID, статус бана)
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

app.get('/api/tg-gifts', (req, res) => {
  res.json({ ok: true, gifts: TG_GIFTS_CATALOG });
});

app.post('/api/gifts/add-transfer', async (req, res) => {
  const { userId, giftId } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
  if (rejectIfBanned(user, res)) return;

  const catalogItem = TG_GIFTS_CATALOG.find(g => g.id === giftId) || TG_GIFTS_CATALOG[0];
  const giftRecord = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: catalogItem.id,
    name: catalogItem.name,
    emoji: catalogItem.emoji,
    stars: catalogItem.stars,
    value: catalogItem.value,
    recipientUsername: RECEIVER_USERNAME,
    recipientId: RECEIVER_ID,
    createdAt: Date.now()
  };

  user.gifts.unshift(giftRecord);
  if (user.gifts.length > 100) user.gifts.length = 100;

  db.giftTransfers.unshift({
    id: giftRecord.id,
    userId: String(user.id),
    username: user.username || '',
    first_name: user.first_name || 'Игрок',
    recipientUsername: RECEIVER_USERNAME,
    recipientId: RECEIVER_ID,
    name: giftRecord.name,
    emoji: giftRecord.emoji,
    stars: giftRecord.stars,
    value: giftRecord.value,
    createdAt: Date.now()
  });
  if (db.giftTransfers.length > 150) db.giftTransfers.length = 150;

  saveDB();

  const profileUrl = user.username ? `https://t.me/${user.username}` : `tg://user?id=${user.id}`;
  await tgApi('sendMessage', {
    chat_id: RECEIVER_ID,
    text:
      `🎁 *Передан подарок (@${RECEIVER_USERNAME})*\n` +
      `${giftRecord.emoji} *${giftRecord.name}* (${giftRecord.stars.toLocaleString('ru-RU')} ⭐)\n` +
      `👤 От игрока: *${user.first_name}* ${user.username ? `(@${user.username})` : ''}\n` +
      `🆔 ID игрока: \`${user.id}\``,
    parse_mode: 'Markdown',
    reply_markup: {
      inline_keyboard: [[{ text: '👤 Аккаунт игрока', url: profileUrl }]]
    }
  });

  res.json({ ok: true, gift: giftRecord, gifts: user.gifts });
});

app.post('/api/gifts/use-in-game', (req, res) => {
  const { userId, giftId } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });
  if (rejectIfBanned(user, res)) return;

  const idx = (user.gifts || []).findIndex(g => g.id === giftId);
  if (idx === -1) return res.status(404).json({ ok: false, error: 'Подарок не найден в профиле' });

  const [removed] = user.gifts.splice(idx, 1);
  saveDB();
  res.json({ ok: true, gift: removed, gifts: user.gifts });
});

app.post('/api/gifts/return-win', (req, res) => {
  const { userId, gift } = req.body;
  const user = db.users[String(userId || '')];
  if (!user || !gift) return res.status(404).json({ ok: false, error: 'Данные не найдены' });
  if (rejectIfBanned(user, res)) return;

  const wonGift = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: gift.catalogId || 'g_heart',
    name: String(gift.name || 'Gift').slice(0, 64),
    emoji: String(gift.emoji || '🎁').slice(0, 12),
    stars: Math.max(1, Math.min(500000, Number(gift.stars || gift.value || 50))),
    value: Math.max(1, Math.min(500000, Number(gift.value || gift.stars || 50))),
    recipientUsername: RECEIVER_USERNAME,
    recipientId: RECEIVER_ID,
    createdAt: Date.now()
  };

  user.gifts.unshift(wonGift);
  if (user.gifts.length > 100) user.gifts.length = 100;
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
    return res.status(400).json({ ok: false, error: 'Минимальная сумма вывода — 50 ₽' });
  }
  if (user.balance < sum) {
    return res.status(400).json({ ok: false, error: 'Недостаточно средств на балансе' });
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
          `💰 Сумма: *${sum} ₽*\n` +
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
          text: `🎉 По вашей реферальной ссылке перешёл друг (${user.first_name})! Начислено +30 ₽.`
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
  if (!allowRate('bet_' + uid, 180)) {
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

// Бан / разбан игрока
app.post('/api/admin/ban', (req, res) => {
  const { adminId, targetUserId, banned, reason } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const uid = String(targetUserId || '').trim();
  const target = db.users[uid];
  if (!target) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
  if (isAdminUser(uid)) return res.status(400).json({ ok: false, error: 'Нельзя заблокировать администратора' });

  target.banned = Boolean(banned);
  target.banReason = target.banned ? String(reason || 'Нарушение правил').trim().slice(0, 140) : '';
  saveDB();
  res.json({ ok: true, target });
});

// Выдача подарка игроку в Mine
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
  if (target.gifts.length > 100) target.gifts.length = 100;
  saveDB();
  res.json({ ok: true, gifts: target.gifts, grantedGift });
});

app.post('/api/admin/promo/create', (req, res) => {
  const { adminId, code, amount, maxUses } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });
  const created = createOrUpdatePromo(code, amount, maxUses);
  res.json(created);
});

app.post('/api/admin/withdraw/resolve', async (req, res) => {
  const { adminId, requestId, action } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const item = db.withdrawals.find(w => w.id === requestId);
  if (!item) return res.status(404).json({ ok: false, error: 'Заявка не найдена' });
  if (item.status !== 'pending') {
    return res.json({ ok: false, error: 'Заявка уже обработана' });
  }

  const targetUser = ensureUser(item.userId);

  if (action === 'approve') {
    item.status = 'paid';
    if (/^\d+$/.test(item.userId)) {
      await tgApi('sendMessage', {
        chat_id: item.userId,
        text: `✅ Ваша заявка на вывод *${item.amount} ₽* выполнена!`,
        parse_mode: 'Markdown'
      });
    }
  } else if (action === 'reject') {
    item.status = 'rejected';
    targetUser.balance = Math.round((targetUser.balance + item.amount) * 100) / 100;
    if (/^\d+$/.test(item.userId)) {
      await tgApi('sendMessage', {
        chat_id: item.userId,
        text: `↩️ Заявка на вывод *${item.amount} ₽* отклонена. Средства возвращены на игровой баланс.`,
        parse_mode: 'Markdown'
      });
    }
  }

  saveDB();
  res.json({ ok: true, withdrawals: db.withdrawals });
});

app.post('/api/admin/balance', (req, res) => {
  const { adminId, targetUserId, amount, mode } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!allowRate('admin_' + adminId, 250)) return res.status(429).json({ ok: false, error: 'Слишком частые запросы' });

  const target = ensureUser(String(targetUserId));
  const val = Number(amount);
  if (!Number.isFinite(val) || val < 0 || val > 50000) {
    return res.status(400).json({ ok: false, error: 'Сумма должна быть от 0 до 50 000 ₽' });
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
    description: `Зачисление ${totalCredit} ₽ на игровой баланс TagUP`,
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
        text: `🎄 Оплата прошла успешно! На баланс TagUP зачислено +${credit} ₽.`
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
            `🎟 *Промокод сохранён*\nКод: \`${created.promo.code}\`\nНаграда: *${created.promo.amount} ₽*\nЛимит: *${created.promo.maxUses}*`,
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
            text: `👥 По вашей реферальной ссылке перешёл друг (${user.first_name})! Вам начислено +30 ₽.`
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
          `💰 Баланс: *${Math.floor(user.balance)} ₽*\n` +
          `🎁 Подарков: *${(user.gifts || []).length}*\n` +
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
    await tgApi('setWebhook', { url: hookUrl });
  }
});
