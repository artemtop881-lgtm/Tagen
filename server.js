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

app.use(express.json());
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
    if (loaded.users) db.users = loaded.users;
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
    fs.writeFileSync(
      DB_FILE,
      JSON.stringify(
        {
          users: db.users,
          withdrawals: db.withdrawals,
          giftTransfers: db.giftTransfers,
          promos: db.promos,
          news: db.news
        },
        null,
        2
      )
    );
  } catch (e) {
    console.error('Ошибка записи db.json:', e);
  }
}

function isAdminUser(uid) {
  return ADMIN_IDS.includes(String(uid));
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
  { id: 'g_heart', name: 'Сердце', emoji: '💘', stars: 15, value: 15, category: 'all', badge: '' },
  { id: 'g_bear', name: 'Мишка', emoji: '🧸', stars: 15, value: 15, category: 'all', badge: '' },
  { id: 'g_box', name: 'Коробка', emoji: '🎁', stars: 25, value: 25, category: 'all', badge: '' },
  { id: 'g_rose', name: 'Роза', emoji: '🌹', stars: 25, value: 25, category: 'all', badge: '' },
  { id: 'g_cake', name: 'Торт', emoji: '🎂', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_bouquet', name: 'Букет', emoji: '💐', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_rocket', name: 'Ракета', emoji: '🚀', stars: 50, value: 50, category: 'all', badge: '' },
  { id: 'g_cup', name: 'Кубок', emoji: '🏆', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_ring', name: 'Кольцо', emoji: '💍', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_diamond', name: 'Алмаз', emoji: '💎', stars: 100, value: 100, category: 'all', badge: '' },
  { id: 'g_champagne', name: 'Шампанское', emoji: '🍾', stars: 50, value: 50, category: 'all', badge: '' },

  { id: 'c_torch', name: 'Факел', emoji: '🔥', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_coffee', name: 'Кофе TG', emoji: '🥤', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_mask', name: 'Маска', emoji: '🎭', stars: 673, value: 673, category: 'collectible', badge: 'маркет' },
  { id: 'c_dogcap', name: 'Пёс в кепке', emoji: '🐶', stars: 460, value: 460, category: 'collectible', badge: 'маркет' },
  { id: 'c_liberty', name: 'Статуя', emoji: '🗽', stars: 443, value: 443, category: 'collectible', badge: 'маркет' },
  { id: 'c_noodles', name: 'Лапша', emoji: '🍜', stars: 412, value: 412, category: 'collectible', badge: 'маркет' },
  { id: 'c_swirl', name: 'Леденец круг', emoji: '🍭', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_lantern', name: 'Фонарь', emoji: '🏮', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_icecream', name: 'Эскимо', emoji: '🍨', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_flamingo', name: 'Фламинго', emoji: '🦩', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_backpack', name: 'Рюкзак', emoji: '🎒', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_stash', name: 'Пакет', emoji: '🛍️', stars: 472, value: 472, category: 'collectible', badge: 'маркет' },
  { id: 'c_muffin', name: 'Кекс 8', emoji: '🧁', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_poop', name: 'Смайл', emoji: '💩', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_2025', name: '2025', emoji: '🐍', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_sock', name: 'Носок', emoji: '🧦', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_candy', name: 'Карамель', emoji: '🍬', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_clover', name: 'Клевер', emoji: '🍀', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_socks', name: 'Гольфы', emoji: '🧦', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_owl', name: 'Сова в капюшоне', emoji: '🦉', stars: 30685, value: 30685, category: 'collectible', badge: 'маркет' },
  { id: 'c_hand', name: 'Золотая рука', emoji: '🤟', stars: 9147, value: 9147, category: 'collectible', badge: 'маркет' },
  { id: 'c_cat', name: 'Чёрный кот', emoji: '🐈‍⬛', stars: 18293, value: 18293, category: 'collectible', badge: 'маркет' },
  { id: 'c_perfume', name: 'Духи N5', emoji: '🧴', stars: 6099, value: 6099, category: 'collectible', badge: 'маркет' },
  { id: 'c_lamp', name: 'Лампа', emoji: '🪔', stars: 2471, value: 2471, category: 'collectible', badge: 'маркет' },
  { id: 'c_bag', name: 'Сумка', emoji: '👜', stars: 9733, value: 9733, category: 'collectible', badge: 'маркет' },
  { id: 'c_nail', name: 'Браслет', emoji: '💍', stars: 9795, value: 9795, category: 'collectible', badge: 'маркет' },
  { id: 'c_oscar', name: 'Статуэтка', emoji: '🏆', stars: 4927, value: 4927, category: 'collectible', badge: 'маркет' },
  { id: 'c_glasses', name: 'Очки', emoji: '🕶️', stars: 11146, value: 11146, category: 'collectible', badge: 'маркет' },
  { id: 'c_brick', name: 'Кирпич', emoji: '🧱', stars: 5712, value: 5712, category: 'collectible', badge: 'маркет' },
  { id: 'c_potion', name: 'Зелье', emoji: '🧪', stars: 5015, value: 5015, category: 'collectible', badge: 'маркет' },
  { id: 'c_helmet', name: 'Шлем', emoji: '🪖', stars: 13277, value: 13277, category: 'collectible', badge: 'маркет' },
  { id: 'c_bicep', name: 'Бицепс', emoji: '💪', stars: 2006, value: 2006, category: 'collectible', badge: 'маркет' },
  { id: 'c_plum', name: 'Слива', emoji: '🫐', stars: 2597, value: 2597, category: 'collectible', badge: 'маркет' },
  { id: 'c_cap', name: 'Кепка', emoji: '🧢', stars: 973, value: 973, category: 'collectible', badge: 'маркет' },
  { id: 'c_bell', name: 'Колокольчик', emoji: '🔔', stars: 737, value: 737, category: 'collectible', badge: 'маркет' },
  { id: 'c_cigar', name: 'Сигара', emoji: '🚬', stars: 3245, value: 3245, category: 'collectible', badge: 'маркет' },
  { id: 'c_signet', name: 'Перстень', emoji: '💍', stars: 2489, value: 2489, category: 'collectible', badge: 'маркет' },
  { id: 'c_voodoo', name: 'Кукла', emoji: '🧸', stars: 3063, value: 3063, category: 'collectible', badge: 'маркет' },
  { id: 'c_cathelm', name: 'Шлем кота', emoji: '🏍️', stars: 2833, value: 2833, category: 'collectible', badge: 'маркет' },
  { id: 'c_pacifier', name: 'Соска', emoji: '👶', stars: 2006, value: 2006, category: 'collectible', badge: 'маркет' },
  { id: 'c_lips', name: 'Губы', emoji: '💋', stars: 3541, value: 3541, category: 'collectible', badge: 'маркет' },
  { id: 'c_watch', name: 'Часы', emoji: '⌚', stars: 4355, value: 4355, category: 'collectible', badge: 'маркет' },
  { id: 'c_skull', name: 'Череп', emoji: '💀', stars: 2143, value: 2143, category: 'collectible', badge: 'маркет' },
  { id: 'c_crystal', name: 'Кристаллы', emoji: '💠', stars: 5724, value: 5724, category: 'collectible', badge: 'маркет' },
  { id: 'c_car', name: 'Машина', emoji: '🚙', stars: 5842, value: 5842, category: 'collectible', badge: 'маркет' },
  { id: 'c_frog', name: 'Лягушка', emoji: '🐸', stars: 3835, value: 3835, category: 'collectible', badge: 'маркет' },
  { id: 'c_mittens', name: 'Варежки', emoji: '🧤', stars: 643, value: 643, category: 'collectible', badge: 'маркет' },
  { id: 'c_papakha', name: 'Папаха', emoji: '🎩', stars: 2065, value: 2065, category: 'collectible', badge: 'маркет' },
  { id: 'c_heartpot', name: 'Флакон', emoji: '🍾', stars: 1233, value: 1233, category: 'collectible', badge: 'маркет' },
  { id: 'c_locket', name: 'Кулон ключ', emoji: '🔑', stars: 1652, value: 1652, category: 'collectible', badge: 'маркет' },
  { id: 'c_roseglass', name: 'Роза в колбе', emoji: '🥀', stars: 2183, value: 2183, category: 'collectible', badge: 'маркет' },
  { id: 'c_hairdryer', name: 'Фен', emoji: '💨', stars: 1151, value: 1151, category: 'collectible', badge: 'маркет' },
  { id: 'c_ringbox', name: 'Кольцо в боксе', emoji: '💍', stars: 2738, value: 2738, category: 'collectible', badge: 'маркет' },
  { id: 'c_webheart', name: 'Сердце в сети', emoji: '🕸️', stars: 1357, value: 1357, category: 'collectible', badge: 'маркет' },
  { id: 'c_candle', name: 'Свеча', emoji: '🕯️', stars: 873, value: 873, category: 'collectible', badge: 'маркет' },
  { id: 'c_skullflower', name: 'Цветок череп', emoji: '🌺', stars: 885, value: 885, category: 'collectible', badge: 'маркет' },
  { id: 'c_broom', name: 'Метла', emoji: '🧹', stars: 944, value: 944, category: 'collectible', badge: 'маркет' },
  { id: 'c_pumpkin', name: 'Тыква', emoji: '🎃', stars: 844, value: 844, category: 'collectible', badge: 'маркет' },
  { id: 'c_vinyl', name: 'Пластинка', emoji: '💿', stars: 708, value: 708, category: 'collectible', badge: 'маркет' },
  { id: 'c_santa', name: 'Шапка Санты', emoji: '🎅', stars: 584, value: 584, category: 'collectible', badge: 'маркет' },
  { id: 'c_cauldron', name: 'Котёл', emoji: '🧪', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_witchhat', name: 'Шляпа ведьмы', emoji: '🧙', stars: 525, value: 525, category: 'collectible', badge: 'маркет' },
  { id: 'c_bowtie', name: 'Бабочка', emoji: '🎀', stars: 443, value: 443, category: 'collectible', badge: 'маркет' },
  { id: 'c_snowglobe', name: 'Снежный шар', emoji: '🔮', stars: 574, value: 574, category: 'collectible', badge: 'маркет' },
  { id: 'c_surf', name: 'Сёрф', emoji: '🏄', stars: 460, value: 460, category: 'collectible', badge: 'маркет' },
  { id: 'c_berry', name: 'Клубника', emoji: '🍓', stars: 708, value: 708, category: 'collectible', badge: 'маркет' },
  { id: 'c_tophat', name: 'Цилиндр', emoji: '🎩', stars: 743, value: 743, category: 'collectible', badge: 'маркет' },
  { id: 'c_orb', name: 'Шар череп', emoji: '🔮', stars: 501, value: 501, category: 'collectible', badge: 'маркет' },
  { id: 'c_heels', name: 'Туфли', emoji: '👠', stars: 619, value: 619, category: 'collectible', badge: 'маркет' },
  { id: 'c_choco', name: 'Шоколад', emoji: '🍫', stars: 472, value: 472, category: 'collectible', badge: 'маркет' },
  { id: 'c_ufc', name: 'UFC Бокс', emoji: '🥊', stars: 1410, value: 1410, category: 'collectible', badge: 'маркет' },
  { id: 'c_mochi', name: 'Моти', emoji: '🍡', stars: 708, value: 708, category: 'collectible', badge: 'маркет' },
  { id: 'c_cats', name: 'Котики в сердце', emoji: '🐱', stars: 1002, value: 1002, category: 'collectible', badge: 'маркет' },
  { id: 'c_cocoa', name: 'Какао', emoji: '☕', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_mulled', name: 'Глинтвейн', emoji: '🍷', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_egg', name: 'Яйцо', emoji: '🥚', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_pen', name: 'Перо', emoji: '✒️', stars: 619, value: 619, category: 'collectible', badge: 'маркет' },
  { id: 'c_wreath', name: 'Венок', emoji: '🎄', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_pot', name: 'Горшок', emoji: '🏺', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_horse', name: 'Лошадка', emoji: '🐴', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_keycap', name: 'Клавиша', emoji: '⌨️', stars: 501, value: 501, category: 'collectible', badge: 'маркет' },
  { id: 'c_medal', name: 'Медаль', emoji: '🏅', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_book', name: 'Книга', emoji: '📕', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_moon', name: 'Месяц', emoji: '🌙', stars: 501, value: 501, category: 'collectible', badge: 'маркет' },
  { id: 'c_bday', name: 'B-Day', emoji: '🗓️', stars: 429, value: 429, category: 'collectible', badge: 'маркет' },
  { id: 'c_mushroom', name: 'Гриб', emoji: '🍄', stars: 555, value: 555, category: 'collectible', badge: 'маркет' },
  { id: 'c_eye', name: 'Глаз', emoji: '👁️', stars: 679, value: 679, category: 'collectible', badge: 'маркет' },
  { id: 'c_tamagotchi', name: 'Тамагочи', emoji: '🕹️', stars: 442, value: 442, category: 'collectible', badge: 'маркет' },
  { id: 'c_ginger', name: 'Пряник', emoji: '🍪', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_saber', name: 'Световой меч', emoji: '🗡️', stars: 531, value: 531, category: 'collectible', badge: 'маркет' },
  { id: 'c_sparkler', name: 'Хлопушка', emoji: '🎆', stars: 413, value: 413, category: 'collectible', badge: 'маркет' },
  { id: 'c_jug', name: 'Кувшин', emoji: '🫙', stars: 413, value: 413, category: 'collectible', badge: 'маркет' }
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
  const uid = String(id);
  if (!db.users[uid]) {
    db.users[uid] = {
      id: uid,
      username: profile.username || '',
      first_name: profile.first_name || 'Игрок',
      photo_url: profile.photo_url || '',
      balance: uid === 'guest_demo' ? 500 : 50,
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
    if (profile.first_name) db.users[uid].first_name = profile.first_name;
    if (profile.username) db.users[uid].username = profile.username;
    if (profile.photo_url) db.users[uid].photo_url = profile.photo_url;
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
  const code = String(rawCode || '').trim().toUpperCase();
  const reward = Number(amount);
  const limit = Math.max(1, parseInt(maxUses, 10) || 50);
  if (!code || !Number.isFinite(reward) || reward <= 0) {
    return { ok: false, error: 'Укажите корректный промокод и сумму больше 0' };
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
    }
  }

  return {
    upgrade: activeSets.upgrade.size,
    mines: activeSets.mines.size,
    cases: activeSets.cases.size
  };
}

function applyReferral(inviterId, inviteeId) {
  const inviterUid = String(inviterId || '');
  const inviteeUid = String(inviteeId || '');
  if (!inviterUid || !inviteeUid || inviterUid === inviteeUid) return { applied: false };

  const inviter = db.users[inviterUid];
  const invitee = ensureUser(inviteeUid);

  if (!inviter) return { applied: false };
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
    text: String(text || '').trim(),
    photo: photo ? String(photo).trim() : '',
    createdAt: Date.now()
  };
  db.news.unshift(item);
  if (db.news.length > 20) db.news.length = 20;
  saveDB();
  return item;
}

app.get('/api/tg-gifts', (req, res) => {
  res.json({ ok: true, gifts: TG_GIFTS_CATALOG });
});

app.post('/api/gifts/add-transfer', async (req, res) => {
  const { userId, giftId } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });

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

  const wonGift = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    catalogId: gift.catalogId || 'g_heart',
    name: gift.name || 'Подарок',
    emoji: gift.emoji || '🎁',
    stars: Number(gift.stars || gift.value || 50),
    value: Number(gift.value || gift.stars || 50),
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

  const sum = Math.floor(Number(amount));
  if (!Number.isFinite(sum) || sum < 50) {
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
  if (startParam && String(startParam).startsWith('ref_')) {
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
    news: db.news,
    gamePlayers: computeRealGamePlayers(),
    refBonusApplied,
    referralLink: `https://t.me/${botUser}?start=ref_${user.id}`,
    isAdmin: isAdminUser(user.id)
  });
});

app.post('/api/bet', (req, res) => {
  const { userId, game, bet, win, mult, itemWon, newBalance, countGame } = req.body;
  const uid = String(userId || 'guest_demo');
  const user = db.users[uid];

  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

  user.lastSeen = Date.now();

  if (typeof newBalance === 'number' && newBalance >= 0) {
    user.balance = Math.round(newBalance * 100) / 100;
  }

  const numBet = Math.max(0, Number(bet || 0));
  const numWin = Math.max(0, Number(win || 0));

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
      game,
      bet: Math.round(numBet),
      mult: Number(mult || 0).toFixed(2),
      win: Math.round(numWin),
      itemWon: itemWon || null,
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
    news: db.news,
    liveFeed: db.liveFeed
  });
});

app.post('/api/daily', (req, res) => {
  const { userId } = req.body;
  const user = db.users[String(userId)];
  if (!user) return res.status(404).json({ ok: false });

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
    news: db.news,
    users: usersList.slice(0, 50)
  });
});

