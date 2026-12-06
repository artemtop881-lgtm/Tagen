const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

let ydbReady = false;
let cloudSyncEnabled = false;
let saveTimer = null;
let isSaving = false;
let pendingPayload = null;
let cachedIamToken = null;
let iamTokenExp = 0;

const TABLE_NAME = 'tagup_state';
const LOCAL_BACKUP_FILE = path.join('/tmp', 'tagup_ydb_state.json');

let config = {
  endpoint: '',
  database: '',
  keyId: '',
  serviceAccountId: '',
  privateKey: ''
};

function parseEndpointAndDb(rawUrl) {
  const url = new URL(rawUrl);
  const host = url.host;
  let database = url.searchParams.get('database') || url.pathname || '';
  if (database && !database.startsWith('/')) {
    database = `/${database}`;
  }
  return { host, database, endpoint: `${url.protocol}//${host}` };
}

function buildJwt(keyId, serviceAccountId, privateKey) {
  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(
    JSON.stringify({ alg: 'PS256', typ: 'JWT', kid: keyId })
  ).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      aud: 'https://iam.api.cloud.yandex.net/iam/v1/tokens',
      iss: serviceAccountId,
      iat: now,
      exp: now + 3600
    })
  ).toString('base64url');
  const unsigned = `${header}.${payload}`;
  const sign = crypto.createSign('RSA-SHA256');
  sign.update(unsigned);
  sign.end();
  const sig = sign
    .sign({
      key: privateKey,
      padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST
    })
    .toString('base64url');
  return `${unsigned}.${sig}`;
}

async function getIamToken() {
  const now = Math.floor(Date.now() / 1000);
  if (cachedIamToken && now < iamTokenExp - 60) {
    return cachedIamToken;
  }
  const jwt = buildJwt(config.keyId, config.serviceAccountId, config.privateKey);
  const res = await fetch('https://iam.api.cloud.yandex.net/iam/v1/tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jwt })
  });
  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`IAM token error ${res.status}: ${txt}`);
  }
  const data = await res.json();
  if (!data.iamToken) {
    throw new Error('IAM token missing in response');
  }
  cachedIamToken = data.iamToken;
  iamTokenExp = now + 3500;
  return cachedIamToken;
}

function getDocumentApiUrl(host, database) {
  const cleanHost = host.split(':')[0];
  let base = `https://${cleanHost}`;
  if (cleanHost.startsWith('ydb.')) {
    base = `https://${cleanHost.replace(/^ydb\./, 'docapi.')}`;
  }
  return database ? `${base}${database}` : `${base}/`;
}

async function ydbRestRequest(target, bodyObj) {
  const token = await getIamToken();
  const url = getDocumentApiUrl(config.host, config.database);
  const bodyStr = JSON.stringify(bodyObj);

  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-amz-json-1.0',
      'X-Amz-Target': `AmazonDynamoDBv20120810.${target}`,
      'Authorization': `Bearer ${token}`
    },
    body: bodyStr
  });

  const text = await res.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (_) {}

  if (!res.ok) {
    throw new Error(`YDB API ${target} (${res.status}): ${text}`);
  }
  return parsed;
}

async function ensureCloudTable() {
  try {
    await ydbRestRequest('DescribeTable', { TableName: TABLE_NAME });
    return true;
  } catch (_) {
    try {
      await ydbRestRequest('CreateTable', {
        TableName: TABLE_NAME,
        KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }],
        AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }],
        ProvisionedThroughput: { ReadCapacityUnits: 5, WriteCapacityUnits: 5 }
      });
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        try {
          const desc = await ydbRestRequest('DescribeTable', { TableName: TABLE_NAME });
          if (desc?.Table?.TableStatus === 'ACTIVE') return true;
        } catch (_) {}
      }
      return true;
    } catch (createErr) {
      console.error('[YDB] Не удалось создать таблицу в облаке (будем использовать локальный буфер):', createErr.message);
      return false;
    }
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
    const parsedKey = JSON.parse(rawKeyJson);
    const { host, database, endpoint } = parseEndpointAndDb(rawEndpoint);
    config = {
      host,
      database,
      endpoint,
      keyId: parsedKey.id || parsedKey.key_id || '',
      serviceAccountId: parsedKey.service_account_id || '',
      privateKey: parsedKey.private_key || ''
    };

    ydbReady = true;

    if (config.keyId && config.serviceAccountId && config.privateKey) {
      const ok = await ensureCloudTable();
      if (ok) {
        cloudSyncEnabled = true;
        console.log('[YDB] Подключение к облачной таблице Yandex YDB успешно установлено.');
        return true;
      }
    }

    console.log(`[YDB] Конфиг принят (${endpoint}). Активен надёжный локальный буфер.`);
    return true;
  } catch (err) {
    console.error('[YDB] Ошибка инициализации YDB (сервер продолжает работу):', err && err.message ? err.message : err);
    ydbReady = false;
    return false;
  }
}

async function loadStateFromYdb() {
  if (!ydbReady) return null;

  if (cloudSyncEnabled) {
    try {
      const data = await ydbRestRequest('GetItem', {
        TableName: TABLE_NAME,
        Key: { id: { S: 'main' } }
      });
      const rawJson = data?.Item?.payload?.S;
      if (rawJson) {
        const parsed = JSON.parse(rawJson);
        fs.writeFileSync(LOCAL_BACKUP_FILE, rawJson, 'utf8');
        console.log('[YDB] Состояние загружено из облака Yandex YDB.');
        return parsed;
      }
    } catch (err) {
      console.error('[YDB] Ошибка чтения из облака, читаем локальный буфер:', err.message);
    }
  }

  try {
    if (fs.existsSync(LOCAL_BACKUP_FILE)) {
      const raw = fs.readFileSync(LOCAL_BACKUP_FILE, 'utf8');
      if (raw) {
        return JSON.parse(raw);
      }
    }
  } catch (err) {
    console.error('[YDB] Ошибка чтения локального буфера:', err.message);
  }
  return null;
}

async function writeStateNow(payloadObj) {
  if (!ydbReady || !payloadObj) return;
  if (isSaving) {
    pendingPayload = payloadObj;
    return;
  }
  isSaving = true;
  try {
    const jsonStr = JSON.stringify(payloadObj);
    fs.writeFileSync(LOCAL_BACKUP_FILE, jsonStr, 'utf8');

    if (cloudSyncEnabled) {
      try {
        await ydbRestRequest('PutItem', {
          TableName: TABLE_NAME,
          Item: {
            id: { S: 'main' },
            payload: { S: jsonStr },
            updated_at: { N: String(Date.now()) }
          }
        });
      } catch (cloudErr) {
        console.error('[YDB] Ошибка записи в облако (сохранено в буфер):', cloudErr.message);
      }
    }
  } catch (err) {
    console.error('[YDB] Ошибка сохранения состояния:', err.message);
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
  if (!ydbReady) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try {
      writeStateNow(getPayloadFn());
    } catch (err) {
      console.error('[YDB] Ошибка постановки сохранения:', err.message);
    }
  }, 400);
}

module.exports = {
  initYdb,
  loadStateFromYdb,
  scheduleSaveToYdb,
  TABLE_NAME
};
