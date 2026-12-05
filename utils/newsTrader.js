/**
 * newsTrader.js — News Trading kutokana na Economic Calendar (Deriv Multipliers).
 *
 * MKAKATI (post-release surprise, si "straddle" kabla ya habari):
 *   1) Tukio la High impact (hiari: Medium pia) linatoka na lina `actual` + `forecast` za namba.
 *   2) Tunalinganisha actual dhidi ya forecast (viashiria vya "chini ni bora" kama Unemployment vinageuzwa).
 *      Surprise lazima izidi `minSurprisePct` ili iwe na maana.
 *   3) Matukio kadhaa ya currency moja kwa dakika ile ile (mfano NFP + Unemployment + Earnings) yanahesabiwa
 *      pamoja; yakipingana (idadi sawa bullish/bearish) hatufanyi trade.
 *   4) Currency ikiimarika → BUY jozi ambayo ni base yake / SELL ambayo ni quote (na kinyume chake).
 *   5) Trade inafunguliwa na SL/TP (asilimia ya stake) + KUFUNGWA KWA MUDA (maxHoldMin) kwa sababu
 *      mwendo wa habari huisha haraka.
 *
 * USALAMA (zote ziko ndani ya code, si hiari):
 *   - Default ni IMEZIMWA. REAL inahitaji kuruhusiwa waziwazi (allowReal).
 *   - Kikomo cha trades wazi (maxOpen) na hasara ya siku (maxDailyLossUsd, kwa akaunti ya sasa, kutoka DB).
 *   - Hakuna trade kwa jozi ambayo tayari ina position yoyote wazi Deriv (auto/mkono/habari).
 *   - Kila tukio linashughulikiwa MARA MOJA tu (fx_news_events) — restart haitarudia.
 *   - Trades za habari zina table yake (fx_news_trades) — haziingii stats za auto-trader.
 *
 * KUCHELEWA KWA DATA (actual):
 *   - Kila tukio linapimwa: muda kati ya release na bot kuona `actual` kwenye feed (lag). "exact" = bot ilikuwa
 *     inaangalia kabla ya actual kutoka (usahihi ~sekunde 60); vinginevyo ni "≤" (bot iliona actual tayari ipo).
 *   - Lag ikizidi `maxLagMin` → trade inarukwa. Bei ikishasogea `maxMovePct` kuelekea upande wa trade tangu
 *     release → inarukwa (mwendo umeshafanyika). Actual isipofika ndani ya dirisha → inarekodiwa "no_actual".
 *   - Gharama ya kuingia (commission) inarekodiwa kwa kila trade (halisi kutoka Deriv ikipatikana, vinginevyo makadirio).
 *
 * ⚠️ Mipaka inayojulikana: data ya `actual` inatoka kwenye feed ya bure ya ForexFactory, ambayo inaweza
 * kuchelewa dakika chache baada ya release; bei inaweza kuwa imeshasogea kabla hatujaingia. Slippage/spread
 * wakati wa habari ni kubwa. Hii SI ushauri wa kifedha — anza na DEMO.
 */

const db = require('../pairing/db');
const economicCalendar = require('./economicCalendar');
const newsObserver = require('./newsObserver');
const {
  placeMultiplier,
  getOpenPositions,
  getClosedContractFromHistory,
  closeContractWithPnL,
  updateContractLimits,
  getAccountMode,
  getAccountState,
  onAccountSwitched,
  getCandles,
  ALLOWED_MULTIPLIERS,
  MIN_STAKE_USD,
  MAX_STAKE_USD,
} = require('./derivTrader');

const TICK_MS = Math.max(5000, Number(process.env.NEWS_TRADE_TICK_MS || 15000));
const SETTLE_MIN = 3;                 // subiri hadi dakika 3 ili matukio yote ya kundi yapate `actual`
const FRESH_FEED_MS = 60 * 1000;      // wakati wa release, lazimisha feed isiyozidi dakika 1 (si cache ya dakika 15)
const MAX_MISSES = 40;                // ticks (~10 min) za kusubiri profit_table kabla ya kuweka "unknown"
// Makadirio ya commission ya Multipliers (~0.02% ya stake×multiplier, kutoka nyaraka za Deriv) — hutumika tu kama Deriv haikutoa namba.
const COMMISSION_RATE_EST = Number(process.env.NEWS_COMMISSION_RATE) > 0 ? Number(process.env.NEWS_COMMISSION_RATE) : 0.0002;

// Currency → jozi, pairDirection na kura ya surprise ziko kwenye newsLogic.js (zinashirikiwa na backtest).
const { CURRENCY_PAIR, pairDirection, scoreEvents } = require('./newsLogic');
const newsMomentum = require('./newsMomentum');
const CURRENCIES = Object.keys(CURRENCY_PAIR);

const DEFAULTS = {
  enabled: false,
  stake: 1,
  multiplier: 100,
  slPct: 50,          // SL = % ya stake
  tpPct: 100,         // TP = % ya stake
  maxHoldMin: 15,     // funga kwa muda kama SL/TP hazijafikiwa (0 = usifunge kwa muda, SL/TP tu)
  minSurprisePct: 10, // |actual-forecast| / |forecast| kwa asilimia
  windowMin: 10,      // dirisha la dakika baada ya release ambalo bado tunaingia
  maxOpen: 2,
  maxDailyLossUsd: 5,
  allowReal: false,
  includeMedium: false,
  maxLagMin: 3,       // actual ikionekana baada ya dakika hizi tangu release → usiingie (imechelewa)
  maxMovePct: 0.15,   // bei ishasogea % hii kuelekea upande wa trade tangu release → usiingie (0 = zima kinga)
  // ── Momentum (kuingia KABLA actual kutoka, kwa kugundua mwendo wa bei) — IMEZIMWA kwa default ──
  momentumEnabled: false,
  momentumAllowReal: false,  // REAL inahitaji allowReal NA hii zote mbili
  momentumPreMin: 5,         // anza kugundua mwendo dakika ngapi KABLA ya release
  momentumStake: 5,          // stake ya momentum trades ($) — tofauti na News Trading ya kawaida
  momentumSlUsd: 4,          // Stop Loss ($)
  momentumTpUsd: 2,          // Take Profit ($)
  momentumLookbackMin: 4,    // dirisha la kupima mwendo (dakika)
  momentumMinPct: 0.03,      // wastani wa nguvu ya currency (%) unaohitajika ili iwe ishara
  momentumMaxPct: 0.12,      // mwendo ukizidi % hii = umeshaenda mbali, usiingie
};

let cfg = { ...DEFAULTS };
let cfgLoaded = false;
let waSock = null;
let ownerJid = null;
let timer = null;
let ticking = false;
let starting = false;
let lastBlocked = null;               // sababu ya sasa ya kutofanya trade (kwa dashboard)
let lastTickAt = 0;
const handled = new Set();            // eventKey zilizoshughulikiwa
const momentumKeys = new Set();       // eventKey ambazo tayari zina trade ya MOMENTUM (kabla ya actual)
const momState = new Map();           // eventKey -> maelezo ya mwisho ya momentum (kuzuia kurudia ujumbe kwenye dashboard)
let momentumBlocked = null;           // sababu ya sasa ya momentum kutofanya trade
const newsContractIds = new Set();    // contract IDs zote za habari (auto-trader inazipuuza)
const missCount = new Map();          // contractId -> ticks bila kupata data ya kufungwa
const decisions = [];                 // ring buffer ya maamuzi ya mwisho (kwa dashboard)
const pendingSeen = new Map();        // eventKey -> {currency, t}: bot iliona kundi BILA actual (inaruhusu kupima lag kwa usahihi)
const lagSeen = new Map();            // eventKey -> {lagSec, exact}: lini bot iliona actual kwa mara ya kwanza

function isNewsContract(id) { return newsContractIds.has(String(id)); }

function pushDecision(level, text, extra = {}) {
  decisions.unshift({ at: Date.now(), level, text, ...extra });
  if (decisions.length > 40) decisions.length = 40;
}

