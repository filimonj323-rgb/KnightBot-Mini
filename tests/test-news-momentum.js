const assert = require('assert');
const m = require(process.argv[2] + '/utils/newsMomentum.js');
// pairsFor
assert.ok(m.pairsFor('USD').every((p) => p.includes('USD')) && m.pairsFor('USD').length === 7);
assert.ok(m.pairsFor('EUR', 8).includes('EURUSD') && m.pairsFor('EUR', 8)[0] === 'EURUSD');
// strengthOf: EURUSD +0.1% → EUR +0.1, USD -0.1
assert.strictEqual(m.strengthOf('EURUSD', 'EUR', 0.1), 0.1);
assert.strictEqual(m.strengthOf('EURUSD', 'USD', 0.1), -0.1);
const opts = { minPct: 0.03, maxPct: 0.12 };
// USD inaimarika: EURUSD, GBPUSD, AUDUSD zinashuka; USDJPY, USDCAD zinapanda
let d = m.detectMomentum({ currency: 'USD', ...opts, moves: [
  { pair: 'EURUSD', pct: -0.06 }, { pair: 'GBPUSD', pct: -0.07 }, { pair: 'AUDUSD', pct: -0.05 }, { pair: 'USDJPY', pct: 0.06 }, { pair: 'USDCAD', pct: 0.05 }] });
assert.strictEqual(d.state, 'signal'); assert.strictEqual(d.bullish, true);
// kelele
assert.strictEqual(m.detectMomentum({ currency: 'USD', ...opts, moves: [{ pair: 'EURUSD', pct: -0.005 }, { pair: 'USDJPY', pct: 0.01 }] }).state, 'none');
// mchanganyiko (hazikubaliani)
d = m.detectMomentum({ currency: 'USD', ...opts, moves: [{ pair: 'EURUSD', pct: -0.2 }, { pair: 'GBPUSD', pct: 0.05 }, { pair: 'USDJPY', pct: -0.1 }, { pair: 'AUDUSD', pct: 0.04 }] });
assert.ok(['mixed', 'none'].includes(d.state), d.state);
// umeshaenda mbali
d = m.detectMomentum({ currency: 'EUR', ...opts, moves: [{ pair: 'EURUSD', pct: 0.3 }, { pair: 'EURGBP', pct: 0.25 }] });
assert.strictEqual(d.state, 'too_far'); assert.strictEqual(d.bullish, true);
// jozi moja inatosha (EUR inaposhuka)
d = m.detectMomentum({ currency: 'EUR', ...opts, moves: [{ pair: 'EURUSD', pct: -0.05 }] });
assert.strictEqual(d.state, 'signal'); assert.strictEqual(d.bullish, false);
assert.strictEqual(m.detectMomentum({ currency: 'EUR', ...opts, moves: [] }).state, 'nodata');
// pctMove
const now = Date.parse('2026-12-05T10:00:30Z');
const mk = (min, o, c) => ({ datetime: `2026-12-05 10:${String(min).padStart(2, '0')}:00`, open: o, close: c });
const candles = [mk(55, 1.1, 1.1), mk(56, 1.1, 1.1), mk(57, 1.1, 1.1), mk(58, 1.1, 1.1005), mk(59, 1.1005, 1.1010), mk(0, 1.1010, 1.1022)].map((c, i) => c);
candles[5].datetime = '2026-12-05 10:00:00';
const pct = m.pctMove(candles, now, 4);
assert.ok(Math.abs(pct - 0.2) < 0.001, pct); // dirisha la dk 4: kuanzia 09:56 open 1.1 → close 1.1022 = +0.2%
assert.strictEqual(m.pctMove(candles, now + 10 * 60000, 4), null); // candles za zamani → null
console.log('OK — newsMomentum: pairsFor, strengthOf, detect (signal/none/mixed/too_far/nodata), pctMove');
