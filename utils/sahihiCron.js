'use strict';
// utils/sahihiCron.js — kipiga-cron kinachoendeshwa NDANI ya bot (ambayo iko hewani masaa yote).
//  1) Inapiga cron_tick.php?k=TOKEN kila dakika 1 ili arifa za familia zitumwe zenyewe.
//  2) Inatuma ujumbe wa GROUP la WhatsApp (kuzaliwa/kumbukizi) ulioandaliwa na site: inauchukua (act=gpull), inautuma kwa
//     sock.sendMessage, kisha inathibitisha (act=gack).
//  3) Inaripoti orodha ya groups za bot kwa site kila dakika 30 (act=glist) ili uchague group kwenye dashboard.
// Inapita ulinzi wa roboti wa hosting ya bure (InfinityFree/kesug.com) ambao cron-job.org haiwezi kuupita:
// ukurasa wa "JavaScript" unatatuliwa hapa hapa (AES), kisha ombi linarudiwa na cookie sahihi.
//
// Matumizi: mstari huu tayari upo kwenye index.js:   require('./utils/sahihiCron').start();
// Kujaribu mara moja bila bot:   node utils/sahihiCron.js
// Inatumia fetch ya Node 18+, au node-fetch (iliyopo kwenye bot) kwa Node ya zamani.

const crypto = require('crypto');
const fetchFn = typeof fetch === 'function' ? fetch : require('node-fetch');

// URL kamili ya cron kutoka chini ya ukurasa wa cron_tick.php (ile yenye ?k=...). Inaweza pia kuwekwa kwa mazingira: SAHIHI_CRON_URL
const CRON_URL = process.env.SAHIHI_CRON_URL || 'https://rusimbamangafamily.kesug.com/cron_tick.php?k=9d70a0726ddaf379f5bb3ea154defb5d';
const EVERY_MS = 60 * 1000;
const GROUPS_EVERY_MS = 30 * 60 * 1000;

const CHALLENGE = /a=toNumbers\("([0-9a-f]+)"\)\s*,\s*b=toNumbers\("([0-9a-f]+)"\)\s*,\s*c=toNumbers\("([0-9a-f]+)"\)/i;
let cookie = null;      // thamani ya __test (inadumu muda mrefu; tunaitumia tena)
let busy = false;
let lastLine = '';
let lastGroupsAt = 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function solve(html) {  // AES-128-CBC bila padding, matokeo kwa hex = thamani ya cookie __test
    const m = CHALLENGE.exec(html);
    if (!m) return null;
    const d = crypto.createDecipheriv('aes-128-cbc', Buffer.from(m[1], 'hex'), Buffer.from(m[2], 'hex'));
    d.setAutoPadding(false);
    return Buffer.concat([d.update(Buffer.from(m[3], 'hex')), d.final()]).toString('hex');
}

async function rawRequest(url, ck, opts = {}) {
    const u = url + (url.includes('?') ? '&' : '?') + 'i=1';
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 70000);
    try {
        const headers = { 'User-Agent': 'SahihiCron/1.0', ...(ck ? { Cookie: '__test=' + ck } : {}) };
        if (opts.body) headers['Content-Type'] = 'application/json';
        const res = await fetchFn(u, { method: opts.method || 'GET', headers, body: opts.body, signal: ac.signal });
        return { status: res.status, text: await res.text() };
    } finally { clearTimeout(timer); }
}

// Ombi lolote kwa site: likikutana na ukurasa wa ulinzi, linatatua na kurudia.
async function call(url, opts = {}, log = () => {}) {
    log('Ombi', opts.method || 'GET', cookie ? '(na cookie iliyohifadhiwa)' : '(bila cookie)');
    let r = await rawRequest(url, cookie, opts);
    log('Jibu: HTTP', r.status, '| urefu', r.text.length);
    if (CHALLENGE.test(r.text)) {
        log('Ukurasa wa ulinzi umetambuliwa — inatatua...');
        cookie = solve(r.text);
        if (!cookie) throw new Error('Imeshindwa kutatua ukurasa wa ulinzi wa hosting');
        log('Cookie __test =', cookie);
        r = await rawRequest(url, cookie, opts);
        log('Jibu (na cookie): HTTP', r.status, '| urefu', r.text.length);
    }
    return r;
}

