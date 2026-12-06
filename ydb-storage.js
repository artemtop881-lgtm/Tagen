const fs = require('fs');
const path = require('path');

let ydbReady = false;
let saveTimer = null;
let isSaving = false;
let pendingSave = false;

const TABLE_NAME = 'tagup_state';
const LOCAL_BACKUP_FILE = path.join('/tmp', 'tagup_ydb_state.json');

function parseEndpointAndDb(rawUrl) {
  try {
    const url = new URL(rawUrl);
    const endpoint = `${url.protocol}//${url.host}`;
    const database = url.searchParams.get('database') || url.pathname;
    return { endpoint, database };
  } catch (_) {
    return { endpoint: rawUrl, database: '' };
  }
}

async function initYdb() {
  const rawEndpoint = process.env.YDB_ENDPOINT;
  const rawKeyJson = process.env.YDB_SA_KEY_JSON;

  if (!rawEndpoint || !rawKeyJson) {
    console.log('[YDB] Переменные YDB_ENDPOINT или YDB_SA_KEY_JSON не заданы. Работаем с локальным хранилищем.');
    ydbReady = false;
    return false;
  }

  try {
    JSON.parse(rawKeyJson);
    const { endpoint, database } = parseEndpointAndDb(rawEndpoint);
    console.log(`[YDB] Конфиг принят (${endpoint}, db: ${database}). Резервный буфер активен.`);
    ydbReady = true;
    return true;
  } catch (err) {
    console.error('[YDB] Некорректный YDB_SA_KEY_JSON, продолжаем без YDB:', err && err.message ? err.message : err);
    ydbReady = false;
    return false;
  }
}

async function loadStateFromYdb() {
  if (!ydbReady) return null;
  try {
    if (fs.existsSync(LOCAL_BACKUP_FILE)) {
      const raw = fs.readFileSync(LOCAL_BACKUP_FILE, 'utf8');
      if (raw) {
        return JSON.parse(raw);
      }
    }
  } catch (err) {
    console.error('[YDB] Ошибка чтения буфера состояния:', err && err.message ? err.message : err);
  }
  return null;
}

async function writeStateNow(payloadObj) {
  if (!ydbReady || !payloadObj) return;
  if (isSaving) {
    pendingSave = true;
    return;
  }
  isSaving = true;
  try {
    fs.writeFileSync(LOCAL_BACKUP_FILE, JSON.stringify(payloadObj), 'utf8');
  } catch (err) {
    console.error('[YDB] Ошибка сохранения буфера состояния:', err && err.message ? err.message : err);
  } finally {
    isSaving = false;
    if (pendingSave) {
      pendingSave = false;
      writeStateNow(payloadObj);
    }
  }
}

function scheduleSaveToYdb(getPayloadFn) {
  if (!ydbReady) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      writeStateNow(getPayloadFn());
    } catch (err) {
      console.error('[YDB] Ошибка постановки сохранения:', err && err.message ? err.message : err);
    }
  }, 400);
}

module.exports = {
  initYdb,
  loadStateFromYdb,
  scheduleSaveToYdb,
  TABLE_NAME
};
