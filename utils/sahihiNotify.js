'use strict';
// Arifa za WhatsApp kutoka mfumo wa Sahihi (PHP, hosting tofauti) → bot.
// Usalama: HMAC-SHA256 ya `${timestamp}.${rawBody}` kwa SAHIHI_NOTIFY_SECRET + dirisha la muda.
const crypto = require('crypto');

const WINDOW_MS = 5 * 60 * 1000;
const PER_PHONE_MS = 20 * 1000;      // arifa 1 kwa namba kila sekunde 20
const GLOBAL_PER_MIN = 60;           // jumla ya arifa kwa dakika
const REF_TTL_MS = 24 * 3600 * 1000; // dedupe ya ref

const seenRefs = new Map();
const lastByPhone = new Map();
let globalHits = [];

function secret() { return process.env.SAHIHI_NOTIFY_SECRET || ''; }

function sign(ts, rawBody, sec = secret()) {
  return crypto.createHmac('sha256', sec).update(`${ts}.${rawBody}`).digest('hex');
}

function verify(rawBody, headers, now = Date.now()) {
  const sec = secret();
  if (!sec || sec.length < 16) return { ok: false, code: 503, error: 'SAHIHI_NOTIFY_SECRET haijawekwa (angalau herufi 16).' };
  const ts = String(headers['x-notify-timestamp'] || '');
  const sig = String(headers['x-notify-signature'] || '');
  if (!/^\d{10,13}$/.test(ts) || !/^[0-9a-f]{64}$/i.test(sig)) return { ok: false, code: 401, error: 'Saini haipo.' };
  const tsMs = ts.length <= 10 ? Number(ts) * 1000 : Number(ts);
  if (Math.abs(now - tsMs) > WINDOW_MS) return { ok: false, code: 401, error: 'Muda umepita.' };
  const a = Buffer.from(sign(ts, rawBody, sec), 'hex');
  const b = Buffer.from(sig.toLowerCase(), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, code: 401, error: 'Saini si sahihi.' };
  return { ok: true };
}

// 0712345678 | 712345678 | +255712345678 | 255712345678 → 255712345678
function normalizePhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0') && d.length === 10) d = '255' + d.slice(1);
  else if (d.length === 9 && /^[67]/.test(d)) d = '255' + d;
  return /^255[67]\d{8}$/.test(d) ? d : null;
}