async function notify(text) {
  // Socket ya SASA (global.currentSock husasishwa kila WhatsApp inapounganishwa upya) ina kipaumbele juu ya nakala ya zamani.
  const sock = global.currentSock || waSock;
  if (!sock || !ownerJid) return;
  try { await sock.sendMessage(ownerJid, { text }); }
  catch (err) { console.error('[newsTrader] Imeshindwa kutuma notification:', err.message); }
}

// ── Arifa za hali ya News Trading: kuwashwa/kuzimwa, ruhusa ya REAL, kubadili akaunti ──────────────
const modeLabel = (m) => (m === 'real' ? '🔴 REAL (pesa halisi)' : m === 'demo' ? '🟢 DEMO' : '❔ haijulikani bado');

/** Sentensi moja: News Trading ITAFANYA trade kwenye akaunti hii au la, na kwa nini. */
function tradeStatusLine(c, mode) {
  if (!c.enabled) return '⏹️ Haifanyi trade (News Trading imezimwa).';
  if (mode === 'real' && !c.allowReal) return '⛔ HAITAFANYA trade: akaunti ni REAL na "Ruhusu REAL" imezimwa.';
  if (mode === 'real') return '🚨 ITAFANYA trade kwa PESA HALISI habari kubwa zikitoka.';
  return '✅ Itafanya trade (DEMO) habari kubwa zikitoka.';
}

function configSummary(c) {
  return `Stake $${r2(c.stake)} • x${c.multiplier} • SL ${c.slPct}% • TP ${c.tpPct}% • ${c.maxHoldMin > 0 ? 'funga kwa muda dk ' + c.maxHoldMin : 'SL/TP tu (bila muda)'}\n` +
    `Kikomo: trades wazi ${c.maxOpen} • hasara ya siku $${c.maxDailyLossUsd} • surprise ya chini ${c.minSurprisePct}%\n` +
    `Habari: High${c.includeMedium ? ' + Medium' : ''} impact • Ruhusa ya REAL: ${c.allowReal ? '*IMEWASHWA*' : 'imezimwa'}`;
}

async function announceConfigChange(prev, next) {
  const mode = getAccountMode() || null;
  if (prev.enabled !== next.enabled) {
    let openN = 0;
    try { openN = mode ? await openCount(mode) : 0; } catch (_) { /* si lazima */ }
    await notify(next.enabled
      ? `▶️ *NEWS TRADING IMEWASHWA*\n\nAkaunti ya sasa: ${modeLabel(mode)}\n${configSummary(next)}\n\n${tradeStatusLine(next, mode)}`
      : `⏹️ *NEWS TRADING IMEZIMWA*\n\nHakuna trade mpya za habari zitakazofunguliwa.\n` +
        (openN ? `📂 Trades ${openN} za habari bado wazi — zinaendelea kufuatiliwa hadi zifungwe (SL/TP/muda).` : 'Hakuna trade ya habari iliyo wazi.'));
  }
  if (prev.allowReal !== next.allowReal) {
    await notify(next.allowReal
      ? `🚨 *RUHUSA YA REAL IMEWASHWA (News Trading)*\n\nNews Trading sasa INARUHUSIWA kufungua trades kwa *pesa halisi* (REAL).\n` +
        `Akaunti ya sasa: ${modeLabel(mode)}\nNews Trading: ${next.enabled ? '*IMEWASHWA*' : 'imezimwa'}\n\n${tradeStatusLine(next, mode)}\n\n⚠️ Habari zina spread na slippage kubwa — hatari ya hasara ni kubwa.`
      : `🔒 *RUHUSA YA REAL IMEZIMWA (News Trading)*\n\nNews Trading haitafungua tena trade kwenye akaunti ya REAL.\nAkaunti ya sasa: ${modeLabel(mode)}\n\n${tradeStatusLine(next, mode)}`);
  }
}

// Akaunti ikibadilika (demo ↔ real) — iambie owner News Trading itafanya nini kwenye akaunti mpya. Haisubiri (isizuie kubadili).
onAccountSwitched(async (newMode, prevMode) => {
  try {
    if (!cfgLoaded) await loadConfig();
    notify(
      `🔄 *NEWS TRADING — AKAUNTI IMEBADILIKA*\n\n${modeLabel(prevMode)} → ${modeLabel(newMode)}\n` +
        `News Trading: ${cfg.enabled ? '*IMEWASHWA*' : 'imezimwa'} • Ruhusa ya REAL: ${cfg.allowReal ? '*IMEWASHWA*' : 'imezimwa'}\n\n${tradeStatusLine(cfg, newMode)}`
    ).catch(() => {});
  } catch (err) { console.error('[newsTrader] arifa ya kubadili akaunti imeshindwa:', err.message); }
});

// ── Config (inahifadhiwa kama JSON kwenye fx_auto_settings, key "news_config") ─────────────────
function num(v, name, min, max, int = false) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max || (int && !Number.isInteger(n))) {
    throw new Error(`${name} lazima iwe ${int ? 'namba kamili ' : ''}kati ya ${min} na ${max}.`);
  }
  return n;
}

function validateConfig(input) {
  const c = { ...DEFAULTS, ...input };
  const out = {
    enabled: c.enabled === true,
    stake: num(c.stake, 'Stake', MIN_STAKE_USD, Math.min(MAX_STAKE_USD, 1000)),
    multiplier: Number(c.multiplier),
    slPct: num(c.slPct, 'Stop Loss (%)', 10, 100),
    tpPct: num(c.tpPct, 'Take Profit (%)', 10, 500),
    maxHoldMin: num(c.maxHoldMin, 'Muda wa juu (dakika; 0 = usifunge kwa muda)', 0, 120, true),
    minSurprisePct: num(c.minSurprisePct, 'Surprise ya chini (%)', 1, 500),
    windowMin: num(c.windowMin, 'Dirisha baada ya release (dakika)', 1, 30, true),
    maxOpen: num(c.maxOpen, 'Trades wazi za juu', 1, 5, true),
    maxDailyLossUsd: num(c.maxDailyLossUsd, 'Hasara ya juu ya siku ($)', 1, 1000),
    allowReal: c.allowReal === true,
    includeMedium: c.includeMedium === true,
    maxLagMin: num(c.maxLagMin, 'Lag ya juu (dakika)', 1, 30),
    maxMovePct: num(c.maxMovePct, 'Mwendo wa juu uliopita (%)', 0, 5),
    momentumEnabled: c.momentumEnabled === true,
    momentumAllowReal: c.momentumAllowReal === true,
    momentumPreMin: num(c.momentumPreMin, 'Momentum: dakika kabla ya release', 1, 15, true),
    momentumStake: num(c.momentumStake, 'Momentum: stake ($)', MIN_STAKE_USD, Math.min(MAX_STAKE_USD, 1000)),
    momentumSlUsd: num(c.momentumSlUsd, 'Momentum: Stop Loss ($)', 0.01, 1000),
    momentumTpUsd: num(c.momentumTpUsd, 'Momentum: Take Profit ($)', 0.01, 5000),
    momentumLookbackMin: num(c.momentumLookbackMin, 'Momentum: dirisha la kupima (dakika)', 1, 10, true),
    momentumMinPct: num(c.momentumMinPct, 'Momentum: mwendo wa chini (%)', 0.005, 1),
    momentumMaxPct: num(c.momentumMaxPct, 'Momentum: mwendo wa juu (%)', 0.02, 2),
  };
  if (out.momentumSlUsd > out.momentumStake) throw new Error('Momentum: Stop Loss ($) haiwezi kuzidi stake ($).');
  if (out.momentumMaxPct <= out.momentumMinPct) throw new Error('Momentum: mwendo wa juu lazima uwe mkubwa kuliko wa chini.');
  if (!ALLOWED_MULTIPLIERS.includes(out.multiplier)) {
    throw new Error(`Multiplier lazima iwe mojawapo ya: ${ALLOWED_MULTIPLIERS.join(', ')}.`);
  }
  return out;
}

async function loadConfig() {
  try {
    await db.initSchema();
    const r = await db.query('SELECT settingValue FROM fx_auto_settings WHERE settingKey = ?', ['news_config']);
    const raw = r.rows && r.rows[0] && r.rows[0].settingValue;
    if (raw) cfg = validateConfig(JSON.parse(raw));
  } catch (err) {
    console.error('[newsTrader] Config ya DB haikusomeka, natumia default (IMEZIMWA):', err.message);
    cfg = { ...DEFAULTS };
  }
  cfgLoaded = true;
}

