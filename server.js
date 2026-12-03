const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const CHANNEL_USERNAME = 'tagenup';
const CHANNEL_TASK_REWARD = 25;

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
      text: 'Новогодний сезон TagUP открыт! Снежинки, кейсы, мины и апгрейд уже в игре.',
      photo: '/items/case_winter.png',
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

const DEFAULT_GIFT_PRESETS = [
  { id: 'tg_bear_frost', title: 'Frost Bear', pattern: 'Снежный узор', value: 150, icon: '🧸', img: '/items/bear/1.png' },
  { id: 'tg_rose_velvet', title: 'Velvet Rose', pattern: 'Бархатный орнамент', value: 220, icon: '🌹', img: '/items/rose/1.png' },
  { id: 'tg_heart_neon', title: 'Neon Heart', pattern: 'Неоновые волны', value: 300, icon: '💖', img: '/items/heart/1.png' },
  { id: 'tg_cap_gold', title: 'Golden Cap', pattern: 'Королевский узор', value: 450, icon: '🧢', img: '/items/cap/1.png' },
  { id: 'tg_skull_shadow', title: 'Shadow Skull', pattern: 'Тёмный узор', value: 900, icon: '💀', img: '/items/skull/1.png' }
];

async function fetchTelegramGiftsCatalog() {
  const catalog = [...DEFAULT_GIFT_PRESETS];
  if (!BOT_TOKEN) return catalog;

  try {
    const resp = await tgApi('getAvailableGifts', {});
    if (resp.ok && resp.result && Array.isArray(resp.result.gifts)) {
      const apiGifts = resp.result.gifts.slice(0, 20);
      for (const g of apiGifts) {
        let imgUrl = '';
        if (g.sticker && g.sticker.thumbnail && g.sticker.thumbnail.file_id) {
          imgUrl = await getTelegramFileUrl(g.sticker.thumbnail.file_id);
        } else if (g.sticker && g.sticker.file_id) {
          imgUrl = await getTelegramFileUrl(g.sticker.file_id);
        }
        catalog.push({
          id: `api_${g.id}`,
          title: g.sticker?.emoji ? `${g.sticker.emoji} Gift #${String(g.id).slice(-4)}` : `Telegram Gift #${String(g.id).slice(-4)}`,
          pattern: 'Telegram Gift',
          value: Number(g.star_count || 100),
          icon: g.sticker?.emoji || '🎁',
          img: imgUrl || '/items/case_winter.png'
        });
      }
    }
  } catch (e) {
    console.error('Ошибка получения getAvailableGifts:', e);
  }
  return catalog;
}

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

// Каталог подарков Telegram + пресеты с узорами
app.get('/api/tg-gifts', async (req, res) => {
  const gifts = await fetchTelegramGiftsCatalog();
  res.json({ ok: true, gifts });
});

// Добавить подарок в профиль и передать на аккаунт админа
app.post('/api/gifts/add-transfer', async (req, res) => {
  const { userId, title, pattern, nftLink, value, icon, img } = req.body;
  const user = db.users[String(userId || '')];
  if (!user) return res.status(404).json({ ok: false, error: 'Пользователь не найден' });

  const cleanTitle = String(title || '').trim();
  const cleanLink = String(nftLink || '').trim();
  if (!cleanTitle && !cleanLink) {
    return res.status(400).json({ ok: false, error: 'Выберите подарок или укажите ссылку t.me/nft/...' });
  }

  const finalTitle = cleanTitle || cleanLink.split('/').pop() || 'NFT Gift';
  const finalPattern = String(pattern || 'Классический узор').trim();
  const finalValue = Math.max(0, Number(value || 0));

  const giftRecord = {
    id: 'gift-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
    title: finalTitle,
    pattern: finalPattern,
    nftLink: cleanLink,
    value: finalValue,
    icon: icon || '🎁',
    img: img || '/items/case_winter.png',
    transferredToAdmin: true,
    createdAt: Date.now()
  };

  user.gifts.unshift(giftRecord);
  if (user.gifts.length > 60) user.gifts.length = 60;

  db.giftTransfers.unshift({
    id: giftRecord.id,
    userId: String(user.id),
    username: user.username || '',
    first_name: user.first_name || 'Игрок',
    title: finalTitle,
    pattern: finalPattern,
    nftLink: cleanLink,
    value: finalValue,
    createdAt: Date.now()
  });
  if (db.giftTransfers.length > 100) db.giftTransfers.length = 100;

  saveDB();

  for (const adminId of ADMIN_IDS) {
    if (/^\d+$/.test(adminId)) {
      const profileUrl = user.username ? `https://t.me/${user.username}` : `tg://user?id=${user.id}`;
      await tgApi('sendMessage', {
        chat_id: adminId,
        text:
          `🎁 *Передача подарка в профиль*\n` +
          `✨ Подарок: *${finalTitle}* (${finalPattern})\n` +
          `${cleanLink ? `🔗 Ссылка: \`${cleanLink}\`\n` : ''}` +
          `👤 Игрок: *${user.first_name}* ${user.username ? `(@${user.username})` : ''}\n` +
          `🆔 ID: \`${user.id}\``,
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [[{ text: '👤 Аккаунт игрока', url: profileUrl }]]
        }
      });
    }
  }

  res.json({ ok: true, gift: giftRecord, gifts: user.gifts });
});

