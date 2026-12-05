/**
 * newsMomentum.js — mantiki safi (bila DB/mtandao) ya kugundua MWENDO wa bei kwenye jozi zenye currency ya habari,
 * KABLA actual haijajulikana (dakika ~5 kabla ya release hadi actual ionekane).
 *
 * WAZO: soko mara nyingi linaanza kusogea kabla/wakati wa release (na actual kwenye feed huchelewa). Badala ya kusubiri
 * actual, tunapima "nguvu ya currency" kutoka jozi zote zinazoihusisha:
 *   - jozi ambapo currency ni BASE (EURUSD kwa EUR): bei ikipanda → currency inaimarika (+%)
 *   - jozi ambapo currency ni QUOTE (EURUSD kwa USD): bei ikipanda → currency inadhoofika (−%)
 * Wastani wa nguvu hiyo + makubaliano ya jozi nyingi = ishara ya mwelekeo wa currency.
 *
 * Mwendo mdogo mno (kelele) → hakuna ishara. Mwendo mkubwa mno (> maxPct) → "umeshaenda mbali", tunaruka (kuingia
 * kwa kuchelewa ndiko tunakotaka kuepuka).
 */

// Jozi tunazopima. Majors zinapewa kipaumbele (zinatumika kwanza ikiwa tunapunguza idadi ya maombi ya candles).
const MAJORS = ['EURUSD', 'GBPUSD', 'USDJPY', 'AUDUSD', 'USDCAD', 'USDCHF', 'NZDUSD'];
const CROSSES = ['EURGBP', 'EURJPY', 'GBPJPY', 'AUDJPY', 'EURAUD', 'EURCAD', 'EURCHF', 'GBPAUD', 'GBPCAD', 'GBPCHF',
  'AUDCAD', 'AUDNZD', 'CADJPY', 'CHFJPY', 'NZDJPY'];

/** Jozi zenye currency husika (majors kwanza), kiwango cha juu `max`. */
function pairsFor(currency, max = 8) {
  const c = String(currency || '').toUpperCase();
  const all = [...MAJORS, ...CROSSES].filter((p) => p.includes(c));
  return all.slice(0, Math.max(1, max));
}

/** Mchango wa jozi kwa nguvu ya currency: base → +pct, quote → −pct. */
function strengthOf(pair, currency, pct) {
  const isBase = String(pair).slice(0, 3) === String(currency).toUpperCase();
  return isBase ? Number(pct) : -Number(pct);
}

const round = (n, d = 4) => Math.round(Number(n) * 10 ** d) / 10 ** d;

/**
 * @param {{currency:string, moves:Array<{pair:string,pct:number}>, minPct:number, maxPct:number, minAgree?:number}} p
 *   moves[].pct = mabadiliko ya bei % ya jozi hiyo kwenye dirisha la kupima (+ = bei imepanda)
 * @returns {{state:'signal'|'none'|'mixed'|'too_far'|'nodata', bullish?:boolean, mean:number, agree:number, n:number, detail:string}}
 *   - nodata: hakuna jozi yenye data
 *   - none:   mwendo mdogo kuliko minPct (kelele)
 *   - mixed:  jozi hazikubaliani (makubaliano chini ya minAgree)
 *   - too_far: |mean| > maxPct (mwendo umeshaenda mbali)
 *   - signal: mwelekeo wazi (bullish = currency inaimarika)
 */
function detectMomentum({ currency, moves, minPct, maxPct, minAgree = 0.7 }) {
  const valid = (moves || []).filter((m) => m && Number.isFinite(Number(m.pct)));
  if (!valid.length) return { state: 'nodata', mean: 0, agree: 0, n: 0, detail: 'hakuna data ya bei' };
  const s = valid.map((m) => strengthOf(m.pair, currency, m.pct));
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const absMean = Math.abs(mean);
  const base = { mean: round(mean), n: s.length };
  const summary = valid.map((m, i) => `${m.pair} ${m.pct >= 0 ? '+' : ''}${round(m.pct, 3)}% (${s[i] >= 0 ? '↑' : '↓'}${currency})`).join(', ');

  if (absMean < minPct) return { state: 'none', ...base, agree: 0, detail: `mwendo mdogo (${round(absMean, 3)}% < ${minPct}%) — ${summary}` };

  const sign = mean > 0 ? 1 : -1;
  const agreeN = s.filter((x) => Math.sign(x) === sign).length;
  const agree = agreeN / s.length;
  if (s.length >= 2 && agree < minAgree) {
    return { state: 'mixed', ...base, agree: round(agree, 2), detail: `jozi hazikubaliani (${agreeN}/${s.length}) — ${summary}` };
  }
  if (absMean > maxPct) {
    return { state: 'too_far', ...base, agree: round(agree, 2), bullish: mean > 0, detail: `mwendo umeshaenda mbali (${round(absMean, 3)}% > ${maxPct}%) — ${summary}` };
  }
  return { state: 'signal', bullish: mean > 0, ...base, agree: round(agree, 2), detail: `${currency} ${mean > 0 ? 'inaimarika' : 'inadhoofika'} ${round(absMean, 3)}% (jozi ${agreeN}/${s.length} zinakubali) — ${summary}` };
}

/**
 * Mabadiliko ya bei % kwenye dirisha la dakika `lookbackMin` kutoka candles za dakika 1 (`datetime` UTC, `open`, `close`).
 * @returns {number|null}
 */
function pctMove(candles, nowMs, lookbackMin) {
  if (!Array.isArray(candles) || candles.length < 2) return null;
  const at = (c) => Date.parse(String(c.datetime).replace(' ', 'T') + 'Z');
  const startMs = Math.floor((nowMs - lookbackMin * 60000) / 60000) * 60000;
  const first = candles.find((c) => at(c) >= startMs);
  const last = candles[candles.length - 1];
  if (!first || !last) return null;
  if (nowMs - at(last) > 3 * 60000) return null;            // candles za zamani (soko limefungwa / data imechelewa)
  const p0 = Number(first.open);
  const p1 = Number(last.close);
  if (!(p0 > 0) || !(p1 > 0)) return null;
  return ((p1 - p0) / p0) * 100;
}

module.exports = { pairsFor, strengthOf, detectMomentum, pctMove, MAJORS, CROSSES };