async function setConfig(patch = {}) {
  if (!cfgLoaded) await loadConfig();
  const next = validateConfig({ ...cfg, ...patch });
  await db.initSchema();
  const now = Date.now();
  await db.query(
    `INSERT INTO fx_auto_settings (settingKey, settingValue, updatedAt) VALUES (?, ?, ?)
     ON CONFLICT(settingKey) DO UPDATE SET settingValue = excluded.settingValue, updatedAt = excluded.updatedAt`,
    ['news_config', JSON.stringify(next), now]
  );
  const prev = { enabled: cfg.enabled, allowReal: cfg.allowReal };
  cfg = next;
  if (prev.enabled !== next.enabled) pushDecision('info', next.enabled ? '▶️ News Trading IMEWASHWA' : '⏹️ News Trading IMEZIMWA');
  if (prev.allowReal !== next.allowReal) pushDecision('info', next.allowReal ? '🚨 Ruhusa ya REAL IMEWASHWA' : '🔒 Ruhusa ya REAL IMEZIMWA');
  try { await announceConfigChange(prev, next); } catch (err) { console.error('[newsTrader] arifa ya mabadiliko imeshindwa:', err.message); }
  return cfg;
}

// ── Msaada ───────────────────────────────────────────────────────────────────────────────────
const r2 = (n) => Math.round(Number(n) * 100) / 100;
function startOfUtcDay(ts) { const d = new Date(ts); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()); }

async function resolveMode() {
  let m = getAccountMode();
  if (!m) { try { await getAccountState(); } catch (_) { /* hakuna */ } m = getAccountMode(); }
  return m || null;
}

async function markHandled(key, outcome, detail = '', lag = null) {
  handled.add(key);
  pendingSeen.delete(key);
  try {
    await db.query(
      `INSERT INTO fx_news_events (eventKey, handledAt, outcome, detail, lagSec, lagExact) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(eventKey) DO NOTHING`,
      [key, Date.now(), outcome, String(detail).slice(0, 500), lag ? lag.lagSec : null, lag ? (lag.exact ? 1 : 0) : null]
    );
  } catch (err) { console.error('[newsTrader] markHandled imeshindwa:', err.message); }
}

// ── Kuchambua kundi la matukio (currency moja, dakika moja) ───────────────────────────────────
function buildGroups(events, now) {
  const impacts = cfg.includeMedium ? ['high', 'medium'] : ['high'];
  const groups = new Map();
  for (const e of events || []) {
    if (!impacts.includes(String(e.impact).toLowerCase())) continue;
    if (!CURRENCY_PAIR[e.country]) continue;
    const t = new Date(e.date).getTime();
    if (!Number.isFinite(t)) continue;
    const ageMin = (now - t) / 60000;
    if (ageMin < 0 || ageMin > cfg.windowMin) continue;
    const key = `${e.country}|${new Date(t).toISOString().slice(0, 16)}`;
    if (!groups.has(key)) groups.set(key, { key, currency: e.country, t, ageMin, events: [] });
    groups.get(key).events.push(e);
  }
  return [...groups.values()];
}

function hasValue(v) { return v !== null && v !== undefined && v !== ''; }

/** @returns {{state:'pending'|'done'|'trade', ...}} */
function evaluateGroup(g) {
  const withForecast = g.events.filter((e) => economicCalendar.parseNumeric(e.forecast) != null);
  if (!withForecast.length) return { state: 'done', outcome: 'no_numbers', text: 'hakuna forecast ya namba (hotuba/taarifa) — imepuuzwa' };

  const allHaveActual = withForecast.every((e) => hasValue(e.actual) && economicCalendar.parseNumeric(e.actual) != null);
  if (!allHaveActual && g.ageMin < SETTLE_MIN) return { state: 'pending' };

  const usable = withForecast.filter((e) => economicCalendar.parseNumeric(e.actual) != null);
  if (!usable.length) return { state: 'pending' }; // bado hakuna actual — subiri hadi dirisha liishe

  const { net, maxPct, summary } = scoreEvents(usable, cfg.minSurprisePct);
  if (net === 0) return { state: 'done', outcome: 'no_edge', text: `hakuna mwelekeo wazi (surprise ndogo au zinapingana) — ${summary}` };

  const pd = pairDirection(g.currency, net > 0);
  return {
    state: 'trade',
    pair: pd.pair,
    direction: pd.direction,
    bullish: net > 0,
    surprisePct: r2(maxPct),
    titles: usable.map((e) => e.title).join('; '),
    summary,
  };
}

// ── Kuchelewa kwa data & mwendo wa bei ─────────────────────────────────────────────────────────
function fmtLag(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  return s >= 90 ? `${r2(s / 60)} dk` : `${s}s`;
}

/** Mwendo wa bei tangu release (candles za dakika 1 za Deriv). dirPct = % kuelekea upande wa trade (+ = mwendo umeshafanyika). */
async function priceMoveSince(pair, releaseMs, direction) {
  const candles = await getCandles(pair, '1min', 45);
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const startMs = Math.floor(releaseMs / 60000) * 60000;
  const at = (c) => Date.parse(String(c.datetime).replace(' ', 'T') + 'Z');
  const first = candles.find((c) => at(c) >= startMs);
  const last = candles[candles.length - 1];
  if (!first || !last || at(first) - startMs > 2 * 60000) return null; // hakuna candle ya dakika ya release
  const p0 = Number(first.open);
  const p1 = Number(last.close);
  if (!(p0 > 0) || !(p1 > 0)) return null;
  const pct = ((p1 - p0) / p0) * 100;
  return { p0, p1, pct: r2(pct * 1000) / 1000, dirPct: Math.round((direction === 'BUY' ? pct : -pct) * 1000) / 1000 };
}

// ── Kufungua trade ────────────────────────────────────────────────────────────────────────────
async function dailyPnl(mode) {
  const r = await db.query(
    'SELECT COALESCE(SUM(profit), 0) AS pnl FROM fx_news_trades WHERE accountMode = ? AND closedAt >= ? AND profit IS NOT NULL',
    [mode, startOfUtcDay(Date.now())]
  );
  return Number(r.rows && r.rows[0] && r.rows[0].pnl) || 0;
}

async function openCount(mode) {
  const r = await db.query('SELECT COUNT(*) AS n FROM fx_news_trades WHERE closedAt IS NULL AND accountMode = ?', [mode]);
  return Number(r.rows && r.rows[0] && r.rows[0].n) || 0;
}