// Активация промокода игроком
app.post('/api/promo/redeem', (req, res) => {
  const { userId, code } = req.body;
  const result = redeemPromoCode(userId, code);
  res.json(result);
});

// Заявка на вывод от игрока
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

// Одноразовая проверка подписки на @tagenup и выдача подарка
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

// Автоопределение картинок предметов + кастомных upgrade.png / safe.png / mine.png
app.get('/api/assets', (req, res) => {
  const itemsRoot = path.join(__dirname, 'public', 'items');
  const folders = ['bear', 'cap', 'cigarette', 'heart', 'rose', 'skull'];
  const gallery = {};

  for (const folder of folders) {
    const dirPath = path.join(itemsRoot, folder);
    const files = [];
    if (fs.existsSync(dirPath)) {
      try {
        const list = fs.readdirSync(dirPath).filter(f => /\.(png|jpg|jpeg|webp|gif)$/i.test(f));
        list.sort();
        for (const f of list) files.push(`/items/${folder}/${f}`);
      } catch (e) {}
    }
    if (!files.length) files.push(`/items/${folder}/1.png`);
    gallery[folder] = files;
  }

  const pickCustom = (baseName, fallback) => {
    for (const ext of ['.png', '.jpg', '.jpeg', '.webp']) {
      if (fs.existsSync(path.join(itemsRoot, baseName + ext))) {
        return `/items/${baseName}${ext}`;
      }
    }
    return fallback;
  };

  const gamePics = {
    upgrade: pickCustom('upgrade', gallery.cap[0] || '/items/cap/1.png'),
    safe: pickCustom('safe', gallery.heart[0] || '/items/heart/1.png'),
    mine: pickCustom('mine', gallery.skull[0] || '/items/skull/1.png')
  };

  res.json({ ok: true, gallery, gamePics, news: db.news });
});

// Авторизация + рефералка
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
    news: db.news,
    gamePlayers: computeRealGamePlayers(),
    refBonusApplied,
    referralLink: `https://t.me/${botUser}?start=ref_${user.id}`,
    isAdmin: isAdminUser(user.id)
  });
});

// Реальная ставка / игра / кейс + статистика игрока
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

// Лента ставок + новости + реальные счётчики по играм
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

// Ежедневный бонус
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

// АДМИН-ПАНЕЛЬ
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

// Оплата Telegram Stars (XTR)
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

