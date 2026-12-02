const express = require('express');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const ADMIN_IDS = (process.env.ADMIN_IDS || '').split(',').map(s => s.trim()).filter(Boolean);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const DB_FILE = path.join(__dirname, 'db.json');

let db = {
  users: {},
  liveFeed: []
};

if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (loaded.users) db.users = loaded.users;
  } catch (e) {
    console.error('Ошибка чтения db.json:', e);
  }
}

function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify({ users: db.users }, null, 2));
  } catch (e) {
    console.error('Ошибка записи db.json:', e);
  }
}

async function tgApi(method, body) {
  if (!BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN не задан в Render' };
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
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
      referrals: [],
      referredBy: null,
      inventory: [],
      lastDaily: 0,
      createdAt: Date.now()
    };
  } else {
    if (profile.first_name) db.users[uid].first_name = profile.first_name;
    if (profile.username) db.users[uid].username = profile.username;
    if (profile.photo_url) db.users[uid].photo_url = profile.photo_url;
    if (typeof db.users[uid].gamesPlayed !== 'number') db.users[uid].gamesPlayed = 0;
    if (!Array.isArray(db.users[uid].referrals)) db.users[uid].referrals = [];
  }
  return db.users[uid];
}

// Обработка одноразового реферального бонуса (+30 ₽ пригласившему)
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
  return botUsernameCache || 'TagUP_bot';
}

// Авторегистрация и получение профиля + реферальная ссылка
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
          text: `🎉 По вашей реферальной ссылке зарегистрировался новый игрок (${user.first_name})! Вам начислено +30 ₽.`
        });
      }
    }
  }

  saveDB();
  const botUser = await getBotUsername();

  res.json({
    ok: true,
    user,
    refBonusApplied,
    referralLink: `https://t.me/${botUser}?start=ref_${user.id}`,
    isAdmin: ADMIN_IDS.includes(user.id)
  });
});

// Реальная ставка / игра / кейс
app.post('/api/bet', (req, res) => {
  const { userId, game, bet, win, mult, itemWon, newBalance, inventory, countGame } = req.body;
  const uid = String(userId || 'guest_demo');
  const user = db.users[uid];

  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

  if (typeof newBalance === 'number' && newBalance >= 0) {
    user.balance = Math.round(newBalance * 100) / 100;
  }
  if (Array.isArray(inventory)) {
    user.inventory = inventory;
  }
  if (countGame) {
    user.gamesPlayed = (user.gamesPlayed || 0) + 1;
  }

  if (game && Number(bet) > 0) {
    const numWin = Number(win || 0);
    const isWin = numWin > 0;
    db.liveFeed.unshift({
      id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      user: user.first_name || user.username || 'Игрок',
      avatar: user.photo_url || '',
      game,
      bet: Math.round(Number(bet)),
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
    balance: user.balance,
    gamesPlayed: user.gamesPlayed,
    liveFeed: db.liveFeed
  });
});

// Только реальные игроки и реальная LIVE-лента
app.get('/api/live', (req, res) => {
  const realUsersCount = Object.keys(db.users).filter(k => k !== 'guest_demo').length;
  res.json({
    ok: true,
    online: Math.max(1, realUsersCount),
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

// Создание счета на оплату Telegram Stars (XTR)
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

// Webhook от Telegram: /start со статистикой и рефералкой + оплата Stars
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
        text: `✅ Оплата прошла успешно! На баланс TagUP зачислено +${credit} ₽.`
      });
    } catch (e) {
      console.error('Ошибка обработки successful_payment:', e);
    }
  }

  if (update.message && typeof update.message.text === 'string' && update.message.text.startsWith('/start')) {
    const parts = update.message.text.trim().split(/\s+/);
    const startParam = parts[1] || '';
    const tgFrom = update.message.from || {};
    const uid = String(tgFrom.id);

    const user = ensureUser(uid, {
      first_name: tgFrom.first_name || 'Игрок',
      username: tgFrom.username || ''
    });

    let refText = '';
    if (startParam.startsWith('ref_')) {
      const inviterId = startParam.replace('ref_', '');
      const refRes = applyReferral(inviterId, uid);
      if (refRes.applied) {
        refText = '\n🎁 Реферальный переход засчитан!';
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

    await tgApi('sendMessage', {
      chat_id: update.message.chat.id,
      text:
        `📊 *Статистика TagUP*\n` +
        `👤 Игрок: *${user.first_name}*\n` +
        `💰 Баланс: *${Math.floor(user.balance)} ₽*\n` +
        `🎮 Сыграно игр: *${user.gamesPlayed || 0}*\n` +
        `👥 Приглашено друзей: *${(user.referrals || []).length}* (+30 ₽ за каждого)\n\n` +
        `🔗 Ваша реферальная ссылка:\n\`${refLink}\`${refText}`,
      parse_mode: 'Markdown',
      reply_markup: {
        inline_keyboard: [[{ text: '🚀 Открыть TagUP', web_app: { url: webAppUrl } }]]
      }
    });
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