async function placeFor(g, ev, mode, extra = {}) {
  const lag = extra.lag || null;
  const move = extra.move || null;
  const stake = Math.min(cfg.stake, MAX_STAKE_USD);
  const slUsd = Math.max(0.01, r2(stake * cfg.slPct / 100));
  const tpUsd = Math.max(0.01, r2(stake * cfg.tpPct / 100));
  const result = await placeMultiplier({
    pair: ev.pair, direction: ev.direction, stake, stopLoss: slUsd, takeProfit: tpUsd, multiplier: cfg.multiplier,
  });
  const slFinal = Number.isFinite(result.stop_loss) ? result.stop_loss : slUsd;
  // Gharama ya kuingia: commission halisi kutoka Deriv ikiwepo, vinginevyo makadirio (stake × multiplier × kiwango).
  const dCommission = Number(result.commission);
  const costEst = !(Number.isFinite(dCommission) && dCommission >= 0);
  const costUsd = costEst ? Math.round(stake * cfg.multiplier * COMMISSION_RATE_EST * 10000) / 10000 : Math.round(dCommission * 10000) / 10000;
  const tpFinal = Number.isFinite(result.take_profit) ? result.take_profit : tpUsd;
  const id = String(result.contract_id);
  newsContractIds.add(id);
  const openedAt = Date.now();
  // Trade ISHAFUNGULIWA Deriv — usiitupe kimya kimya DB ikishindwa; tuma onyo na uendelee (tukio lisirudiwe).
  await markHandled(g.key, 'traded', `${ev.pair} ${ev.direction}`, lag);
  try {
    await db.query(
      `INSERT INTO fx_news_trades (contractId, eventKey, currency, eventTitles, pair, direction, stake, slUsd, tpUsd, multiplier,
         maxHoldMin, surprisePct, buyPrice, openedAt, accountMode, lagSec, lagExact, entryMovePct, costUsd, costEst)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(contractId) DO NOTHING`,
      [id, g.key, g.currency, ev.titles.slice(0, 300), ev.pair, ev.direction, stake, slFinal, tpFinal, cfg.multiplier,
        cfg.maxHoldMin, ev.surprisePct, Number(result.buy_price) || null, openedAt, mode,
        lag ? lag.lagSec : null, lag ? (lag.exact ? 1 : 0) : null, move ? move.dirPct : null, costUsd, costEst ? 1 : 0]
    );
  } catch (dbErr) {
    console.error('[newsTrader] Trade imefunguliwa lakini DB imeshindwa kuihifadhi:', dbErr.message);
    await notify(`⚠️ News trade ${ev.pair} ${ev.direction} (🆔 ${id}) imefunguliwa Deriv lakini HAIKUHIFADHIWA kwenye database (${dbErr.message}). Ifuatilie/ifunge kwa mkono.`);
  }
  pushDecision('trade', `📰 ${g.currency}: ${ev.direction} ${ev.pair} — ${ev.summary}${lag ? ` (lag ${lag.exact ? '' : '≤ '}${fmtLag(lag.lagSec)})` : ''}`, { contractId: id });
  await notify(
    `📰 *NEWS TRADE IMEFUNGULIWA* (${mode.toUpperCase()})\n\n` +
      `Currency: *${g.currency}* ${ev.bullish ? '🟢 inaimarika' : '🔴 inadhoofika'}\n` +
      `Jozi: *${ev.pair}* ${ev.direction === 'BUY' ? '🟢 BUY' : '🔴 SELL'}\n` +
      `Surprise: ${ev.surprisePct}%\n` +
      `Stake: $${r2(stake)} | SL: $${r2(slFinal)} | TP: $${r2(tpFinal)} | x${cfg.multiplier}\n` +
      (lag ? `⏱️ Actual ilionekana ${lag.exact ? '' : '≤ '}${fmtLag(lag.lagSec)} baada ya release\n` : '') +
      (move ? `📈 Bei imesogea ${move.dirPct >= 0 ? '+' : ''}${move.dirPct}% kuelekea upande wa trade tangu release\n` : '') +
      `💸 Gharama ya kuingia: ~$${costUsd.toFixed(4)}${costEst ? ' (makadirio)' : ''}\n` +
      (cfg.maxHoldMin > 0 ? `Funga kwa muda baada ya: dakika ${cfg.maxHoldMin}\n` : `Itafungwa na SL/TP tu (hakuna kufunga kwa muda)\n`) +
      `📊 ${ev.summary}\n🆔 ${id}\n\n⚠️ Trade ya habari — hatari kubwa. SI ushauri wa kifedha.`
  );
}

async function scanAndTrade(mode) {
  lastBlocked = null;
  if (mode === 'real' && !cfg.allowReal) { lastBlocked = 'Akaunti ni REAL na "Ruhusu REAL" haijawashwa.'; return; }

  const pnl = await dailyPnl(mode);
  if (pnl <= -cfg.maxDailyLossUsd) { lastBlocked = `Hasara ya siku ($${r2(-pnl)}) imefika kikomo ($${cfg.maxDailyLossUsd}) — imesimama hadi kesho (UTC).`; return; }

  let view = await economicCalendar.getWeekView(CURRENCIES);
  if (!view.available) { lastBlocked = 'Economic calendar haipatikani kwa sasa.'; return; }

  const now = Date.now();
  let groups = buildGroups(view.events, now).filter((g) => !handled.has(g.key));
  if (!groups.length) return;

  // Kuna tukio lililotoka — lazimisha feed mpya (si cache ya dakika 15) ili tupate `actual` haraka.
  if (groups.some((g) => g.events.some((e) => !hasValue(e.actual)))) {
    const fresh = await economicCalendar.getWeekView(CURRENCIES, { maxAgeMs: FRESH_FEED_MS });
    if (fresh.available) { view = fresh; groups = buildGroups(view.events, Date.now()).filter((g) => !handled.has(g.key)); }
  }

  const nowTs = Date.now();
  for (const g of groups) {
    // Pima lag: bot iliona kundi hili BILA actual (pendingSeen) kisha ikaona actual → lag halisi (exact); vinginevyo "≤".
    if (!g.events.some((e) => hasValue(e.actual))) {
      pendingSeen.set(g.key, { currency: g.currency, t: g.t });
    } else if (!lagSeen.has(g.key)) {
      lagSeen.set(g.key, { lagSec: Math.max(0, Math.round((nowTs - g.t) / 1000)), exact: pendingSeen.has(g.key) });
    }
    const lag = lagSeen.get(g.key) || null;

    const ev = evaluateGroup(g);
    if (ev.state === 'pending') continue;
    if (ev.state === 'done') {
      await markHandled(g.key, ev.outcome, ev.text, lag);
      pushDecision('skip', `⏭️ ${g.currency}: ${ev.text}${lag ? ` (lag ${lag.exact ? '' : '≤ '}${fmtLag(lag.lagSec)})` : ''}`);
      continue;
    }

    // Kundi lina trade ya MOMENTUM → thibitisha / funga ikipingana / usiingie mara ya pili.
    if (momentumKeys.has(g.key) && (await reconcileMomentum(g, ev, lag))) continue;

    // KINGA 1: actual ilichelewa kupita kikomo → mwendo wa habari huenda umeshaisha.
    if (lag && lag.lagSec > cfg.maxLagMin * 60) {
      const txt = `actual ilionekana ${fmtLag(lag.lagSec)} baada ya release (kikomo ${cfg.maxLagMin} dk) — imerukwa (${ev.direction} ${ev.pair})`;
      await markHandled(g.key, 'late_lag', txt, lag);
      pushDecision('skip', `⏱️ ${g.currency}: ${txt}`);
      continue;
    }

    // Walinzi wa muda mfupi (HAWAWEKI alama ya "handled" — tutajaribu tena ndani ya dirisha).
    if ((await openCount(mode)) >= cfg.maxOpen) { lastBlocked = `Trades wazi zimejaa (${cfg.maxOpen}).`; continue; }
    let live;
    try { live = await getOpenPositions(); } catch (err) { lastBlocked = 'Deriv haipatikani (positions) — sifungui trade.'; return; }
    const sym = 'frx' + ev.pair;
    if (live.some((p) => String(p.symbol || '').toUpperCase() === sym.toUpperCase())) {
      lastBlocked = `${ev.pair} ina position wazi tayari — subiri ifungwe.`;
      continue;
    }

    // KINGA 2: bei tayari imesogea kuelekea upande wa trade tangu release → tungekuwa tunanunua juu ya spike.
    let move = null;
    try { move = await priceMoveSince(ev.pair, g.t, ev.direction); } catch (err) { move = null; }
    if (move && cfg.maxMovePct > 0 && move.dirPct >= cfg.maxMovePct) {
      const txt = `bei ishasogea ${move.dirPct}% kuelekea ${ev.direction} ${ev.pair} tangu release (kikomo ${cfg.maxMovePct}%) — mwendo umeshafanyika, imerukwa`;
      await markHandled(g.key, 'late_move', txt, lag);
      pushDecision('skip', `📉 ${g.currency}: ${txt}`);
      continue;
    }
    if (!move && cfg.maxMovePct > 0 && mode === 'real') {
      lastBlocked = 'Bei ya kuthibitisha mwendo haipatikani (REAL) — sifungui trade.'; // REAL: usiingie bila kinga
      continue;
    }
    if (!move) pushDecision('info', `⚠️ ${g.currency}: kinga ya bei haikupatikana (candles) — naendelea (DEMO).`);

    try {
      await placeFor(g, ev, mode, { lag, move });
    } catch (err) {
      console.error(`[newsTrader] Imeshindwa kufungua ${ev.pair}:`, err.message);
      await markHandled(g.key, 'error', err.message, lag);
      pushDecision('error', `❌ ${g.currency}: ${ev.pair} imeshindwa — ${err.message}`);
      await notify(`❌ News trade ya ${ev.pair} imeshindwa: ${err.message}`);
    }
  }
}

