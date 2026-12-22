'use strict';
// utils/sahihiCron.js — kipiga-cron kinachoendeshwa NDANI ya bot (ambayo iko hewani masaa yote).
// Inapiga cron_tick.php?k=TOKEN kila dakika 1 ili arifa za familia zitumwe zenyewe.
// Inapita ulinzi wa roboti wa hosting ya bure (InfinityFree/kesug.com) ambao cron-job.org haiwezi kuupita:
// ukurasa wa "JavaScript" unatatuliwa hapa hapa (AES), kisha ombi linarudiwa na cookie sahihi.
//
// Matumizi: weka mstari huu MARA MOJA kwenye faili kuu ya bot (index.js) baada ya bot kuanza:
//     require('./utils/sahihiCron').start();      (tayari imewekwa kwenye index.js)
// Kujaribu mara moja bila bot:   SAHIHI_CRON_URL="https://SITE/cron_tick.php?k=TOKEN" node utils/sahihiCron.js
// Inatumia fetch ya Node 18+, au node-fetch (iliyopo kwenye bot) kwa Node ya zamani.

const crypto = require('crypto');
const fetchFn = typeof fetch === 'function' ? fetch : require('node-fetch');   // Node 18+ ina fetch; vinginevyo tumia node-fetch (bot tayari inayo)

// URL kamili ya cron kutoka chini ya ukurasa wa cron_tick.php (ile yenye ?k=...). Inaweza pia kuwekwa kwa mazingira: SAHIHI_CRON_URL
const CRON_URL = process.env.SAHIHI_CRON_URL || 'https://rusimbamangafamily.kesug.com/cron_tick.php?k=https://rusimbamangafamily.kesug.com/cron_tick.php?k=9d70a0726ddaf379f5bb3ea154defb5d';
const EVERY_MS = 60 * 1000;

const CHALLENGE = /a=toNumbers\("([0-9a-f]+)"\)\s*,\s*b=toNumbers\("([0-9a-f]+)"\)\s*,\s*c=toNumbers\("([0-9a-f]+)"\)/i;
let cookie = null;      // thamani ya __test (inadumu muda mrefu; tunaitumia tena)
let busy = false;
let lastLine = '';

function solve(html) {  // AES-128-CBC bila padding, matokeo kwa hex = thamani ya cookie __test
    const m = CHALLENGE.exec(html);
    if (!m) return null;
    const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(m[1], 'hex'), Buffer.from(m[2], 'hex'));
    d.setAutoPadding(false);
    return Buffer.concat([d.update(Buffer.from(m[3], 'hex')), d.final()]).toString('hex');
}

async function get(url, ck) {
    const u = url + (url.includes('?') ? '&' : '?') + 'i=1';
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 70000);
    try {
        const res = await fetchFn(u, {
            headers: { 'User-Agent': 'SahihiCron/1.0', ...(ck ? { Cookie: '__test=' + ck } : {}) },
            signal: ac.signal,
        });
        return { status: res.status, text: await res.text() };
    } finally { clearTimeout(timer); }
}

async function pingOnce(url = CRON_URL) {
    let r = await get(url, cookie);
    if (CHALLENGE.test(r.text)) {                      // ukurasa wa ulinzi: tatua kisha jaribu tena
        cookie = solve(r.text);
        if (!cookie) throw new Error('Imeshindwa kutatua ukurasa wa ulinzi wa hosting');
        r = await get(url, cookie);
    }
    let j = null;
    try { j = JSON.parse(r.text); } catch (e) { /* si JSON */ }
    if (!j) throw new Error('Jibu si JSON (HTTP ' + r.status + '): ' + r.text.slice(0, 140).replace(/\s+/g, ' '));
    return j;
}

async function tick() {
    if (busy) return;
    busy = true;
    try {
        const j = await pingOnce();
        const line = 'ran=' + j.ran + (j.send ? ' sent=' + j.send.sent + ' pending=' + j.send.pending + (j.send.note ? ' (' + j.send.note + ')' : '') : '');
        if (line !== lastLine || (j.send && j.send.sent)) console.log('[sahihiCron] ' + line);   // usijaze logi: andika tu mabadiliko au kuna kilichotumwa
        lastLine = line;
    } catch (e) {
        cookie = null;
        const line = 'KOSA: ' + e.message;
        if (line !== lastLine) console.error('[sahihiCron] ' + line);
        lastLine = line;
    } finally { busy = false; }
}

function start() {
    if (/WEKA_TOKEN_HAPA/.test(CRON_URL)) { console.error('[sahihiCron] Weka URL ya cron (SAHIHI_CRON_URL au CRON_URL ndani ya faili hili).'); return; }
    console.log('[sahihiCron] imeanza: kila dakika 1');
    setTimeout(tick, 5000);
    setInterval(tick, EVERY_MS);
}

module.exports = { start, pingOnce, solve };

if (require.main === module) {   // node utils/sahihiCron.js  → jaribio la mara moja
    pingOnce().then(j => { console.log('SAWA:', JSON.stringify(j).slice(0, 400)); }).catch(e => { console.error('KOSA:', e.message); process.exit(1); });
}