app.post('/api/admin/promo/create', (req, res) => {
  const { adminId, code, amount, maxUses } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  const created = createOrUpdatePromo(code, amount, maxUses);
  res.json(created);
});

app.post('/api/admin/withdraw/resolve', async (req, res) => {
  const { adminId, requestId, action } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });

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

  const target = ensureUser(String(targetUserId));
  const val = Number(amount);
  if (Number.isNaN(val)) return res.status(400).json({ ok: false, error: 'Неверная сумма' });

  if (mode === 'set') {
    target.balance = Math.max(0, Math.round(val * 100) / 100);
  } else {
    target.balance = Math.max(0, Math.round((target.balance + val) * 100) / 100);
  }

  saveDB();
  res.json({ ok: true, target });
});

app.post('/api/admin/news', (req, res) => {
  const { adminId, text, photo } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  if (!String(text || '').trim() && !String(photo || '').trim()) {
    return res.status(400).json({ ok: false, error: 'Введите текст или укажите фото' });
  }
  const item = addNewsItem({ text, photo });
  res.json({ ok: true, item, news: db.news });
});

app.post('/api/admin/news/delete', (req, res) => {
  const { adminId, newsId } = req.body;
  if (!isAdminUser(adminId)) return res.status(403).json({ ok: false, error: 'Нет прав администратора' });
  db.news = db.news.filter(n => n.id !== newsId);
  saveDB();
  res.json({ ok: true, news: db.news });
});

app.post('/api/create-invoice', async (req, res) => {
  const { userId, stars } = req.body;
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
