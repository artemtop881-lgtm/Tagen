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

// Начальная база данных
let db = {
  users: {},
  liveFeed: [
    { id: 1, user: 'Alisha', game: 'Ракетка', bet: 1000, mult: 1.90, win: 0, status: 'loss', time: Date.now() - 15000 },
    { id: 2, user: 'гнида', game: 'Шторм', bet: 721, mult: 10.0, win: 7219, status: 'win', time: Date.now() - 12000 },
    { id: 3, user: 'Фліп', game: 'Мины', bet: 200, mult: 1.45, win: 0, status: 'loss', time: Date.now() - 9000 },
    { id: 4, user: 'TouchME', game: 'Апгрейд', bet: 500, mult: 2.0, win: 1000, status: 'win', time: Date.now() - 6000 },
    { id: 5, user: 'все', game: 'Кейсы', bet: 1500, mult: 2.85, win: 4277, status: 'win', time: Date.now() - 3000 }
  ]
};

if (fs.existsSync(DB_FILE)) {
  try {
    const loaded = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    if (loaded.users) db.users = loaded.users;
    if (loaded.liveFeed) db.liveFeed = loaded.liveFeed;
  } catch (e) {
    console.error('Ошибка чтения db.json:', e);
  }
}

function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) {
    console.error('Ошибка записи db.json:', e);
  }
}

// Вспомогательная функция для Telegram Bot API
async function tgApi(method, body) {
  if (!BOT_TOKEN) return { ok: false, description: 'BOT_TOKEN не задан в Render' };
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  return res.json();
}

// Авторегистрация и получение профиля
app.post('/api/auth', (req, res) => {
  const { id, username, first_name, photo_url } = req.body;
  const userId = String(id || 'guest_demo');

  if (!db.users[userId]) {
    db.users[userId] = {
      id: userId,
      username: username || '',
      first_name: first_name || 'Игрок',
      photo_url: photo_url || '',
      balance: userId === 'guest_demo' ? 1000 : 50, // Стартовый бонус
      inventory: [],
      lastDaily: 0,
      completedTasks: [],
      createdAt: Date.now()
    };
    saveDB();
  } else {
    if (first_name) db.users[userId].first_name = first_name;
    if (username) db.users[userId].username = username;
    if (photo_url) db.users[userId].photo_url = photo_url;
  }

  res.json({
    ok: true,
    user: db.users[userId],
    isAdmin: ADMIN_IDS.includes(userId)
  });
});

// Синхронизация баланса / инвентаря и добавление записи в LIVE-ленту
app.post('/api/bet', (req, res) => {
  const { userId, game, bet, win, mult, itemWon, newBalance, inventory } = req.body;
  const uid = String(userId || 'guest_demo');
  const user = db.users[uid];

  if (!user) return res.status(404).json({ ok: false, error: 'User not found' });

  if (typeof newBalance === 'number' && newBalance >= 0) {
    user.balance = Math.round(newBalance * 100) / 100;
  }
  if (Array.isArray(inventory)) {
    user.inventory = inventory;
  }

  if (game && bet > 0) {
    const isWin = win > 0;
    db.liveFeed.unshift({
      id: Date.now() + Math.random(),
      user: user.first_name || user.username || 'Игрок',
      avatar: user.photo_url || '',
      game,
      bet: Math.round(bet),
      mult: Number(mult || 0).toFixed(2),
      win: Math.round(win || 0),
      itemWon: itemWon || null,
      status: isWin ? 'win' : 'loss',
      time: Date.now()
    });
    if (db.liveFeed.length > 30) db.liveFeed.length = 30;
  }

  saveDB();
  res.json({ ok: true, balance: user.balance, liveFeed: db.liveFeed });
});