// Webhook от Telegram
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
        await tgApi('sendMessage', {
          chat_id: msg.chat.id,
          text: '⛔ У вас нет прав администратора.'
        });
        return res.sendStatus(200);
      }

      const parts = rawText.split(/\s+/);
      const code = parts[1] || '';
      const sum = Number(parts[2] || 0);
      const limit = parts[3] ? Number(parts[3]) : 50;

      const created = createOrUpdatePromo(code, sum, limit);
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
            `🎟 *Промокод сохранён*\n` +
            `Код: \`${created.promo.code}\`\n` +
            `Награда: *${created.promo.amount} ₽*\n` +
            `Лимит: *${created.promo.maxUses}* активаций`,
          parse_mode: 'Markdown'
        });
      }
      return res.sendStatus(200);
    }

    if (rawText.startsWith('/news')) {
      if (!isAdminUser(uid)) {
        await tgApi('sendMessage', {
          chat_id: msg.chat.id,
          text: '⛔ У вас нет прав администратора для публикации новостей.'
        });
        return res.sendStatus(200);
      }

      const newsText = rawText.replace(/^\/news\s*/i, '').trim();
      let photoUrl = '';

      if (Array.isArray(msg.photo) && msg.photo.length > 0) {
        const largest = msg.photo[msg.photo.length - 1];
        photoUrl = await getTelegramFileUrl(largest.file_id);
      }

      if (!newsText && !photoUrl) {
        await tgApi('sendMessage', {
          chat_id: msg.chat.id,
          text: '✍️ Отправьте `/news Текст новости` или прикрепите картинку с подписью `/news Текст новости`.',
          parse_mode: 'Markdown'
        });
        return res.sendStatus(200);
      }

      const item = addNewsItem({ text: newsText || 'Новая публикация TagUP', photo: photoUrl });

      if (photoUrl) {
        await tgApi('sendPhoto', {
          chat_id: msg.chat.id,
          photo: photoUrl,
          caption: `📰 *Новость опубликована в игре и в боте:*\n\n${item.text}`,
          parse_mode: 'Markdown'
        });
      } else {
        await tgApi('sendMessage', {
          chat_id: msg.chat.id,
          text: `📰 *Новость опубликована в игре и в боте:*\n\n${item.text}`,
          parse_mode: 'Markdown'
        });
      }

      return res.sendStatus(200);
    }

    if (rawText.startsWith('/start')) {
      const parts = rawText.split(/\s+/);
      const startParam = parts[1] || '';

      const user = ensureUser(uid, {
        first_name: tgFrom.first_name || 'Игрок',
        username: tgFrom.username || ''
      });

      let refText = '';
      if (startParam.startsWith('ref_')) {
        const inviterId = startParam.replace('ref_', '');
        const refRes = applyReferral(inviterId, uid);
        if (refRes.applied) {
          refText = '\n🎁 Реферальный бонус засчитан!';
          if (/^\d+$/.test(inviterId)) {
            await tgApi('sendMessage', {
              chat_id: inviterId,
              text: `👥 По вашей реферальной ссылке перешёл друг (${user.first_name})! Вам начислено +30 ₽.`
            });
          }
        }
      }

      saveDB();
      const botUser = await getBotUsername();
      const refLink = `https://t.me/${botUser}?start=ref_${uid}`;
      const webAppUrl = `https://${req.headers.host}`;
      const latestNews = db.news[0];
      const newsBlock = latestNews
        ? `\n\n📰 *Свежие новости:*\n${latestNews.text}`
        : '';
      const adminHint = isAdminUser(uid)
        ? '\n\n🛡 *Админ-команды:*\n`/news текст` (можно с фото)\n`/promo КОД СУММА ЛИМИТ`'
        : '';

      await tgApi('sendMessage', {
        chat_id: msg.chat.id,
        text:
          `❄️ *Статистика TagUP*\n` +
          `👤 Игрок: *${user.first_name}*\n` +
          `💰 Баланс: *${Math.floor(user.balance)} ₽*\n` +
          `🎮 Сыграно игр: *${user.gamesPlayed || 0}*\n` +
          `🎁 Подарков в профиле: *${(user.gifts || []).length}*\n` +
          `👥 Приглашено друзей: *${(user.referrals || []).length}* (+30 ₽ за каждого)\n\n` +
          `🔗 Ваша реферальная ссылка:\n\`${refLink}\`${refText}${newsBlock}${adminHint}`,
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
    const r = await tgApi('setWebhook', { url: hookUrl });
    console.log('Webhook status:', r);
  }
});
