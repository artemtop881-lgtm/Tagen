const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

let pool = null;
let dbReady = false;
let saveTimer = null;
let isSaving = false;
let pendingPayload = null;

const TABLE_NAME = 'tagup_state';
const LOCAL_BACKUP_FILE = path.join('/tmp', 'tagup_pg_state.json');

async function initYdb() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.log('[DB] Нет DATABASE_URL. Работает локальный буфер.');
    dbReady = false;
    return false;
  }

  try {
    pool = new Pool({
      connectionString,
      ssl: { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000
    });

    await pool.query(`
      CREATE TABLE IF NOT EXISTS ${TABLE_NAME} (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL,
        updated_at BIGINT NOT NULL
      );
    `);

    dbReady = true;
    console.log('[DB] Подключено к Supabase.');
    return true;
  } catch (err) {
    console.error('[DB] Ошибка подключения:', err.message);
    dbReady = false;
    return false;
  }
}

async function loadStateFromYdb() {
  if (dbReady && pool) {
    try {
      const res = await pool.query(`SELECT payload FROM ${TABLE_NAME} WHERE id = 'main' LIMIT 1;`);
      if (res.rows.length > 0 && res.rows[0].payload) {
        const parsed = typeof res.rows[0].payload === 'string'
          ? JSON.parse(res.rows[0].payload)
          : res.rows[0].payload;
        fs.writeFileSync(LOCAL_BACKUP_FILE, JSON.stringify(parsed), 'utf8');
        console.log('[DB] Данные загружены из Supabase.');
        return parsed;
      }
    } catch (err) {
      console.warn('[DB] Чтение из базы не удалось, берём локальный буфер:', err.message);
    }
  }

  try {
    if (fs.existsSync(LOCAL_BACKUP_FILE)) {
      const raw = fs.readFileSync(LOCAL_BACKUP_FILE, 'utf8');
      if (raw) return JSON.parse(raw);
    }
  } catch (err) {
    console.error('[DB] Ошибка локального буфера:', err.message);
  }
  return null;
}

async function writeStateNow(payloadObj) {
  if (!payloadObj) return;
  if (isSaving) {
    pendingPayload = payloadObj;
    return;
  }
  isSaving = true;
  try {
    const jsonStr = JSON.stringify(payloadObj);
    fs.writeFileSync(LOCAL_BACKUP_FILE, jsonStr, 'utf8');

    if (dbReady && pool) {
      try {
        await pool.query(
          `INSERT INTO ${TABLE_NAME} (id, payload, updated_at)
           VALUES ('main', $1::jsonb, $2)
           ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload, updated_at = EXCLUDED.updated_at;`,
          [jsonStr, Date.now()]
        );
      } catch (dbErr) {
        console.warn('[DB] Запись в базу не прошла, сохранено локально:', dbErr.message);
      }
    }
  } catch (err) {
    console.error('[DB] Ошибка сохранения:', err.message);
  } finally {
    isSaving = false;
    if (pendingPayload) {
      const nextPayload = pendingPayload;
      pendingPayload = null;
      writeStateNow(nextPayload);
    }
  }
}

function scheduleSaveToYdb(getPayloadFn) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      writeStateNow(getPayloadFn());
    } catch (err) {
      console.error('[DB] Ошибка таймера сохранения:', err.message);
    }
  }, 1500);
}

module.exports = {
  initYdb,
  loadStateFromYdb,
  scheduleSaveToYdb,
  TABLE_NAME
};