// Получение LIVE-ленты
app.get('/api/live', (req, res) => {
  res.json({
    ok: true,
    online: 1120 + Math.floor(Math.random() * 240),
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

  const reward = 100;
  user.balance += reward;
  user.lastDaily = now;
  saveDB();
  res.json({ ok: true, reward, balance: user.balance });
});

// Создание ссылки на оплату Telegram Stars (XTR)
app.post('/api/create-invoice', async (req, res) => {
  const { userId, stars } = req.body;
  const amount = Math.max(1, Math.min(50000, parseInt(stars, 10) || 50));

  // Бонус за пополнение как на скрине
  let bonus = 0;
  if (amount >= 1000) bonus = Math.round(amount * 0.05);
  else if (amount >= 500) bonus = 20;
  else if (amount >= 100) bonus = 5;

  const totalCredit = amount + bonus;

  const result = await tgApi('createInvoiceLink', {
    title: 'Пополнение баланса TagUP',
    description: `Зачисление ${totalCredit} ₽ на игровой баланс TagUP`,
    payload: JSON.stringify({ userId: String(userId), credit: totalCredit, stars: amount }),
    provider_token: '', // Для Telegram Stars оставляется пустым
    currency: 'XTR',
    prices: [{ label: `${amount} Stars`, amount: amount }]
  });

  if (result.ok) {
    res.json({ ok: true, invoiceUrl: result.result, credit: totalCredit });
  } else {
    res.json({ ok: false, error: result.description || 'Не удалось создать счет Stars' });
  }
});

// Webhook от Telegram для автоматического зачисления после оплаты Stars
app.post('/telegram-webhook', async (req, res) => {
  const update = req.body;

  // 1. Обязательное подтверждение pre_checkout_query (иначе оплата Stars не пройдет)
  if (update.pre_checkout_query) {
    await tgApi('answerPreCheckoutQuery', {
      pre_checkout_query_id: update.pre_checkout_query.id,
      ok: true
    });
  }

  // 2. Успешная оплата — мгновенно начисляем баланс
  if (update.message && update.message.successful_payment) {
    try {
      const payload = JSON.parse(update.message.successful_payment.invoice_payload);
      const uid = String(payload.userId);
      const credit = Number(payload.credit) || 0;

      if (!db.users[uid]) {
        db.users[uid] = {
          id: uid,
          first_name: update.message.from?.first_name || 'Игрок',
          username: update.message.from?.username || '',
          balance: 0,
          inventory: []
        };
      }
      db.users[uid].balance += credit;
      saveDB();

      await tgApi('sendMessage', {
        chat_id: update.message.chat.id,
        text: `✅ Оплата прошла успешно! На ваш баланс TagUP зачислено +${credit} ₽.`
      });
    } catch (e) {
      console.error('Ошибка обработки successful_payment:', e);
    }
  }

  // 3. Команда /start в боте
  if (update.message && update.message.text === '/start') {
    const webAppUrl = `https://${req.headers.host}`;
    await tgApi('sendMessage', {
      chat_id: update.message.chat.id,
      text: '🔥 Добро пожаловать в TagUP!\nНажми кнопку ниже, чтобы открыть приложение и начать играть:',
      reply_markup: {
        inline_keyboard: [[{ text: '🚀 Играть в TagUP', web_app: { url: webAppUrl } }]]
      }
    });
  }

  res.sendStatus(200);
});

// Имитация живой ленты других игроков (чтобы лента жила в реальном времени)
const BOT_NAMES = ['Alisha', 'Фліп', 'TouchME', 'гнида', 'все', 'Kizaru', 'Mell', 'Danya777', 'Sanya_PRO', 'Vika_Stars', 'Artemka', 'Tagen'];
const BOT_GAMES = ['Ракетка', 'Мины', 'Апгрейд', 'Шторм', 'Кейсы', 'Особняк', 'Plinko', 'Коровка', 'Рейс'];

setInterval(() => {
  const name = BOT_NAMES[Math.floor(Math.random() * BOT_NAMES.length)];
  const game = BOT_GAMES[Math.floor(Math.random() * BOT_GAMES.length)];
  const bet = [10, 25, 50, 100, 150, 300, 500, 1000][Math.floor(Math.random() * 8)];
  // ~35% побед, ~65% проигрышей как просил пользователь
  const isWin = Math.random() < 0.35;
  const mult = isWin ? Number((1.2 + Math.random() * 8.8).toFixed(2)) : Number((1.0 + Math.random() * 1.9).toFixed(2));
  const win = isWin ? Math.round(bet * mult) : 0;

  db.liveFeed.unshift({
    id: Date.now() + Math.random(),
    user: name,
    game,
    bet,
    mult: mult.toFixed(2),
    win,
    status: isWin ? 'win' : 'loss',
    time: Date.now()
  });
  if (db.liveFeed.length > 30) db.liveFeed.length = 30;
}, 4500);

app.listen(PORT, async () => {
  console.log(`TagUP Server running on port ${PORT}`);
  // Автоматическая установка Webhook при запуске на Render
  if (BOT_TOKEN && process.env.RENDER_EXTERNAL_URL) {
    const hookUrl = `${process.env.RENDER_EXTERNAL_URL}/telegram-webhook`;
    const r = await tgApi('setWebhook', { url: hookUrl });
    console.log('Webhook status:', r);
  }
});