// ── MOMENTUM: kuingia kabla actual kutoka, kwa kugundua mwendo wa bei ────────────────────────────
// Makundi ya matukio yanayokaribia (ndani ya momentumPreMin) au yaliyotoka (ndani ya windowMin) ambayo actual bado haijaonekana.
function buildUpcomingGroups(events, now) {
  const impacts = cfg.includeMedium ? ['high', 'medium'] : ['high'];
  const groups = new Map();
  for (const e of events || []) {
    if (!impacts.includes(String(e.impact).toLowerCase())) continue;
    if (!CURRENCY_PAIR[e.country]) continue;
    const t = new Date(e.date).getTime();
    if (!Number.isFinite(t)) continue;
    const minsToRelease = (t - now) / 60000;
    if (minsToRelease > cfg.momentumPreMin || minsToRelease < -cfg.windowMin) continue;
    const key = `${e.country}|${new Date(t).toISOString().slice(0, 16)}`;
    if (!groups.has(key)) groups.set(key, { key, currency: e.country, t, minsToRelease, events: [] });
    groups.get(key).events.push(e);
  }
  return [...groups.values()].filter((g) =>
    !g.events.some((e) => hasValue(e.actual)) &&
    g.events.some((e) => economicCalendar.parseNumeric(e.forecast) != null));
}

async function placeMomentum(g, pd, det, mode, dirPct) {
  const stake = Math.min(cfg.momentumStake, MAX_STAKE_USD);
  const slUsd = Math.max(0.01, r2(Math.min(cfg.momentumSlUsd, stake)));
  const tpUsd = Math.max(0.01, r2(cfg.momentumTpUsd));
  const result = await placeMultiplier({ pair: pd.pair, direction: pd.direction, stake, stopLoss: slUsd, takeProfit: tpUsd, multiplier: cfg.multiplier });
  const slFinal = Number.isFinite(result.stop_loss) ? result.stop_loss : slUsd;
  const tpFinal = Number.isFinite(result.take_profit) ? result.take_profit : tpUsd;
  const dCommission = Number(result.commission);
  const costEst = !(Number.isFinite(dCommission) && dCommission >= 0);
  const costUsd = costEst ? Math.round(stake * cfg.multiplier * COMMISSION_RATE_EST * 10000) / 10000 : Math.round(dCommission * 10000) / 10000;
  const id = String(result.contract_id);
  newsContractIds.add(id);
  momentumKeys.add(g.key);
  const titles = '[MOMENTUM] ' + g.events.map((e) => e.title).join('; ').slice(0, 280);
  try {
    await db.query(
      `INSERT INTO fx_news_trades (contractId, eventKey, currency, eventTitles, pair, direction, stake, slUsd, tpUsd, multiplier,
         maxHoldMin, surprisePct, buyPrice, openedAt, accountMode, entryMovePct, costUsd, costEst)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(contractId) DO NOTHING`,
      [id, g.key, g.currency, titles, pd.pair, pd.direction, stake, slFinal, tpFinal, cfg.multiplier, null, null,
        Number(result.buy_price) || null, Date.now(), mode, dirPct, costUsd, costEst ? 1 : 0]
    );
  } catch (dbErr) {
    console.error('[newsTrader] Trade ya momentum imefunguliwa lakini DB imeshindwa kuihifadhi:', dbErr.message);
    await notify(`⚠️ Momentum trade ${pd.pair} ${pd.direction} (🆔 ${id}) imefunguliwa Deriv lakini HAIKUHIFADHIWA kwenye database (${dbErr.message}). Ifuatilie/ifunge kwa mkono.`);
  }
  const when = g.minsToRelease > 0 ? `dakika ${r2(g.minsToRelease)} KABLA ya release` : `dakika ${r2(-g.minsToRelease)} BAADA ya release (actual bado haijaonekana)`;
  pushDecision('trade', `⚡ ${g.currency}: MOMENTUM ${pd.direction} ${pd.pair} — ${det.detail}`, { contractId: id });
  await notify(
    `⚡ *NEWS MOMENTUM TRADE* (${mode.toUpperCase()})\n\n` +
      `Habari: *${g.currency}* — ${g.events.map((e) => e.title).join('; ').slice(0, 120)}\n` +
      `Mwendo uligunduliwa ${when}\n` +
      `Jozi: *${pd.pair}* ${pd.direction === 'BUY' ? '🟢 BUY' : '🔴 SELL'}\n` +
      `📈 ${det.detail}\n` +
      `Stake: $${r2(stake)} | SL: $${r2(slFinal)} | TP: $${r2(tpFinal)} | x${cfg.multiplier}\n` +
      `Trade itafungwa yenyewe SL au TP ikifikiwa (haifungwi kwa muda wala actual).\n🆔 ${id}\n\n` +
      `⚠️ Hii ni dhana ya mwendo kabla ya habari — hatari kubwa. SI ushauri wa kifedha.`
  );
}

async function scanMomentum(mode) {
  momentumBlocked = null;
  if (!cfg.momentumEnabled) return;
  if (mode === 'real' && !(cfg.allowReal && cfg.momentumAllowReal)) {
    momentumBlocked = 'Akaunti ni REAL: Momentum inahitaji "Ruhusu REAL" NA "Momentum REAL" zote mbili.';
    return;
  }
  const pnl = await dailyPnl(mode);
  if (pnl <= -cfg.maxDailyLossUsd) { momentumBlocked = 'Hasara ya siku imefika kikomo — Momentum imesimama.'; return; }

  const view = await economicCalendar.getWeekView(CURRENCIES);
  if (!view.available) { momentumBlocked = 'Economic calendar haipatikani.'; return; }
  const now = Date.now();
  const groups = buildUpcomingGroups(view.events, now).filter((g) => !handled.has(g.key) && !momentumKeys.has(g.key));
  if (!groups.length) return;

  for (const g of groups) {
    if ((await openCount(mode)) >= cfg.maxOpen) { momentumBlocked = `Trades wazi zimejaa (${cfg.maxOpen}).`; return; }
    const pd0 = pairDirection(g.currency, true);
    let live;
    try { live = await getOpenPositions(); } catch (_) { momentumBlocked = 'Deriv haipatikani (positions).'; return; }
    if (live.some((p) => String(p.symbol || '').toUpperCase() === ('frx' + pd0.pair).toUpperCase())) {
      momentumBlocked = `${pd0.pair} ina position wazi tayari.`;
      continue;
    }

    // Pima mwendo wa jozi zote zenye currency hii (candles za dakika 1).
    const pairs = newsMomentum.pairsFor(g.currency, 8);
    const moves = (await Promise.all(pairs.map(async (pair) => {
      try {
        const c = await getCandles(pair, '1min', cfg.momentumLookbackMin + 8);
        const pct = newsMomentum.pctMove(c, now, cfg.momentumLookbackMin);
        return pct == null ? null : { pair, pct };
      } catch (_) { return null; }
    }))).filter(Boolean);

    const det = newsMomentum.detectMomentum({ currency: g.currency, moves, minPct: cfg.momentumMinPct, maxPct: cfg.momentumMaxPct });
    const stateKey = `${det.state}|${det.bullish}`;
    if (momState.get(g.key) !== stateKey && det.state !== 'none') {
      momState.set(g.key, stateKey);
      pushDecision(det.state === 'signal' ? 'info' : 'skip', `⚡ ${g.currency} (momentum, ${g.minsToRelease > 0 ? 'dk ' + r2(g.minsToRelease) + ' kabla' : 'baada ya release'}): ${det.state === 'signal' ? 'ishara — ' : det.state === 'too_far' ? 'imerukwa — ' : ''}${det.detail}`);
    }
    if (det.state !== 'signal') continue;

    const pd = pairDirection(g.currency, det.bullish);
    const own = moves.find((m) => m.pair === pd.pair);
    if (!own) { momentumBlocked = `Bei ya ${pd.pair} haipatikani — sifungui momentum trade.`; continue; }
    const dirPct = Math.round((pd.direction === 'BUY' ? own.pct : -own.pct) * 1000) / 1000;
    if (dirPct >= cfg.momentumMaxPct) { momentumBlocked = `${pd.pair} tayari imesogea ${dirPct}% kuelekea ${pd.direction} — imerukwa.`; continue; }
    if (dirPct <= 0) continue; // jozi yenyewe haijaenda upande wa ishara (mchanganyiko wa cross) — subiri

    try {
      await placeMomentum(g, pd, det, mode, dirPct);
    } catch (err) {
      console.error(`[newsTrader] Momentum: imeshindwa kufungua ${pd.pair}:`, err.message);
      momentumKeys.add(g.key); // usijaribu tena kwa tukio hili
      pushDecision('error', `❌ ${g.currency}: momentum ${pd.pair} imeshindwa — ${err.message}`);
      await notify(`❌ Momentum trade ya ${pd.pair} imeshindwa: ${err.message}`);
    }
  }
}