function clean(s, n = 80) {
  return String(s == null ? '' : s).replace(/[\r\n\t*_~`]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
}

const EVENTS = ['pdf.downloaded', 'topup.success', 'topup.failed', 'bonus.admin', 'bonus.welcome', 'pdf.ready', 'pdf.paid', 'family.birthday', 'family.memorial'];
const MAX_FILE = 10 * 1024 * 1024;   // PDF isizidi MB 10
const FILE_TIMEOUT_MS = 20000;
const tsh = (n) => 'Tsh ' + Number(n).toLocaleString('en-US');
const hasNum = (v) => v != null && v !== '' && Number.isFinite(Number(v));

function buildText(b) {
  const L = [];
  const bal = () => { if (hasNum(b.balance)) L.push(`💰 Salio lako sasa: *${tsh(b.balance)}*`); };
  switch (b.event) {
    case 'topup.success':
      L.push('🎉 *Malipo yamepokelewa!*', '');
      if (hasNum(b.amount)) L.push(`✅ Umeongeza: *${tsh(b.amount)}*`);
      bal();
      if (hasNum(b.downloads_left)) L.push(`📥 Unaweza kupakua PDF *${b.downloads_left}* bila kikomo cha muda`);
      L.push('', 'Asante kwa kuamini Sahihi 🙏 Pakua sasa bila watermark!');
      break;
    case 'topup.failed':
      L.push('⚠️ *Malipo hayakukamilika*', '');
      if (hasNum(b.amount)) L.push(`Ombi la ${tsh(b.amount)} halikufanikiwa. Hakuna kiasi kilichokatwa kwenye salio lako la Sahihi.`);
      L.push('', 'Jaribu tena:', '• Hakikisha una salio la kutosha kwenye simu', '• Thibitisha kwa PIN ukiombwa', '• Ukikatwa pesa lakini salio halijaongezeka, tuandikie na utapata msaada.');
      break;
    case 'bonus.welcome': { // arifa ya kukaribisha + link; PHP inasubiri jibu la `sent` ndipo itoe bonus
      L.push('🎁 *Karibu Sahihi!*', '');
      L.push(`✅ Zawadi yako ya *${tsh(hasNum(b.amount) ? b.amount : 2000)}* imeingia kwenye salio lako.`);
      L.push(`⏳ Itumie ndani ya *${(()=>{const h=hasNum(b.hours)?Number(b.hours):168;return h>=48?'siku '+Math.round(h/24):'saa '+h;})()}* — ikipita, inaisha.`);
      L.push('', 'Weka sahihi kwenye PDF, hariri picha na tengeneza passport photo kwa urahisi.');
      const link = String(b.link || '').trim();
      if (/^https:\/\/[^\s]{4,200}$/.test(link)) L.push('', '👉 Anza hapa:', link);
      break;
    }
    case 'pdf.ready': { // PDF ya template imetengenezwa; link ya kupakua/kulipia (inabaki wazi kwa siku chache)
      const priced = hasNum(b.price) && Number(b.price) > 0;
      L.push('📄 *PDF yako iko tayari!*', '');
      if (b.title) L.push(`📝 ${clean(b.title, 100)}`);
      if (priced) L.push(`💳 Gharama ya kupakua: *${tsh(b.price)}*`);
      else L.push('🆓 Kupakua ni bure.');
      if (!b.attached) { /* hakuna PDF iliyoambatishwa: link tu */ }
      else if (priced && b.file_kind === 'watermarked') L.push('🔖 PDF iliyoambatishwa ni nakala ya majaribio yenye alama ya maji. Ukishalipa, utatumiwa PDF safi hapa hapa.');
      else if (b.file_kind === 'clean') L.push('📎 PDF yako imeambatishwa.');
      const days = hasNum(b.days) ? Math.round(Number(b.days)) : 7;
      L.push(`⏳ Link inafanya kazi kwa siku *${days}*.`);
      const lnk = String(b.link || '').trim();
      if (/^https:\/\/[^\s]{4,300}$/.test(lnk)) L.push('', priced ? '👉 Fungua, lipia (au tumia salio) kisha upakue:' : '👉 Link ya kupakua:', lnk);
      L.push('', 'Asante kutumia Sahihi 🙏');
      break;
    }
    case 'pdf.paid': { // malipo yamethibitishwa → PDF safi
      L.push('✅ *Malipo yamepokelewa — asante!*', '');
      if (b.title) L.push(`📝 ${clean(b.title, 100)}`);
      L.push(b.attached ? '📎 Hii hapa PDF yako safi (bila alama ya maji).' : '📎 PDF yako safi (bila alama ya maji) iko tayari — ipakue kupitia link hapa chini.');
      const lnk = String(b.link || '').trim();
      if (/^https:\/\/[^\s]{4,300}$/.test(lnk)) L.push('', '👉 Link ya kurudi kuipakua:', lnk);
      L.push('', 'Asante kutumia Sahihi 🙏');
      break;
    }
    case 'bonus.admin':
      L.push('🎁 *Umepata zawadi!*', '');
      if (hasNum(b.amount)) L.push(`✨ Umeongezewa *${tsh(b.amount)}* kama bonus`);
      bal();
      L.push('', 'Karibu ufurahie huduma za Sahihi 💚');
      break;
    case 'family.birthday': { // siku ya kuzaliwa ya mwanafamilia: PHP inatuma `text` kamili; bila hiyo tunajenga ujumbe rahisi kutoka kwenye data
      const t = String(b.text == null ? '' : b.text).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, 1500);
      if (t) { L.push(t); break; }
      if (b.kind === 'self') L.push(`🎂 *Heri ya siku ya kuzaliwa${b.name ? ', ' + clean(b.name, 40).split(' ')[0] : ''}!* 🎉`, '', 'Tunakutakia afya njema na baraka tele. 💐');
      else { const n = Array.isArray(b.names) ? b.names.map((x) => clean(x, 60)).filter(Boolean).slice(0, 15) : []; L.push('🎉 *Leo ni siku ya kuzaliwa!*', '', ...(n.length ? n.map((x) => '🎂 ' + x) : ['🎂 Mwanafamilia wetu']), '', 'Tumtumie salamu na maombi mema. 💐'); }
      break;
    }
    case 'family.memorial': { // kumbukizi ya kifo cha mwanafamilia: PHP inatuma `text` kamili; bila hiyo tunajenga ujumbe rahisi kutoka kwenye `names`
      const t = String(b.text == null ? '' : b.text).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '').trim().slice(0, 1800);
      if (t) { L.push(t); break; }
      const n = Array.isArray(b.names) ? b.names.map((x) => clean(x, 60)).filter(Boolean).slice(0, 15) : [];
      L.push('🕊️ *Kumbukizi ya kifo*', '', ...(n.length ? n.map((x) => '🕯️ ' + x) : ['🕯️ Ndugu yetu aliyetutangulia']), '', 'Tumkumbuke katika sala. Roho yake ipumzike kwa amani. 🙏');
      break;
    }
    default: { // pdf.downloaded
      L.push('✅ *PDF yako iko tayari!*', '');
      if (b.title) L.push(`📄 ${clean(b.title, 100)}`);
      if (hasNum(b.charged) && Number(b.charged) > 0) L.push(`💳 Imekatwa: ${tsh(b.charged)}`);
      else if (b.free) L.push('🆓 Export ya bure (ina watermark). Ongeza salio upate PDF safi bila watermark.');
      bal();
      L.push('', 'Asante kutumia Sahihi 🙏');
    }
  }
  return L.join('\n');
}

// Pakua PDF kutoka file_url (URL iliyotiwa saini na PHP). Rudisha Buffer au null (kosa lolote → tunatuma ujumbe tu).
// Hosting za bure (InfinityFree) mara nyingine hurudisha 503 / ukurasa wa "anti-bot" mara ya kwanza, kwa hiyo tunajaribu hadi mara 3 ndani ya FILE_TIMEOUT_MS.
let lastFileNote = '';   // sababu ya kushindwa (inarudishwa kwenye jibu → inaonekana kwenye log ya PHP)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// InfinityFree: ukurasa wa "anti-bot" una a/b/c (hex) — cookie __test = AES-128-CBC decrypt(c, key=a, iv=b) kwa hex. Kivinjari hufanya hivi kwa JS; bot inafanya kwa crypto.
const cookieByOrigin = new Map();
function solveAntiBot(html) {
  try {
    const nums = [...String(html).matchAll(/toNumbers\("([0-9a-fA-F]+)"\)/g)].map((m) => Buffer.from(m[1], 'hex'));
    if (nums.length < 3) return null;
    const [a, b, c] = nums;
    if (a.length !== 16 || b.length !== 16 || !c.length || c.length % 16) return null;
    const d = crypto.createDecipheriv('aes-128-cbc', a, b); d.setAutoPadding(false);
    return Buffer.concat([d.update(c), d.final()]).toString('hex');
  } catch { return null; }
}
const originOf = (u) => { try { return new URL(u).origin; } catch { return ''; } };

async function fetchPdfOnce(url, timeoutMs) {
  const ac = new AbortController(); const t = setTimeout(() => ac.abort(), Math.max(1000, timeoutMs));
  try {
    const headers = { 'User-Agent': 'Mozilla/5.0 (compatible; SahihiBot/1.0)', 'Accept': 'application/pdf,*/*' };
    const ck = cookieByOrigin.get(originOf(url)); if (ck) headers['Cookie'] = '__test=' + ck;
    const r = await fetch(url, { signal: ac.signal, redirect: 'follow', headers });
    const ct = String(r.headers.get('content-type') || '');
    const html = /text\/html/i.test(ct);
    if (!r.ok) return { note: 'http ' + r.status + (html ? ' (html — hosting inazuia bot?)' : ''), retry: r.status >= 500 || r.status === 429 || (r.status === 403 && html) };
    const len = Number(r.headers.get('content-length') || 0);
    if (len > MAX_FILE) return { note: 'faili kubwa', retry: false };
    const buf = Buffer.from(await r.arrayBuffer());
    if (!buf.length || buf.length > MAX_FILE) return { note: 'faili tupu/kubwa', retry: !buf.length };
    if (buf.slice(0, 1024).indexOf('%PDF-') === -1) {
      const txt = buf.slice(0, 6000).toString('latin1');
      const anti = /aes\.js|__test|slowAES/i.test(txt);
      if (anti) {
        const hex = solveAntiBot(txt);
        if (hex) { cookieByOrigin.set(originOf(url), hex); return { note: 'anti-bot imetatuliwa, inajaribu tena', retry: true, now: true }; }
        cookieByOrigin.delete(originOf(url));
      }
      return { note: anti ? 'hosting anti-bot (imeshindwa kutatua)' : 'si PDF (' + (ct || '?') + ') — hosting inazuia bot?', retry: html || anti };
    }
    return { buf };
  } catch (e) { return { note: 'kosa: ' + (e && e.name === 'AbortError' ? 'muda umeisha' : (e && e.message || e)), retry: true }; }
  finally { clearTimeout(t); }
}
async function fetchPdf(url) {
  lastFileNote = '';
  if (!/^https?:\/\/[^\s]{4,600}$/.test(String(url || ''))) { lastFileNote = 'file_url batili'; return null; }
  const t0 = Date.now();
  for (let n = 1; n <= 3; n++) {
    const r = await fetchPdfOnce(url, FILE_TIMEOUT_MS - (Date.now() - t0));
    if (r.buf) return r.buf;
    lastFileNote = r.note + (n > 1 ? ' (majaribio ' + n + ')' : '');
    console.warn('[sahihiNotify] file_url', lastFileNote);
    if (!r.retry || n === 3 || FILE_TIMEOUT_MS - (Date.now() - t0) < 3000) return null;
    if (!r.now) await sleep(1200 * n);   // anti-bot imetatuliwa → jaribu mara moja kwa cookie mpya
  }
  return null;
}
const safeName = (n) => (clean(n, 90).replace(/[\\/:"<>|?]/g, '') || 'sahihi').replace(/\.pdf$/i, '') + '.pdf';

async function handle(rawBody, headers, { sock = global.currentSock, now = Date.now() } = {}) {
  const v = verify(rawBody, headers, now);
  if (!v.ok) return { status: v.code, body: { ok: false, error: v.error } };

  let b;
  try { b = JSON.parse(rawBody); } catch { return { status: 400, body: { ok: false, error: 'Invalid JSON' } }; }
  if (!b || !EVENTS.includes(b.event)) return { status: 200, body: { ok: true, ignored: true } };

  const phone = normalizePhone(b.phone);
  if (!phone) return { status: 422, body: { ok: false, error: 'Namba si sahihi.' } };

  const ref = clean(b.ref, 64);
  for (const [k, t] of seenRefs) if (now - t > REF_TTL_MS) seenRefs.delete(k);
  if (ref && seenRefs.has(ref)) return { status: 200, body: { ok: true, duplicate: true } };

  globalHits = globalHits.filter((t) => now - t < 60000);
  if (globalHits.length >= GLOBAL_PER_MIN) return { status: 429, body: { ok: false, error: 'Kikomo cha jumla.' } };
  if (now - (lastByPhone.get(phone + '|' + b.event) || 0) < PER_PHONE_MS) return { status: 429, body: { ok: false, error: 'Kikomo cha namba.' } };

  if (!sock) return { status: 503, body: { ok: false, error: 'Bot haijaunganishwa na WhatsApp.' } };

  let jid = `${phone}@s.whatsapp.net`;
  try {
    if (typeof sock.onWhatsApp === 'function') {
      const r = await sock.onWhatsApp(jid);
      if (!r || !r[0] || !r[0].exists) return { status: 200, body: { ok: true, sent: false, reason: 'not_on_whatsapp' } };
      jid = r[0].jid || jid;
    }
    const pdf = (b.event === 'pdf.ready' || b.event === 'pdf.paid') && b.file_url ? await fetchPdf(b.file_url) : null;
    b.attached = !!pdf;   // maneno ya ujumbe yategemee kama PDF imeambatishwa kweli
    const text = buildText(b);
    if (pdf) await sock.sendMessage(jid, { document: pdf, mimetype: 'application/pdf', fileName: safeName(b.file_name || b.title), caption: text });
    else await sock.sendMessage(jid, { text });   // hakuna PDF (au imeshindwa kupakuliwa) → ujumbe wenye link tu
  } catch (e) {
    return { status: 502, body: { ok: false, error: 'Kutuma kumeshindwa: ' + (e.message || e) } };
  }
  if (ref) seenRefs.set(ref, now);
  lastByPhone.set(phone + '|' + b.event, now);
  globalHits.push(now);
  return { status: 200, body: { ok: true, sent: true, file: b.file_url ? (b.attached ? 'attached' : 'failed: ' + lastFileNote) : 'none' } };
}

module.exports = { EVENTS, handle, verify, sign, normalizePhone, buildText, fetchPdf };