const show = (t) => String(t).replace(/\s+/g, ' ').slice(0, 300);
async function pingOnce(url = CRON_URL, debug = false) {
    const log = (...a) => { if (debug) console.log('  ›', ...a); };
    const r = await call(url, {}, log);
    let j = null;
    try { j = JSON.parse(r.text); } catch (e) { /* si JSON */ }
    if (!j) { log('Mwanzo wa jibu:', show(r.text)); throw new Error('Jibu si JSON (HTTP ' + r.status + '): ' + r.text.slice(0, 140).replace(/\s+/g, ' ')); }
    return j;
}

// ── Group: kuchukua na kutuma ujumbe ulioandaliwa na site ──
const liveSock = () => (global.currentSock && global.currentSock.user ? global.currentSock : null);

async function pullGroupMessages() {
    const s = liveSock(); if (!s) return 0;
    const r = await call(CRON_URL + '&act=gpull');
    let j = null; try { j = JSON.parse(r.text); } catch (e) { return 0; }
    if (!j || !j.ok || !Array.isArray(j.items) || !j.items.length) return 0;
    let sent = 0;
    for (const it of j.items) {
        let ok = '1', note = '';
        try {
            await s.sendMessage(it.jid, { text: it.text });
            sent++; console.log('[sahihiCron] ujumbe umetumwa kwenye group ' + it.jid);
        } catch (e) {
            ok = '0'; note = String((e && e.message) || 'kosa').slice(0, 120);
            console.error('[sahihiCron] kutuma kwenye group kumeshindwa (' + it.jid + '): ' + note);
        }
        try { await call(CRON_URL + '&act=gack&id=' + encodeURIComponent(it.id) + '&ok=' + ok + '&note=' + encodeURIComponent(note)); } catch (e) { /* itarudiwa baadaye */ }
        await sleep(3000 + Math.floor(Math.random() * 3000));
    }
    return sent;
}

async function pushGroups(force = false) {
    const s = liveSock(); if (!s) return;
    if (!force && Date.now() - lastGroupsAt < GROUPS_EVERY_MS) return;
    lastGroupsAt = Date.now();
    const all = await s.groupFetchAllParticipating();
    const groups = Object.values(all || {}).map((g) => ({ id: g.id, subject: g.subject || '', size: Array.isArray(g.participants) ? g.participants.length : 0 }));
    if (!groups.length) return;
    const r = await call(CRON_URL + '&act=glist', { method: 'POST', body: JSON.stringify({ groups }) });
    let j = null; try { j = JSON.parse(r.text); } catch (e) { /* si JSON */ }
    if (j && j.ok) console.log('[sahihiCron] groups ' + (j.saved || 0) + ' zimeripotiwa kwa site (chagua kwenye dashboard)');
}

async function tick() {
    if (busy) return;
    busy = true;
    try {
        const j = await pingOnce();
        const line = 'ran=' + j.ran + (j.send ? ' sent=' + j.send.sent + ' pending=' + j.send.pending + (j.send.note ? ' (' + j.send.note + ')' : '') : '');
        if (line !== lastLine || (j.send && j.send.sent)) console.log('[sahihiCron] ' + line);   // usijaze logi: andika tu mabadiliko au kuna kilichotumwa
        lastLine = line;
        try { await pushGroups(); } catch (e) { console.error('[sahihiCron] groups: ' + e.message); }
        try { await pullGroupMessages(); } catch (e) { console.error('[sahihiCron] ujumbe wa group: ' + e.message); }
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

module.exports = { start, pingOnce, solve, pullGroupMessages, pushGroups };

if (require.main === module) {   // node utils/sahihiCron.js  → jaribio la mara moja
    console.log('URL:', CRON_URL.replace(/k=[0-9a-f]{6}[0-9a-f]*/i, (m) => m.slice(0, 8) + '…'));
    pingOnce(CRON_URL, true).then((j) => { console.log('SAWA:', JSON.stringify(j).slice(0, 400)); }).catch((e) => { console.error('KOSA:', e.message); process.exit(1); });
}