/** Actual imetoka na kundi lina trade ya momentum: thibitisha / arifu ikipingana (haifungi) / usiingie mara ya pili. @returns true = kundi limeshughulikiwa */
async function reconcileMomentum(g, ev, lag) {
  const r = await db.query(
    `SELECT * FROM fx_news_trades WHERE eventKey = ? AND eventTitles LIKE '[MOMENTUM]%' ORDER BY openedAt DESC LIMIT 1`, [g.key]);
  const row = r.rows && r.rows[0];
  if (!row) { momentumKeys.delete(g.key); return false; }
  if (row.closedAt) {
    await markHandled(g.key, 'momentum_done', 'trade ya momentum ilishafungwa kabla ya actual kuchambuliwa — haingii tena', lag);
    pushDecision('info', `⚡ ${g.currency}: trade ya momentum ilishafungwa — haingii tena kwa tukio hili`);
    return true;
  }
  if (row.pair !== ev.pair) return false; // si jozi ileile — acha mtiririko wa kawaida
  if (row.direction === ev.direction) {
    await markHandled(g.key, 'momentum_confirmed', `actual imethibitisha ${ev.direction} ${ev.pair} — ${ev.summary}`, lag);
    pushDecision('info', `✅ ${g.currency}: actual imethibitisha trade ya momentum (${ev.direction} ${ev.pair})`);
    await notify(`✅ *Actual imethibitisha momentum* — ${ev.direction} ${ev.pair}\n📊 ${ev.summary}\n🆔 ${row.contractId}\n_Trade inaendelea hadi SL/TP/muda._`);
    return true;
  }
  // Actual inapingana — HAIFUNGI trade (inaachwa hadi SL/TP); owner anaarifiwa tu.
  await markHandled(g.key, 'momentum_contradicted', `actual inapingana (${ev.direction} ${ev.pair}) — trade ya momentum inaendelea hadi SL/TP`, lag);
  pushDecision('info', `⚠️ ${g.currency}: actual inapingana na momentum (${ev.direction} ${ev.pair}) — trade inaendelea hadi SL/TP`);
  await notify(`⚠️ *Actual imepingana na momentum trade* — ${row.pair} ${row.direction} (🆔 ${row.contractId})\nActual inaelekeza ${ev.direction} ${ev.pair}.\n📊 ${ev.summary}\n_Trade haijafungwa — inaendelea hadi SL/TP. Ifunge kwa mkono ukitaka._`);
  return true;
}

// Kundi lililoonekana bila actual na dirisha likaisha → actual HAIKUFIKA kwa wakati (feed imechelewa kupita dirisha lote).
async function expirePending() {
  for (const [key, info] of [...pendingSeen]) {
    if (handled.has(key)) { pendingSeen.delete(key); continue; }
    if (Date.now() - info.t > cfg.windowMin * 60000) {
      const txt = `actual haikufika ndani ya dakika ${cfg.windowMin} baada ya release — feed imechelewa kupita dirisha`;
      await markHandled(key, 'no_actual', txt, null);
      pushDecision('skip', `⌛ ${info.currency}: ${txt}`);
    }
  }
}

// ── Kufuatilia trades wazi: kufungwa (SL/TP/mkono) + kufunga kwa muda ─────────────────────────
async function recordClose(row, { closedAt, sellPrice, profit, exitType }) {
  const p = Number.isFinite(Number(profit)) ? r2(profit) : null;
  const sp = Number.isFinite(Number(sellPrice)) ? Number(sellPrice) : null;
  await db.query(
    'UPDATE fx_news_trades SET closedAt = ?, sellPrice = ?, profit = ?, exitType = ? WHERE contractId = ? AND closedAt IS NULL',
    [closedAt, sp, p, exitType, row.contractId]
  );
  missCount.delete(row.contractId);
  const win = p != null && p > 0;
  pushDecision(p == null ? 'info' : win ? 'win' : 'loss', `${p == null ? '❔' : win ? '✅' : '❌'} ${row.pair} ${row.direction} imefungwa (${exitType}) ${p == null ? '' : (p >= 0 ? '+' : '-') + '$' + Math.abs(p).toFixed(2)}`);
  await notify(
    `${p == null ? '❔' : win ? '✅' : '❌'} *NEWS TRADE IMEFUNGWA* (${String(row.accountMode || '').toUpperCase()})\n\n` +
      `Jozi: *${row.pair}* ${row.direction}\n` +
      `Matokeo: ${p == null ? 'haijulikani' : (p >= 0 ? '+' : '-') + '$' + Math.abs(p).toFixed(2)}\n` +
      `Sababu ya kufunga: ${exitType === 'time' ? 'muda umeisha' : exitType === 'actual_contra' ? 'actual imepingana na mwelekeo wa momentum' : exitType === 'manual' ? 'umefunga kwa mkono (dashboard)' : exitType === 'unknown' ? 'haikupatikana kwenye historia' : 'SL/TP/mkono'}\n🆔 ${row.contractId}`
  );
}

async function trackOpenTrades(mode) {
  const r = await db.query('SELECT * FROM fx_news_trades WHERE closedAt IS NULL AND accountMode = ?', [mode]);
  const rows = r.rows || [];
  if (!rows.length) return;
  let live;
  try { live = await getOpenPositions(); } catch (_) { return; } // fail-closed: bila uthibitisho wa Deriv usibadilishe chochote
  const liveIds = new Set(live.map((p) => String(p.contract_id)));

  for (const row of rows) {
    const id = String(row.contractId);
    try {
      if (liveIds.has(id)) {
        const isMomentum = String(row.eventTitles || '').startsWith('[MOMENTUM]'); // momentum: inafungwa na SL/TP tu
        // maxHoldMin ya trade (iliyohifadhiwa wakati wa kufungua); 0 = usifunge kwa muda. Mistari ya zamani isiyo na thamani → config ya sasa.
        const holdMin = Number.isFinite(Number(row.maxHoldMin)) && row.maxHoldMin !== null ? Number(row.maxHoldMin) : cfg.maxHoldMin;
        const holdMs = holdMin * 60000;
        if (!isMomentum && holdMin > 0 && Date.now() - Number(row.openedAt) >= holdMs) {
          const res = await closeContractWithPnL(id);
          await recordClose(row, { closedAt: Date.now(), sellPrice: res.sold_for, profit: res.profit, exitType: 'time' });
        }
        continue;
      }
      // Haipo tena kwenye portfolio → imefungwa (SL/TP/mkono). Chukua matokeo halisi kutoka profit_table.
      let closed = null;
      try { closed = await getClosedContractFromHistory(id); } catch (_) { /* jaribu tena tick ijayo */ }
      if (closed) {
        const cp = Number(closed.profit);
        const profit = Number.isFinite(cp) ? cp : Number(closed.sell_price) - Number(closed.buy_price);
        await recordClose(row, {
          closedAt: (Number(closed.sell_time) || 0) * 1000 || Date.now(),
          sellPrice: closed.sell_price, profit, exitType: 'auto',
        });
      } else {
        const n = (missCount.get(id) || 0) + 1;
        missCount.set(id, n);
        if (n >= MAX_MISSES) await recordClose(row, { closedAt: Date.now(), sellPrice: null, profit: null, exitType: 'unknown' });
      }
    } catch (err) {
      console.error(`[newsTrader] Ufuatiliaji wa ${id} umeshindwa:`, err.message);
    }
  }
}

