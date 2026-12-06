'use strict';
/*
 * storage.js — хранилище TagUP, которое переживает деплой на Render.
 *
 * ПОЧЕМУ ДАННЫЕ ПРОПАДАЛИ: Render стирает файловую систему сервиса при каждом деплое
 * и перезапуске, а база лежала в db.json внутри папки приложения.
 *
 * ТРИ РЕЖИМА (выбираются автоматически по переменным окружения):
 *   1) DATABASE_URL задан      → Postgres (Neon / Supabase / Render Postgres). Рекомендуется.
 *   2) DATA_DIR задан          → файл db.json на постоянном диске Render (Disk). Диск платный.
 *   3) ничего не задано        → файл + автоматическая копия в Telegram
 *                                (закреплённый db.json в личном чате админа с ботом).
 *                                При старте после деплоя база восстанавливается из неё сама.
 *
 * Во всех режимах: запись пакетами (не на каждый клик), сохранение при остановке (SIGTERM),
 * база НЕ запускается «пустой», если хранилище недоступно — чтобы не затереть данные.
 */
const fs = require('fs');
const path = require('path');

module.exports = function createPersistence(opts) {
  const { getSnapshot, applyLoaded, tgApi, botToken = '', adminIds = [], log = console } = opts;
  const databaseUrl = opts.databaseUrl || '';
  const dataDir = opts.dataDir || '';
  const localDir = dataDir || opts.fallbackDir || __dirname;
  const dbFile = path.join(localDir, 'db.json');
  const backupChat = String(process.env.BACKUP_CHAT_ID || adminIds[0] || '');
  const mode = databaseUrl ? 'postgres' : dataDir ? 'file' : (botToken && backupChat ? 'telegram' : 'file');
  const FLUSH_MS = mode === 'telegram' ? 3000 : 700;
  const TG_EVERY_MS = Number(process.env.BACKUP_EVERY_MS) || 60000;
  const LOCK_KEY = 727001;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  // ───────────────────────── файловое хранилище ─────────────────────────
  const fileStore = {
    init() { fs.mkdirSync(localDir, { recursive: true }); },
    read() {
      for (const f of [dbFile, dbFile + '.bak']) {
        if (!fs.existsSync(f)) continue;
        try { const t = fs.readFileSync(f, 'utf8'); JSON.parse(t); return t; } catch (e) { log.error('[storage] файл повреждён:', f, e.message); }
      }
      return null;
    },
    write(str) {
      if (fs.existsSync(dbFile)) { try { fs.copyFileSync(dbFile, dbFile + '.bak'); } catch (e) { /* не критично */ } }
      const tmp = dbFile + '.tmp';
      fs.writeFileSync(tmp, str, 'utf8');
      fs.renameSync(tmp, dbFile);
    }
  };

  // ───────────────────────── Postgres ─────────────────────────
  const pgStore = {
    client: null, lost: false,
    async connect() {
      let Client;
      try { ({ Client } = require('pg')); } catch (e) { throw new Error('Не установлен пакет pg. Добавьте его: npm i pg'); }
      const ssl = process.env.DATABASE_SSL === 'false' ? false : { rejectUnauthorized: false };
      const c = new Client({ connectionString: databaseUrl, ssl, keepAlive: true, connectionTimeoutMillis: 15000 });
      c.on('error', (e) => { log.error('[storage] соединение с Postgres потеряно:', e.message); this.lost = true; });
      await c.connect();
      await c.query('CREATE TABLE IF NOT EXISTS tagup_state (id INT PRIMARY KEY, data JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now())');
      // Замок: пока работает предыдущая версия сервера (она сохраняет данные при остановке), новая ждёт.
      let waited = 0;
      for (;;) {
        const r = await c.query('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_KEY]);
        if (r.rows[0].ok) break;
        if (waited === 0) log.log('[storage] жду, пока предыдущая версия сервера завершит сохранение…');
        if ((waited += 1) > 150) throw new Error('Не удалось получить замок хранилища за 150 с');
        await sleep(1000);
      }
      this.client = c; this.lost = false;
    },
    async init() { await this.connect(); },
    async read() {
      const r = await this.client.query('SELECT data FROM tagup_state WHERE id = 1');
      return r.rows[0] ? JSON.stringify(r.rows[0].data) : null;
    },
    async write(str) {
      if (this.lost || !this.client) { try { await this.client.end(); } catch (e) { /* ок */ } await this.connect(); }
      await this.client.query(
        'INSERT INTO tagup_state (id, data, updated_at) VALUES (1, $1::jsonb, now()) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = now()',
        [str]
      );
    },
    async close() {
      try { await this.client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]); await this.client.end(); } catch (e) { /* ок */ }
    }
  };

  // ───────────────────────── копия в Telegram ─────────────────────────
  const tgStore = {
    msgId: 0, lastAt: 0,
    async form(method, form) {
      const res = await fetch(`https://api.telegram.org/bot${botToken}/${method}`, { method: 'POST', body: form });
      return res.json();
    },
    async restore() {
      const r = await tgApi('getChat', { chat_id: backupChat });
      if (!r.ok) {
        if (/chat not found|user not found|bot was blocked/i.test(r.description || '')) {
          log.error(`[storage] Telegram: чат ${backupChat} недоступен. Откройте бота и нажмите /start с аккаунта админа — иначе копии некуда сохраняться.`);
          return null;
        }
        throw new Error('getChat: ' + r.description);
      }
      const pm = r.result && r.result.pinned_message;
      if (!pm || !pm.document || pm.document.file_name !== 'db.json') return null;
      const f = await tgApi('getFile', { file_id: pm.document.file_id });
      if (!f.ok) throw new Error('getFile: ' + f.description);
      const res = await fetch(`https://api.telegram.org/file/bot${botToken}/${f.result.file_path}`);
      if (!res.ok) throw new Error('не удалось скачать копию: HTTP ' + res.status);
      this.msgId = pm.message_id;
      return res.text();
    },
    async backup(str, force) {
      if (!force && Date.now() - this.lastAt < TG_EVERY_MS) return;
      let users = 0; try { users = Object.keys(JSON.parse(str).users || {}).length; } catch (e) { /* ок */ }
      const caption = `💾 Копия базы TagUP\n${new Date().toISOString()}\nИгроков: ${users}`;
      if (this.msgId) {
        const form = new FormData();
        form.append('chat_id', backupChat);
        form.append('message_id', String(this.msgId));
        form.append('media', JSON.stringify({ type: 'document', media: 'attach://file', caption }));
        form.append('file', new Blob([str], { type: 'application/json' }), 'db.json');
        const r = await this.form('editMessageMedia', form);
        if (r.ok || /not modified/i.test(r.description || '')) { this.lastAt = Date.now(); return; }
        log.error('[storage] не удалось обновить копию, отправляю новую:', r.description);
        this.msgId = 0;
      }
      const form = new FormData();
      form.append('chat_id', backupChat);
      form.append('caption', caption);
      form.append('document', new Blob([str], { type: 'application/json' }), 'db.json');
      const r = await this.form('sendDocument', form);
      if (!r.ok) throw new Error('sendDocument: ' + r.description);
      this.msgId = r.result.message_id;
      const pin = await tgApi('pinChatMessage', { chat_id: backupChat, message_id: this.msgId, disable_notification: true });
      if (!pin.ok) log.error('[storage] ⚠️ копия отправлена, но НЕ закреплена — после деплоя её не найти:', pin.description);
      this.lastAt = Date.now();
    }
  };

  const store = {
    async init() { if (mode === 'postgres') await pgStore.init(); else fileStore.init(); },
    async load() {
      if (mode === 'postgres') {
        const raw = await pgStore.read();
        if (raw) return raw;
        const local = fileStore.read(); // разовый перенос старого db.json в Postgres
        if (local) log.log('[storage] переношу локальный db.json в Postgres');
        return local;
      }
      const local = fileStore.read();
      if (local) return local;
      if (mode === 'telegram') return tgStore.restore();
      return null;
    },
    async save(str, force) {
      if (mode === 'postgres') return pgStore.write(str);
      fileStore.write(str);
      if (mode === 'telegram') await tgStore.backup(str, force);
    },
    async close() { if (mode === 'postgres') await pgStore.close(); }
  };

  // ───────────────────────── движок сохранения ─────────────────────────
  let ready = false, dirty = false, flushing = false, timer = null, stopping = false;

  function schedule(ms) { if (!timer && !stopping) timer = setTimeout(() => { timer = null; flush().catch(() => {}); }, ms); }
  function saveDB() { dirty = true; if (ready && !flushing) schedule(FLUSH_MS); }

  async function flush(force = false) {
    if (!ready || flushing) return;
    if (!dirty && !force) return;
    flushing = true; dirty = false;
    try { await store.save(JSON.stringify(getSnapshot()), force); }
    catch (e) { dirty = true; log.error('[storage] сохранить не удалось:', e.message); }
    finally { flushing = false; if (dirty) schedule(FLUSH_MS * 3); }
  }

  async function bootstrap() {
    log.log(`[storage] режим: ${mode}` + (mode === 'file' && !dataDir ? ' (⚠️ без постоянного диска данные пропадут при деплое!)' : ''));
    let lastErr;
    for (let attempt = 1; attempt <= 6; attempt++) {
      try {
        await store.init();
        const raw = await store.load();
        if (raw) {
          const obj = JSON.parse(raw);
          applyLoaded(obj);
          log.log(`[storage] данные загружены. Игроков: ${Object.keys(obj.users || {}).length}`);
        } else {
          log.log('[storage] сохранённых данных нет — первый запуск.');
        }
        ready = true;
        if (dirty) saveDB();
        return true;
      } catch (e) {
        lastErr = e; log.error(`[storage] попытка ${attempt}/6 не удалась:`, e.message);
        if (mode === 'postgres') { try { await pgStore.close(); } catch (x) { /* ок */ } }
        await sleep(3000 * attempt);
      }
    }
    throw new Error('Хранилище недоступно: ' + (lastErr && lastErr.message));
  }

  async function shutdown() {
    stopping = true;
    if (timer) { clearTimeout(timer); timer = null; }
    while (flushing) await sleep(50);
    if (ready) { dirty = true; await flush(true); }
    await store.close();
  }

  // Принудительная копия по запросу админа (/backup)
  function snapshotString() { return JSON.stringify(getSnapshot(), null, 2); }

  return { saveDB, bootstrap, shutdown, flush, snapshotString, isReady: () => ready, mode };
};
