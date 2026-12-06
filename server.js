process.on('unhandledRejection', (err) => {
  console.error('[UNHANDLED REJECTION]', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('[UNCAUGHT EXCEPTION]', err && err.message ? err.message : err);
});

const express = require('express');
const path = require('path');
const fs = require('fs');
const { initYdb, loadStateFromYdb, scheduleSaveToYdb } = require('./ydb-storage');

const app = express();
const PORT = process.env.PORT || 10000;
const LOCAL_DB_FILE = path.join(__dirname, 'db.json');

app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(express.static(__dirname));

let state = {
  users: {},
  games: {}
};

function loadLocalFallback() {
  try {
    if (fs.existsSync(LOCAL_DB_FILE)) {
      const raw = fs.readFileSync(LOCAL_DB_FILE, 'utf8');
      if (raw) {
        return JSON.parse(raw);
      }
    }
  } catch (err) {
    console.error('[LOCAL DB] Ошибка чтения db.json:', err.message);
  }
  return null;
}

function saveState() {
  try {
    fs.writeFileSync(LOCAL_DB_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.error('[LOCAL DB] Ошибка записи db.json:', err.message);
  }
  scheduleSaveToYdb(() => state);
}

app.get('/api/health', (req, res) => {
  res.json({ ok: true, uptime: process.uptime() });
});

app.get('/api/state', (req, res) => {
  res.json({ ok: true, state });
});

app.post('/api/state', (req, res) => {
  if (req.body && typeof req.body === 'object') {
    state = { ...state, ...req.body };
    saveState();
  }
  res.json({ ok: true, state });
});

app.get('*', (req, res) => {
  const indexHtml = path.join(__dirname, 'index.html');
  if (fs.existsSync(indexHtml)) {
    return res.sendFile(indexHtml);
  }
  res.send('TagUP Server is running');
});

function startTelegramBot() {
  const token = process.env.BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.log('[BOT] BOT_TOKEN не задан, запуск бота пропущен.');
    return;
  }

  let offset = 0;
  let running = true;

  async function pollUpdates() {
    while (running) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 12000);

        const res = await fetch(
          `https://api.telegram.org/bot${token}/getUpdates?timeout=10&offset=${offset}`,
          { signal: controller.signal }
        );
        clearTimeout(timeout);

        if (!res.ok) {
          await new Promise((r) => setTimeout(r, 3000));
          continue;
        }

        const data = await res.json();
        if (data && data.ok && Array.isArray(data.result)) {
          for (const upd of data.result) {
            offset = upd.update_id + 1;
            const msg = upd.message || upd.callback_query?.message;
            const chatId = msg?.chat?.id;
            const text = upd.message?.text || '';

            if (chatId && text === '/start') {
              try {
                await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    chat_id: chatId,
                    text: 'TagUP запущен! Открывай мини-приложение.'
                  })
                });
              } catch (sendErr) {
                console.error('[BOT] Ошибка отправки ответа:', sendErr.message);
              }
            }
          }
        }
      } catch (err) {
        console.error('[BOT] Сетевой сбой опроса Telegram (не критично):', err && err.message ? err.message : err);
        await new Promise((r) => setTimeout(r, 4000));
      }
    }
  }

  pollUpdates();
  console.log('[BOT] Опрос Telegram запущен в безопасном режиме.');
}

async function startServer() {
  try {
    await initYdb();
    const cloudOrBufferState = await loadStateFromYdb();
    const localState = loadLocalFallback();

    if (cloudOrBufferState && typeof cloudOrBufferState === 'object') {
      state = { ...state, ...cloudOrBufferState };
    } else if (localState && typeof localState === 'object') {
      state = { ...state, ...localState };
      console.log('[YDB] База пуста, сохраняем начальное состояние.');
      saveState();
    } else {
      console.log('[YDB] База пуста, сохраняем начальное состояние.');
      saveState();
    }
  } catch (err) {
    console.error('[STARTUP] Ошибка при загрузке состояния:', err && err.message ? err.message : err);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`TagUP Server running on port ${PORT}`);
    startTelegramBot();
  });
}

startServer();