// ── Hatua za mkono kwa trade ya habari iliyo wazi (dashboard) ─────────────────────────────────────
async function getOpenNewsRow(contractId) {
  const r = await db.query('SELECT * FROM fx_news_trades WHERE contractId = ? AND closedAt IS NULL', [String(contractId)]);
  const row = r.rows && r.rows[0];
  if (!row) throw new Error('Hii si trade ya habari iliyo wazi (huenda imeshafungwa).');
  return row;
}

/** Funga trade ya habari mara moja; matokeo yanarekodiwa kwa sababu "manual". */
async function closeNewsTrade(contractId) {
  const row = await getOpenNewsRow(contractId);
  const res = await closeContractWithPnL(String(contractId));
  await recordClose(row, { closedAt: Date.now(), sellPrice: res.sold_for, profit: res.profit, exitType: 'manual' });
  return { profit: Number.isFinite(Number(res.profit)) ? r2(res.profit) : null };
}

/** Badilisha SL/TP ya trade ya habari iliyo wazi (dola). SL chanya = hasara ya juu; hasi = faida iliyofungwa. */
async function updateNewsLimits(contractId, { stopLoss, takeProfit } = {}) {
  const row = await getOpenNewsRow(contractId);
  const result = await updateContractLimits(String(contractId), { stopLoss, takeProfit });
  const sets = [];
  const args = [];
  if (stopLoss !== undefined && stopLoss !== null && stopLoss !== '') { sets.push('slUsd = ?'); args.push(Number(stopLoss)); }
  if (takeProfit !== undefined && takeProfit !== null && takeProfit !== '') { sets.push('tpUsd = ?'); args.push(Number(takeProfit)); }
  if (sets.length) await db.query(`UPDATE fx_news_trades SET ${sets.join(', ')} WHERE contractId = ?`, [...args, String(contractId)]);
  pushDecision('info', `✏️ ${row.pair}: SL/TP imebadilishwa kwa mkono (SL ${stopLoss ?? '—'}, TP ${takeProfit ?? '—'})`);
  await notify(`✏️ *SL/TP ya news trade imebadilishwa (Dashboard)*\n${row.pair} ${row.direction}\n${stopLoss != null && stopLoss !== '' ? `SL mpya: $${stopLoss}\n` : ''}${takeProfit != null && takeProfit !== '' ? `TP mpya: $${takeProfit}\n` : ''}🆔 ${contractId}`);
  return result;
}

async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    if (!cfgLoaded) await loadConfig();
    lastTickAt = Date.now();
    const mode = await resolveMode();
    if (!mode) { lastBlocked = 'Akaunti ya Deriv haijulikani bado.'; return; }
    await trackOpenTrades(mode);          // trades zilizo wazi zinasimamiwa HATA ukizima News Trading
    if (!cfg.enabled) { lastBlocked = null; return; }
    await expirePending();
    await scanAndTrade(mode);
    await scanMomentum(mode);
  } catch (err) {
    console.error('[newsTrader] tick error:', err.message);
  } finally {
    ticking = false;
  }
}

async function start({ sock, notifyJid } = {}) {
  waSock = sock || waSock;
  ownerJid = notifyJid || ownerJid;
  if (timer || starting) return;
  starting = true;
  try {
    await db.initSchema();
    await loadConfig();
    const ids = await db.query('SELECT contractId FROM fx_news_trades', []);
    for (const row of ids.rows || []) newsContractIds.add(String(row.contractId));
    const ev = await db.query('SELECT eventKey FROM fx_news_events WHERE handledAt >= ?', [Date.now() - 7 * 86400000]);
    for (const row of ev.rows || []) handled.add(String(row.eventKey));
    const mk = await db.query(`SELECT DISTINCT eventKey FROM fx_news_trades WHERE eventTitles LIKE '[MOMENTUM]%' AND openedAt >= ?`, [Date.now() - 7 * 86400000]);
    for (const row of mk.rows || []) momentumKeys.add(String(row.eventKey));
  } catch (err) {
    console.error('[newsTrader] Imeshindwa kuanza kutoka DB:', err.message);
  }
  newsObserver.start().catch((e) => console.error('[newsObserver] imeshindwa kuanza:', e.message)); // kurekodi muda wa actual (hata News Trading ikiwa imezimwa)
  console.log(`[newsTrader] ✅ Imeanza — ${cfg.enabled ? 'IMEWASHWA' : 'imezimwa (washa kwenye dashboard)'}, tick kila sekunde ${Math.round(TICK_MS / 1000)}.`);
  timer = setInterval(() => { tick().catch((e) => console.error('[newsTrader] tick:', e.message)); }, TICK_MS);
  if (timer.unref) timer.unref();
  starting = false;
  // Bot imeanza (redeploy/restart) na News Trading iko tayari kutrade PESA HALISI — mjulishe owner mara moja kwa kila kuanza.
  setTimeout(async () => {
    try {
      const mode = await resolveMode();
      if (cfg.enabled && mode === 'real' && cfg.allowReal) {
        await notify(`🚨 *NEWS TRADING IKO TAYARI KUTRADE REAL*\n\nBot imeanza: News Trading *IMEWASHWA* kwenye akaunti ya ${modeLabel(mode)} na ruhusa ya REAL imewashwa.\n${configSummary(cfg)}`);
      }
    } catch (_) { /* si lazima */ }
  }, 20000).unref?.();
}

function stop() { if (timer) clearInterval(timer); timer = null; }

