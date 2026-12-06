const { Driver, getSACredentialsFromJson, TypedValues, Types } = require('ydb-sdk');
const fs = require('fs');
const path = require('path');

let driver = null;
let saveTimer = null;
let isSaving = false;
let pendingSave = false;

const TABLE_NAME = 'tagup_state';

function parseEndpointAndDb(rawUrl) {
  const url = new URL(rawUrl);
  const endpoint = `${url.protocol}//${url.host}`;
  const database = url.searchParams.get('database') || url.pathname;
  return { endpoint, database };
}

async function initYdb() {
  const rawEndpoint = process.env.YDB_ENDPOINT;
  const rawKeyJson = process.env.YDB_SA_KEY_JSON;

  if (!rawEndpoint || !rawKeyJson) {
    console.log('[YDB] Переменные YDB_ENDPOINT или YDB_SA_KEY_JSON не заданы. Работаем с локальным db.json.');
    return false;
  }

  const keyFile = path.join('/tmp', 'ydb-sa-key.json');
  fs.writeFileSync(keyFile, rawKeyJson, 'utf8');

  const { endpoint, database } = parseEndpointAndDb(rawEndpoint);
  const parsedKey = JSON.parse(rawKeyJson);
  const rawAuth = getSACredentialsFromJson(keyFile);
  const resolvedAuth = rawAuth && typeof rawAuth.then === 'function' ? await rawAuth : rawAuth;

  let authService = resolvedAuth;
  if (!authService || typeof authService.getAuthMetadata !== 'function') {
    const { IamAuthService } = require('ydb-sdk');
    const keyId = parsedKey.id || parsedKey.key_id;
    const serviceAccountId = parsedKey.service_account_id;
    const privateKey = parsedKey.private_key;
    if (typeof IamAuthService === 'function' && keyId && serviceAccountId && privateKey) {
      authService = new IamAuthService({
        keyId,
        serviceAccountId,
        privateKey,
        iamEndpoint: 'iam.api.cloud.yandex.net:443'
      });
    }
  }

  if (!authService || typeof authService.getAuthMetadata !== 'function') {
    throw new Error('Не удалось инициализировать authService для Yandex YDB');
  }

  driver = new Driver({ endpoint, database, authService });
  const ready = await driver.ready(15000);
  if (!ready) {
    throw new Error('Не удалось подключиться к Yandex YDB за 15 секунд');
  }

  await driver.tableClient.withSession(async (session) => {
    await session.executeSchemeQuery(`
      CREATE TABLE IF NOT EXISTS \`${TABLE_NAME}\` (
        id Utf8,
        payload JsonDocument,
        updated_at Uint64,
        PRIMARY KEY (id)
      );
    `);
  });

  console.log('[YDB] Подключение к Yandex YDB успешно установлено.');
  return true;
}

async function loadStateFromYdb() {
  if (!driver) return null;
  let loaded = null;

  await driver.tableClient.withSession(async (session) => {
    const query = `
      DECLARE $id AS Utf8;
      SELECT payload FROM \`${TABLE_NAME}\` WHERE id = $id;
    `;
    const { resultSets } = await session.executeQuery(query, {
      $id: TypedValues.utf8('main')
    });
    const rows = resultSets[0]?.rows || [];
    if (rows.length > 0 && rows[0].items?.[0]?.textValue) {
      loaded = JSON.parse(rows[0].items[0].textValue);
    }
  });

  return loaded;
}

async function writeStateNow(payloadObj) {
  if (!driver) return;
  if (isSaving) {
    pendingSave = true;
    return;
  }
  isSaving = true;
  try {
    const jsonStr = JSON.stringify(payloadObj);
    await driver.tableClient.withSession(async (session) => {
      const query = `
        DECLARE $id AS Utf8;
        DECLARE $payload AS JsonDocument;
        DECLARE $updated_at AS Uint64;
        UPSERT INTO \`${TABLE_NAME}\` (id, payload, updated_at)
        VALUES ($id, $payload, $updated_at);
      `;
      await session.executeQuery(query, {
        $id: TypedValues.utf8('main'),
        $payload: TypedValues.fromNative(Types.JSON_DOCUMENT, jsonStr),
        $updated_at: TypedValues.uint64(Date.now())
      });
    });
  } catch (err) {
    console.error('[YDB] Ошибка сохранения состояния:', err.message);
  } finally {
    isSaving = false;
    if (pendingSave) {
      pendingSave = false;
      writeStateNow(payloadObj);
    }
  }
}

function scheduleSaveToYdb(getPayloadFn) {
  if (!driver) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    writeStateNow(getPayloadFn());
  }, 400);
}

module.exports = {
  initYdb,
  loadStateFromYdb,
  scheduleSaveToYdb
};
