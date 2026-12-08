'use strict';
/*
 * crypto.js — пополнение и вывод в TON / USDT (сеть TON) с курсом в реальном времени.
 *
 * ПОПОЛНЕНИЕ. Игрок выбирает сумму в ⭐ → сервер создаёт заказ на точную сумму в TON или USDT
 * (+ уникальный «хвост» суммы и комментарий tagup-xxxx) → игрок переводит на ваш кошелёк →
 * сервер каждые несколько секунд читает входящие переводы (TON Center) и сам зачисляет ⭐.
 * Зачисление возможно ТОЛЬКО по реальному входящему переводу: совпала сумма или комментарий,
 * перевод не старше заказа, хэш перевода ещё не использовался (двойное зачисление невозможно).
 *
 * ВЫВОД. Заявка создаётся, ⭐ списываются, админам приходит сообщение с адресом и суммой в крипте.
 * Выплату делает админ вручную: приватных ключей на сервере нет и быть не должно.
 *
 * Настройки (переменные окружения, все необязательные):
 *   TON_WALLET          — адрес приёма (по умолчанию ваш UQAx0T-…)
 *   STAR_USD_BUY        — сколько $ стоит 1 ⭐ при пополнении   (по умолчанию 0.015)
 *   STAR_USD_SELL       — сколько $ даём за 1 ⭐ при выводе       (по умолчанию 0.013)
 *   TONCENTER_API_KEY   — ключ toncenter.com (без ключа лимит 1 запрос/сек — для старта хватает)
 */
const crypto = require('crypto');

const WALLET = process.env.TON_WALLET || 'UQAx0T-_BVASaSO38D9p067eFHm4Qlo_Mg2d7s3eDdabVgPU';
const USDT_MASTER = 'EQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_sDs';       // USD₮ в сети TON
const USDT_MASTER_RAW = 'B113A994B5024A16719F69139328EB759596C38A25F59028B146FECDC3621DFE';
const STAR_BUY = Number(process.env.STAR_USD_BUY) || 0.015;
const STAR_SELL = Number(process.env.STAR_USD_SELL) || 0.013;
const API_KEY = process.env.TONCENTER_API_KEY || '';
const ORDER_TTL = 30 * 60e3;          // сколько показываем таймер оплаты
const MATCH_WINDOW = 2 * 3600e3;      // сколько ещё принимаем запоздавший перевод по заказу
const MIN_DEP = 50, MAX_DEP = 100000, MIN_WD = 200;
const TON_ADDR_RE = /^((EQ|UQ|kQ|0Q)[A-Za-z0-9_-]{46}|-?[01]:[0-9a-fA-F]{64})$/;