// ── Kwa dashboard ─────────────────────────────────────────────────────────────────────────────
async function getSummary(mode) {
  if (!mode) return null;
  const r = await db.query(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(CASE WHEN profit > 0 THEN 1 ELSE 0 END), 0) AS wins,
            COALESCE(SUM(CASE WHEN profit < 0 THEN 1 ELSE 0 END), 0) AS losses,
            COALESCE(SUM(profit), 0) AS net,
            COALESCE(SUM(costUsd), 0) AS cost,
            COALESCE(SUM(CASE WHEN costEst = 1 THEN 1 ELSE 0 END), 0) AS costEstN
       FROM fx_news_trades WHERE closedAt IS NOT NULL AND accountMode = ?`, [mode]);
  const x = (r.rows && r.rows[0]) || {};
  const wins = Number(x.wins) || 0;
  const losses = Number(x.losses) || 0;
  const net = r2(Number(x.net) || 0);
  const cost = r2(Number(x.cost) || 0);
  return {
    closed: Number(x.n) || 0, wins, losses,
    winRate: wins + losses ? r2((wins / (wins + losses)) * 100) : 0,
    net,
    today: r2(await dailyPnl(mode)),
    costTotal: cost,                 // jumla ya gharama za kuingia (commission)
    costEstimated: Number(x.costEstN) > 0, // kuna trades ambazo gharama ni makadirio
    grossBeforeCost: r2(net + cost), // P/L ikiwa gharama zisingekuwepo (takriban)
  };
}

/** Takwimu za lag ya feed (matukio ambayo bot iliyaona BILA actual kisha actual ikatoka = lag halisi) + idadi ya yaliyorukwa. */
async function getLagStats() {
  const r = await db.query('SELECT lagSec FROM fx_news_events WHERE lagSec IS NOT NULL AND lagExact = 1 ORDER BY handledAt DESC LIMIT 50', []);
  const arr = (r.rows || []).map((x) => Number(x.lagSec)).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  const out = { count: arr.length, avgSec: null, medianSec: null, maxSec: null, noActual: 0, lateLag: 0, lateMove: 0 };
  if (arr.length) {
    out.avgSec = Math.round(arr.reduce((a, b) => a + b, 0) / arr.length);
    out.medianSec = arr[Math.floor(arr.length / 2)];
    out.maxSec = arr[arr.length - 1];
  }
  const c = await db.query(
    "SELECT outcome, COUNT(*) AS n FROM fx_news_events WHERE handledAt >= ? AND outcome IN ('no_actual','late_lag','late_move') GROUP BY outcome",
    [Date.now() - 7 * 86400000]
  );
  for (const row of c.rows || []) {
    if (row.outcome === 'no_actual') out.noActual = Number(row.n) || 0;
    if (row.outcome === 'late_lag') out.lateLag = Number(row.n) || 0;
    if (row.outcome === 'late_move') out.lateMove = Number(row.n) || 0;
  }
  return out;
}

async function getStatus() {
  if (!cfgLoaded) await loadConfig();
  await db.initSchema();
  const mode = getAccountMode() || (await resolveMode());
  const now = Date.now();

  // Matukio: yanayokuja (masaa 48) + yaliyopita (masaa 24) — kila moja na actual, muda wa actual kupatikana,
  // uamuzi wa bot na trade (kama ipo). UI inayaonyesha kama mistari inayofunguka (tap).
  let upcoming = [];
  let recent = [];
  try {
    const view = await economicCalendar.getWeekView(CURRENCIES);
    const impacts = cfg.includeMedium ? ['high', 'medium'] : ['high'];
    const inRange = (view.events || [])
      .filter((e) => impacts.includes(String(e.impact).toLowerCase()))
      .map((e) => ({ e, t: new Date(e.date).getTime() }))
      .filter((x) => Number.isFinite(x.t) && x.t >= now - 24 * 3600000 && x.t <= now + 48 * 3600000);
    const attached = await newsObserver.attach(inRange.map((x) => x.e));
    const keys = [...new Set(inRange.map((x) => `${x.e.country}|${new Date(x.t).toISOString().slice(0, 16)}`))];
    const outcomes = new Map();
    const tradeByKey = new Map();
    if (keys.length) {
      const ph = keys.map(() => '?').join(',');
      for (const row of (await db.query(`SELECT eventKey, outcome, detail FROM fx_news_events WHERE eventKey IN (${ph})`, keys)).rows || []) outcomes.set(String(row.eventKey), row);
      for (const row of (await db.query(`SELECT eventKey, pair, direction, profit, closedAt FROM fx_news_trades WHERE eventKey IN (${ph}) ORDER BY openedAt DESC`, keys)).rows || []) {
        if (!tradeByKey.has(String(row.eventKey))) tradeByKey.set(String(row.eventKey), row);
      }
    }
    const rows = inRange.map(({ e, t }, i) => {
      const ev = attached[i] || e;
      const gk = `${e.country}|${new Date(t).toISOString().slice(0, 16)}`;
      const bull = pairDirection(e.country, true);
      const fNum = economicCalendar.parseNumeric(ev.forecast);
      const aNum = economicCalendar.parseNumeric(ev.actual);
      let deviationPct = null;
      let signal = null;
      if (fNum != null && aNum != null) {
        deviationPct = r2((Math.abs(aNum - fNum) / Math.max(Math.abs(fNum), 0.1)) * 100);
        const sc = scoreEvents([ev], cfg.minSurprisePct);
        signal = sc.net > 0 ? 'bullish' : sc.net < 0 ? 'bearish' : 'neutral';
      }
      const oc = outcomes.get(gk);
      const tr = tradeByKey.get(gk);
      const lg = lagSeen.get(gk) || null;
      return {
        key: gk, title: e.title, currency: e.country, impact: e.impact, date: e.date, minutesFromNow: Math.round((t - now) / 60000),
        forecast: ev.forecast ?? null, previous: ev.previous ?? null, actual: ev.actual ?? null, actualSource: ev.actualSource || null,
        obs: ev.obs || null, lagSec: lg ? lg.lagSec : null, lagExact: lg ? lg.exact : null,
        pair: bull ? bull.pair : null, ifBeat: bull ? bull.direction : null, // direction ikiwa currency itaimarika
        numeric: fNum != null, deviationPct, signal,
        outcome: oc ? { code: oc.outcome, text: oc.detail } : null,
        trade: tr ? { pair: tr.pair, direction: tr.direction, profit: tr.profit == null ? null : Number(tr.profit), closed: tr.closedAt != null } : null,
        t,
      };
    });
    upcoming = rows.filter((x) => x.t > now).sort((a, b) => a.t - b.t).slice(0, 14);
    recent = rows.filter((x) => x.t <= now).sort((a, b) => b.t - a.t).slice(0, 25);
  } catch (_) { /* calendar haipatikani */ }

  const open = mode
    ? (await db.query('SELECT contractId, pair, direction, stake, slUsd, tpUsd, openedAt, maxHoldMin, currency FROM fx_news_trades WHERE closedAt IS NULL AND accountMode = ? ORDER BY openedAt DESC', [mode])).rows
    : [];
  return {
    config: cfg,
    mode,
    running: !!timer,
    lastTickAt,
    blocked: lastBlocked,
    momentumBlocked,
    open,
    summary: await getSummary(mode),
    lag: await getLagStats(),
    coverage: newsObserver.getCoverage(), // matukio yaliyokwisha toka yenye actual vs yasiyo nayo (kutambua kama feed haitoi actual)
    upcoming,
    recent,
    decisions: decisions.slice(0, 25),
    limits: { minStake: MIN_STAKE_USD, maxStake: MAX_STAKE_USD, multipliers: ALLOWED_MULTIPLIERS },
  };
}

async function getHistory(limit = 100) {
  await db.initSchema();
  const mode = getAccountMode() || (await resolveMode());
  if (!mode) return [];
  const n = Math.max(1, Math.min(Number(limit) || 100, 500));
  const r = await db.query(
    `SELECT contractId, currency, eventTitles, pair, direction, stake, surprisePct, openedAt, closedAt, profit, exitType,
            lagSec, lagExact, entryMovePct, costUsd, costEst
       FROM fx_news_trades WHERE closedAt IS NOT NULL AND accountMode = ? ORDER BY closedAt DESC LIMIT ?`,
    [mode, n]
  );
  return r.rows;
}

// Futa historia ya News Trading (zilizofungwa tu). scope: 'demo' | 'real' | 'all'.
function clearWhere(scope) {
  if (scope === 'demo' || scope === 'real') return { where: 'closedAt IS NOT NULL AND accountMode = ?', params: [scope], label: 'News trades za ' + scope.toUpperCase() };
  if (scope === 'all') return { where: 'closedAt IS NOT NULL', params: [], label: 'News trades ZOTE (demo + real)' };
  return null;
}

async function previewClear(scope) {
  const f = clearWhere(scope);
  if (!f) return { ok: false, error: 'scope lazima iwe demo, real au all.' };
  await db.initSchema();
  const r = await db.query(
    `SELECT COUNT(*) AS n,
            COALESCE(SUM(CASE WHEN profit > 0 THEN 1 ELSE 0 END), 0) AS wins,
            COALESCE(SUM(CASE WHEN profit < 0 THEN 1 ELSE 0 END), 0) AS losses,
            COALESCE(SUM(profit), 0) AS net
       FROM fx_news_trades WHERE ${f.where}`, f.params);
  const x = (r.rows && r.rows[0]) || {};
  return { ok: true, scope, label: f.label, count: Number(x.n) || 0, wins: Number(x.wins) || 0, losses: Number(x.losses) || 0, net: r2(Number(x.net) || 0) };
}

async function clearHistory(scope) {
  const pv = await previewClear(scope);
  if (!pv.ok) return pv;
  const f = clearWhere(scope);
  const r = await db.query(`DELETE FROM fx_news_trades WHERE ${f.where}`, f.params);
  const deleted = Number(r.rowsAffected);
  return { ...pv, deleted: Number.isFinite(deleted) ? deleted : pv.count };
}

module.exports = {
  start,
  stop,
  tick,
  isNewsContract,
  getConfig: async () => { if (!cfgLoaded) await loadConfig(); return cfg; },
  setConfig,
  getStatus,
  closeNewsTrade,
  updateNewsLimits,
  getHistory,
  previewClear,
  clearHistory,
  CURRENCY_PAIR,
  // Kwa majaribio
  _evaluateGroup: evaluateGroup,
  _buildGroups: buildGroups,
  _pairDirection: pairDirection,
  _priceMoveSince: priceMoveSince,
  _getLagStats: getLagStats,
};