module.exports = function registerCrypto(app, ctx) {
  const { tgApi, ADMIN_IDS = [], rejectIfBanned, log = console } = ctx;
  const D = () => ctx.db;
  const ensure = () => {
    const d = D();
    d.cryptoOrders = d.cryptoOrders || {};
    d.cryptoTx = d.cryptoTx || {};
    d.cryptoUnmatched = d.cryptoUnmatched || [];
  };

  // ───────────── курс в реальном времени ─────────────
  let rates = { tonUsd: 0, ts: 0, src: '' };
  async function getJson(url, headers) {
    const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 8000);
    try { const r = await fetch(url, { headers, signal: ac.signal }); if (!r.ok) throw new Error('HTTP ' + r.status); return await r.json(); }
    finally { clearTimeout(t); }
  }
  async function refreshRates(force) {
    if (!force && Date.now() - rates.ts < 30000) return rates;
    const sources = [
      ['coingecko', async () => (await getJson('https://api.coingecko.com/api/v3/simple/price?ids=the-open-network&vs_currencies=usd'))['the-open-network'].usd],
      ['binance', async () => Number((await getJson('https://api.binance.com/api/v3/ticker/price?symbol=TONUSDT')).price)],
      ['bybit', async () => Number((await getJson('https://api.bybit.com/v5/market/tickers?category=spot&symbol=TONUSDT')).result.list[0].lastPrice)]
    ];
    for (const [name, fn] of sources) {
      try { const v = await fn(); if (v > 0.1 && v < 1000) { rates = { tonUsd: v, ts: Date.now(), src: name }; return rates; } }
      catch (e) { /* пробуем следующий источник */ }
    }
    return rates;
  }
  const ratesFresh = () => rates.tonUsd > 0 && Date.now() - rates.ts < 10 * 60e3; // старше 10 минут не доверяем

  const bonusFor = (n) => (n >= 1000 ? Math.round(n * 0.05) : n >= 500 ? 20 : n >= 100 ? 5 : 0); // как у Stars
  const fmt = (units, dec) => (units / 10 ** dec).toFixed(dec); // полная точность: «хвост» суммы нужен для опознания перевода
  const hdr = () => (API_KEY ? { 'X-API-Key': API_KEY } : {});

  app.get('/api/rates', async (req, res) => {
    await refreshRates();
    res.json({ ok: ratesFresh(), tonUsd: rates.tonUsd, usdtUsd: 1, starBuy: STAR_BUY, starSell: STAR_SELL, ts: rates.ts, min: { deposit: MIN_DEP, withdraw: MIN_WD } });
  });

  // ───────────── заказ на пополнение ─────────────
  function publicOrder(o) {
    const q = `amount=${o.units}&text=${encodeURIComponent(o.memo)}` + (o.currency === 'USDT' ? `&jetton=${USDT_MASTER}` : '');
    return {
      id: o.id, status: o.status, currency: o.currency, stars: o.stars, bonus: o.bonus,
      amount: fmt(o.units, o.decimals), address: WALLET, memo: o.memo, expiresAt: o.expiresAt,
      links: { tonkeeper: `https://app.tonkeeper.com/transfer/${WALLET}?${q}`, ton: `ton://transfer/${WALLET}?${q}` }
    };
  }

  app.post('/api/crypto/deposit', async (req, res) => {
    ensure();
    const user = D().users[String(req.body.userId || '')];
    if (!user) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
    if (rejectIfBanned && rejectIfBanned(user, res)) return;
    const currency = req.body.currency === 'USDT' ? 'USDT' : req.body.currency === 'TON' ? 'TON' : '';
    const stars = Math.floor(Number(req.body.stars));
    if (!currency) return res.json({ ok: false, error: 'Выберите валюту' });
    if (!(stars >= MIN_DEP && stars <= MAX_DEP)) return res.json({ ok: false, error: `Сумма пополнения: от ${MIN_DEP} до ${MAX_DEP} ⭐` });
    await refreshRates();
    if (!ratesFresh()) return res.json({ ok: false, error: 'Не удалось получить актуальный курс. Попробуйте через минуту.' });

    const now = Date.now(), d = D();
    const mine = Object.values(d.cryptoOrders).filter((o) => o.userId === String(user.id) && o.status === 'pending' && now < o.expiresAt);
    if (mine.length >= 5) return res.json({ ok: false, error: 'Слишком много неоплаченных заказов. Подождите или оплатите текущий.' });

    const usd = stars * STAR_BUY;
    const decimals = currency === 'USDT' ? 6 : 9;
    let units = currency === 'USDT' ? Math.round(usd * 1e6) : Math.round(usd / rates.tonUsd * 1e9);
    const step = currency === 'USDT' ? 1e3 : 1e5;                      // «хвост» суммы делает заказ уникальным
    const taken = new Set(Object.values(d.cryptoOrders).filter((o) => o.status === 'pending' && o.currency === currency).map((o) => o.units));
    let u = units, tries = 0;
    do { u = Math.floor(units / step) * step + 1 + Math.floor(Math.random() * (step - 1)); } while (taken.has(u) && ++tries < 50);
    units = u;

    const id = crypto.randomBytes(4).toString('hex');
    const order = { id, userId: String(user.id), currency, stars, bonus: bonusFor(stars), units, decimals,
      rate: currency === 'USDT' ? 1 : rates.tonUsd, memo: 'tagup-' + id, createdAt: now, expiresAt: now + ORDER_TTL, status: 'pending' };
    d.cryptoOrders[id] = order;
    ctx.saveDB();
    res.json({ ok: true, order: publicOrder(order) });
  });

  app.post('/api/crypto/order', async (req, res) => {
    ensure();
    const o = D().cryptoOrders[String(req.body.orderId || '')];
    if (!o || o.userId !== String(req.body.userId)) return res.status(404).json({ ok: false, error: 'Заказ не найден' });
    if (o.status === 'pending') await checkChain().catch(() => {});
    const u = D().users[o.userId];
    res.json({ ok: true, order: publicOrder(o), balance: u ? u.balance : 0 });
  });

  // ───────────── поиск перевода в блокчейне ─────────────
  function notifyAdmins(text) {
    for (const id of ADMIN_IDS) if (/^\d+$/.test(String(id))) tgApi('sendMessage', { chat_id: id, text, parse_mode: 'Markdown' }).catch(() => {});
  }
  function settle(o, tx) {
    const d = D(), user = d.users[o.userId];
    o.status = 'paid'; o.paidAt = Date.now(); o.tx = tx.key;
    if (!user) { log.error('[crypto] оплаченный заказ без игрока', o.id); return; }
    const credit = o.stars + o.bonus;
    user.balance = Math.round((user.balance + credit) * 100) / 100;
    ctx.saveDB();
    tgApi('sendMessage', { chat_id: user.id, text: `✅ Пополнение ${o.currency}: получено *${credit} ⭐* (${o.stars}${o.bonus ? ` + ${o.bonus} бонус` : ''}).`, parse_mode: 'Markdown' }).catch(() => {});
    notifyAdmins(`💰 *Крипто-пополнение*\nИгрок: ${user.first_name || ''} ${user.username ? '@' + user.username : ''} (ID ${user.id})\nСумма: *${fmt(tx.units, o.decimals)} ${o.currency}* → *${credit} ⭐*`);
  }
  function tryMatch(tx) {
    const d = D();
    if (d.cryptoTx[tx.key]) return;
    d.cryptoTx[tx.key] = Date.now();                                    // перевод учтён раз и навсегда
    const pend = Object.values(d.cryptoOrders).filter((o) => o.status === 'pending' && o.currency === tx.currency && tx.time * 1000 >= o.createdAt - 120000);
    const o = pend.find((x) => x.units === tx.units) || pend.find((x) => tx.comment && tx.comment.trim() === x.memo && tx.units >= x.units * 0.995);
    if (o) return settle(o, tx);
    d.cryptoUnmatched.unshift({ currency: tx.currency, units: tx.units, comment: tx.comment, from: tx.from, time: tx.time, key: tx.key });
    d.cryptoUnmatched.length = Math.min(d.cryptoUnmatched.length, 50);
    ctx.saveDB();
    notifyAdmins(`⚠️ *Перевод без заказа*\n${tx.currency}: ${(tx.units / 10 ** (tx.currency === 'USDT' ? 6 : 9))}\nОт: \`${tx.from || '?'}\`\nКомментарий: ${tx.comment || '—'}\nЗачислите вручную, если это платёж игрока.`);
  }
  async function scanTon() {
    const j = await getJson(`https://toncenter.com/api/v2/getTransactions?address=${WALLET}&limit=40`, hdr());
    if (!j.ok) throw new Error('toncenter v2: ' + (j.error || 'ошибка'));
    for (const t of j.result || []) {
      const m = t.in_msg; if (!m || !m.source) continue;                // только входящие от кошельков
      const units = Number(m.value); if (!(units > 0)) continue;
      tryMatch({ currency: 'TON', units, comment: m.message || '', time: t.utime, from: m.source, key: 'ton:' + (t.transaction_id && t.transaction_id.hash) });
    }
  }
  async function scanUsdt() {
    const j = await getJson(`https://toncenter.com/api/v3/jetton/transfers?owner_address=${WALLET}&direction=in&jetton_master=${USDT_MASTER}&limit=50&sort=desc`, hdr());
    for (const t of j.jetton_transfers || []) {
      if (t.transaction_aborted) continue;
      const master = String(t.jetton_master || '').toUpperCase();
      if (!master.includes(USDT_MASTER_RAW) && t.jetton_master !== USDT_MASTER) continue;   // только настоящий USD₮
      const units = Number(t.amount); if (!(units > 0)) continue;
      const p = t.decoded_forward_payload;
      tryMatch({ currency: 'USDT', units, comment: (p && p.comment) || '', time: t.transaction_now, from: t.source, key: 'usdt:' + t.transaction_hash });
    }
  }
  let checking = false, lastCheck = 0;
  async function checkChain(force) {
    ensure();
    if (checking || (!force && Date.now() - lastCheck < 6000)) return;
    const d = D(), now = Date.now();
    for (const o of Object.values(d.cryptoOrders)) if (o.status === 'pending' && now > o.createdAt + MATCH_WINDOW) o.status = 'expired';
    const pend = Object.values(d.cryptoOrders).filter((o) => o.status === 'pending');
    if (!pend.length) return;
    checking = true; lastCheck = now;
    try {
      if (pend.some((o) => o.currency === 'TON')) await scanTon();
      if (pend.some((o) => o.currency === 'USDT')) await scanUsdt();
    } catch (e) { log.error('[crypto] проверка блокчейна:', e.message); }
    finally {
      checking = false;
      for (const k of Object.keys(d.cryptoTx)) if (now - d.cryptoTx[k] > 45 * 864e5) delete d.cryptoTx[k];
    }
  }
  setInterval(() => checkChain().catch(() => {}), 15000);

  // ───────────── вывод ─────────────
  app.post('/api/crypto/withdraw', async (req, res) => {
    ensure();
    const user = D().users[String(req.body.userId || '')];
    if (!user) return res.status(404).json({ ok: false, error: 'Игрок не найден' });
    if (rejectIfBanned && rejectIfBanned(user, res)) return;
    const currency = req.body.currency === 'USDT' ? 'USDT' : req.body.currency === 'TON' ? 'TON' : '';
    const address = String(req.body.address || '').trim();
    const stars = Math.floor(Number(req.body.stars));
    if (!currency) return res.json({ ok: false, error: 'Выберите валюту' });
    if (!TON_ADDR_RE.test(address)) return res.json({ ok: false, error: 'Неверный адрес кошелька TON (должен начинаться с UQ или EQ)' });
    if (!(stars >= MIN_WD && stars <= 1000000)) return res.json({ ok: false, error: `Минимальный вывод в крипте — ${MIN_WD} ⭐` });
    if ((user.balance || 0) < stars) return res.json({ ok: false, error: 'Недостаточно ⭐ на балансе' });
    await refreshRates();
    if (currency === 'TON' && !ratesFresh()) return res.json({ ok: false, error: 'Не удалось получить актуальный курс. Попробуйте через минуту.' });

    const usd = stars * STAR_SELL;
    const amount = currency === 'USDT' ? Math.floor(usd * 100) / 100 : Math.floor(usd / rates.tonUsd * 1e4) / 1e4;
    if (!(amount > 0)) return res.json({ ok: false, error: 'Сумма слишком мала' });

    user.balance = Math.round((user.balance - stars) * 100) / 100;
    const d = D();
    const item = { id: 'wd-' + Date.now() + '-' + Math.random().toString(36).slice(2, 5), userId: String(user.id), username: user.username || '', first_name: user.first_name || 'Игрок',
      amount: stars, via: '', currency, cryptoAmount: amount, address, rate: currency === 'USDT' ? 1 : rates.tonUsd, status: 'pending', createdAt: Date.now() };
    d.withdrawals.unshift(item); if (d.withdrawals.length > 100) d.withdrawals.length = 100;
    ctx.saveDB();
    notifyAdmins(`💸 *Заявка на вывод в ${currency}*\nИгрок: ${item.first_name} ${item.username ? '@' + item.username : ''} (ID ${item.userId})\n⭐ Списано: *${stars}*\nК выплате: *${amount} ${currency}*\nКурс: ${currency === 'TON' ? '1 TON = $' + rates.tonUsd.toFixed(3) : '1 USDT = $1'}\nАдрес:\n\`${address}\``);
    res.json({ ok: true, balance: user.balance, amount, currency });
  });

  return { checkChain, refreshRates, tryMatch };
};
