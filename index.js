/**
 * WhatsApp MD Bot - Main Entry Point
 */
process.env.PUPPETEER_SKIP_DOWNLOAD = 'true';
process.env.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = 'true';
require('./session-check'); // ukaguzi wa sessions (soma tu) — zima kwa CHECK_ENABLED=false kwenye session-check.js
process.env.PUPPETEER_CACHE_DIR = process.env.PUPPETEER_CACHE_DIR || '/tmp/puppeteer_cache_disabled';

const { initializeTempSystem } = require('./utils/tempManager');
const { startCleanup } = require('./utils/cleanup');
initializeTempSystem();
startCleanup();
const originalConsoleLog = console.log;
const originalConsoleError = console.error;
const originalConsoleWarn = console.warn;

const forbiddenPatternsConsole = [
  'closing session',
  'closing open session',
  'sessionentry',
  'prekey bundle',
  'pendingprekey',
  '_chains',
  'registrationid',
  'currentratchet',
  'chainkey',
  'ratchet',
  'signal protocol',
  'ephemeralkeypair',
  'indexinfo',
  'basekey',
  'bad mac',
  'session error',
  'failed to decrypt message',
  'decrypted message with closed session',
  'verifymac',
  'decryptwithsessions',
  'doDecryptWhisperMessage'.toLowerCase(),
  '_asyncqueueexecutor',
  'as awaitable'
];

function isNoisySignalLog(text) {
  const lower = text.toLowerCase();
  return forbiddenPatternsConsole.some(pattern => lower.includes(pattern));
}

// libsignal (used internally by @itsliaaa/baileys) writes some of this noise
// straight to process.stdout/stderr, bypassing console.log/console.error
// entirely — so the filter below on console.* alone doesn't catch it. That
// flood (thousands of lines/sec of "Bad MAC" + full SessionEntry dumps) was
// hitting Railway's log rate limit and blocking the event loop, which is
// what caused commands to respond slowly. Filtering at the stream-write
// level catches it regardless of how a dependency chooses to log.
const originalStdoutWrite = process.stdout.write.bind(process.stdout);
const originalStderrWrite = process.stderr.write.bind(process.stderr);

process.stdout.write = (chunk, encoding, callback) => {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (isNoisySignalLog(text)) {
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  }
  return originalStdoutWrite(chunk, encoding, callback);
};

process.stderr.write = (chunk, encoding, callback) => {
  const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
  if (isNoisySignalLog(text)) {
    if (typeof encoding === 'function') encoding();
    else if (typeof callback === 'function') callback();
    return true;
  }
  return originalStderrWrite(chunk, encoding, callback);
};

console.log = (...args) => {
  const message = args.map(a => typeof a === 'string' ? a : typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ').toLowerCase();
  if (!forbiddenPatternsConsole.some(pattern => message.includes(pattern))) {
    originalConsoleLog.apply(console, args);
  }
};

console.error = (...args) => {
  const message = args.map(a => typeof a === 'string' ? a : typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ').toLowerCase();
  if (!forbiddenPatternsConsole.some(pattern => message.includes(pattern))) {
    originalConsoleError.apply(console, args);
  }
};

console.warn = (...args) => {
  const message = args.map(a => typeof a === 'string' ? a : typeof a === 'object' ? JSON.stringify(a) : String(a)).join(' ').toLowerCase();
  if (!forbiddenPatternsConsole.some(pattern => message.includes(pattern))) {
    originalConsoleWarn.apply(console, args);
  }
};

// Now safe to load libraries
const pino = require('pino');
// @itsliaaa/baileys is ESM-only, but this project stays CommonJS.
// These are declared here and populated by loadBaileysBridge() below via
// dynamic import(), BEFORE './handler' (and the ~130 command files it loads
// via loadCommands()) are required — so any command file's top-level
// `const { X } = global.__baileys` line resolves correctly.
let makeWASocket, DisconnectReason, Browsers, fetchLatestBaileysVersion, fetchLatestWaWebVersion, useMultiFileAuthState;
const qrcode = require('qrcode-terminal');
// Package hii ("qrcode", tofauti na "qrcode-terminal" hapo juu) inazalisha
// QR kama picha (data URL ya PNG) badala ya text ya terminal — hii ndiyo
// tunayotumia kuionyesha kwenye admin dashboard (angalia global.mainQR chini
// na route ya /api/admin/main-qr kwenye pairing/server.js), kwa sababu QR ya
// terminal iliyoko kwenye Railway logs ni ngumu ku-scan (imebanwa/imepindana
// kwenye log viewer). Hii ni kwa BOT KUU tu — si sehemu ya mfumo wa pairing
// bots za wateja (wale wanatumia pairing code pekee, si QR).
const qrImage = require('qrcode');
const config = require('./config');
const autoTrader = require('./utils/autoTrader');
const { spawn } = require('child_process');

// ── Pocket Option Bridge (Python) — inaanzishwa kama "child process" ndani
// ya container moja ile ile ya Railway (hakuna service ya pili inahitajika).
// Node na Python zinaongea kwa http://127.0.0.1:5055.
// Angalia pocket_bridge/app.py na utils/pocketOptionTrader.js.
//
// SWITCH: badilisha true/false hapa moja kwa moja kuwasha/kuzima (badala
// ya Railway variable) — baadaye tutaongeza amri ya WhatsApp (.poenable/
// .podisable) itakayoweza kubadilisha hii wakati bot inaendelea kukimbia,
// bila kuhitaji kuhariri code na deploy upya kila mara.
const POCKET_OPTION_ENABLED = true;

let pocketBridgeProcess = null;
let pocketBridgeFailures = 0;
let pocketBridgeDisabledReason = null;

// Hakikisha Python dependencies zipo; kama hazipo jaribu kuzisakinisha (mara moja).
// Hii inazuia "crash loop" ya ModuleNotFoundError: No module named 'flask'
// endapo build step ya pip haikukimbia (mfano Railpack badala ya Nixpacks).
function ensurePocketBridgeDeps() {
  const { spawnSync } = require('child_process');
  const check = () => spawnSync('python3', ['-c', 'import flask, dotenv, pocketoptionapi_async'], { cwd: __dirname, encoding: 'utf8' });

  let res = check();
  if (res.error) return { ok: false, reason: `python3 haipatikani: ${res.error.message}` };
  if (res.status === 0) return { ok: true };

  console.log('[pocket_bridge] ⚠️ Python dependencies hazipo — najaribu kusakinisha (pip install)...');
  const req = 'pocket_bridge/requirements.txt';
  const attempts = [
    ['-m', 'pip', 'install', '--no-cache-dir', '-r', req],
    ['-m', 'pip', 'install', '--no-cache-dir', '--break-system-packages', '-r', req],
    ['-m', 'pip', 'install', '--no-cache-dir', '--user', '--break-system-packages', '-r', req],
  ];
  for (const args of attempts) {
    const r = spawnSync('python3', args, { cwd: __dirname, encoding: 'utf8', timeout: 5 * 60 * 1000 });
    if (r.status === 0) {
      res = check();
      if (res.status === 0) {
        console.log('[pocket_bridge] ✅ Dependencies zimesakinishwa.');
        return { ok: true };
      }
    }
  }
  const detail = ((res.stderr || '').trim().split('\n').pop()) || 'sababu haijulikani';
  return { ok: false, reason: `pip install imeshindwa (${detail})` };
}

function startPocketBridge() {
  if (!POCKET_OPTION_ENABLED) {
    console.log('[pocket_bridge] POCKET_OPTION_ENABLED=false (kwenye code) — Pocket Option bridge imezimwa.');
    return;
  }

  const deps = ensurePocketBridgeDeps();
  if (!deps.ok) {
    // Usirudie kila sekunde 5 — jaribu tena baada ya dakika 10 tu.
    if (pocketBridgeDisabledReason !== deps.reason) {
      console.error(`[pocket_bridge] ❌ Haiwezi kuanza: ${deps.reason}. Nitajaribu tena baada ya dakika 10.`);
      pocketBridgeDisabledReason = deps.reason;
    }
    setTimeout(startPocketBridge, 10 * 60 * 1000);
    return;
  }
  pocketBridgeDisabledReason = null;

  console.log('[pocket_bridge] 🚀 Inaanzisha Python bridge (pocket_bridge/app.py)...');
  const startedAt = Date.now();
  pocketBridgeProcess = spawn('python3', ['pocket_bridge/app.py'], {
    stdio: 'inherit',
    cwd: __dirname,
    env: process.env,
  });
  let restartScheduled = false;
  const scheduleRestart = () => {
    if (restartScheduled) return;
    restartScheduled = true;
    pocketBridgeProcess = null;
    // Ikikimbia zaidi ya dakika 1, hesabu ya kushindwa inaanza upya.
    if (Date.now() - startedAt > 60 * 1000) pocketBridgeFailures = 0;
    pocketBridgeFailures++;
    const delay = Math.min(5000 * 2 ** (pocketBridgeFailures - 1), 5 * 60 * 1000); // 5s → 5min
    console.error(`[pocket_bridge] inaanza upya baada ya sekunde ${Math.round(delay / 1000)}...`);
    setTimeout(startPocketBridge, delay);
  };
  pocketBridgeProcess.on('exit', (code, signal) => {
    console.error(`[pocket_bridge] ❌ Imezimika (code=${code}, signal=${signal})`);
    scheduleRestart();
  });
  pocketBridgeProcess.on('error', (err) => {
    console.error('[pocket_bridge] Imeshindwa kuanzisha (je python3 ipo kwenye container?):', err.message);
    scheduleRestart();
  });
}
startPocketBridge();
let handler; // populated by loadBaileysBridge()
// Rejea ya sock kuu ya bot — inatumika na SIGTERM/SIGINT handler chini ili
// kufunga connection vizuri wakati Railway inapoanza deploy mpya (bila hii,
// container ya zamani inashikilia connection mpaka OS iikate kwa nguvu,
// ikisababisha "mgongano wa connection statusCode 440" na container mpya).
let mainSock = null;
let mainDispose = null; // flush ya creds+keys Turso — inaitwa wakati wa shutdown
const { groqReply } = require('./utils/groqChat');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const {
  initializeDatabase,
  useTursoAuthState,
  seedCredsFromLegacyImport,
  migrateDiskSessionIfPresent,
  deleteSession,
  saveMessageForRetry,
  getStoredMessage,
} = require('./session-db');
const { initializeDatabase: initializeGroupDatabase, getBotSettings } = require('./database');
const os = require('os');

// Remove Puppeteer cache (if some dependency downloaded Chromium into ~/.cache/puppeteer)
function cleanupPuppeteerCache() {
  try {
    const home = os.homedir();
    const cacheDir = path.join(home, '.cache', 'puppeteer');

    if (fs.existsSync(cacheDir)) {
      console.log('🧹 Removing Puppeteer cache at:', cacheDir);
      fs.rmSync(cacheDir, { recursive: true, force: true });
      console.log('✅ Puppeteer cache removed');
    }
  } catch (err) {
    console.error('⚠️ Failed to cleanup Puppeteer cache:', err.message || err);
  }
}
// Optimized in-memory store with hard limits (Map-based for better memory management)
const store = {
  messages: new Map(), // Use Map instead of plain object
  maxPerChat: 20, // Limit to 20 messages per chat

  bind: (ev) => {
    ev.on('messages.upsert', ({ messages }) => {
      for (const msg of messages) {
        if (!msg.key?.id) continue;

        const jid = msg.key.remoteJid;
        if (!store.messages.has(jid)) {
          store.messages.set(jid, new Map());
        }

        const chatMsgs = store.messages.get(jid);
        chatMsgs.set(msg.key.id, msg);

        // Aggressive cleanup per chat - keep only recent messages
        if (chatMsgs.size > store.maxPerChat) {
          // Remove oldest message (first entry in Map)
          const oldestKey = chatMsgs.keys().next().value;
          chatMsgs.delete(oldestKey);
        }
      }
    });
  },

  loadMessage: async (jid, id) => {
    return store.messages.get(jid)?.get(id) || null;
  }
};

// Optimized message deduplication (Set-based, no timestamps needed)
const processedMessages = new Set();

// Aggressive cleanup - clear every 5 minutes
setInterval(() => {
  processedMessages.clear();
}, 5 * 60 * 1000); // Every 5 minutes

// Custom Pino logger with suppression for Baileys noise
const createSuppressedLogger = (level = 'silent') => {
  const forbiddenPatterns = [
    'closing session',
    'closing open session',
    'sessionentry',
    'prekey bundle',
    'pendingprekey',
    '_chains',
    'registrationid',
    'currentratchet',
    'chainkey',
    'ratchet',
    'signal protocol',
    'ephemeralkeypair',
    'indexinfo',
    'basekey',
    'sessionentry',
    'ratchetkey'
  ];

  let logger;
  try {
    logger = pino({
      level,
      // Fallback transport without pino-pretty (in case not installed)
      transport: process.env.NODE_ENV === 'production' ? undefined : {
        target: 'pino-pretty',
        options: {
          colorize: true,
          ignore: 'pid,hostname'
        }
      },
      customLevels: {
        trace: 0,
        debug: 1,
        info: 2,
        warn: 3,
        error: 4,
        fatal: 5
      },
      // Redact sensitive fields
      redact: ['registrationId', 'ephemeralKeyPair', 'rootKey', 'chainKey', 'baseKey']
    });
  } catch (err) {
    // Fallback to basic pino without transport
    logger = pino({ level });
  }

  // Wrap log methods to filter
  const originalInfo = logger.info.bind(logger);
  logger.info = (...args) => {
    const msg = args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ').toLowerCase();
    if (!forbiddenPatterns.some(pattern => msg.includes(pattern))) {
      originalInfo(...args);
    }
  };
  logger.debug = () => { }; // Fully disable debug
  logger.trace = () => { }; // Fully disable trace
  return logger;
};

// Loads the ESM-only @itsliaaa/baileys fork into this CommonJS project via
// dynamic import(), caches it on global.__baileys (so command files that
// need baileys helpers can read `global.__baileys` instead of `require(...)`),
// and only THEN requires './handler' — which synchronously requires every
// command file through loadCommands(). Must be awaited before startBot().
async function loadBaileysBridge() {
  const baileys = await import('@itsliaaa/baileys');
  global.__baileys = baileys;
  ({
    default: makeWASocket,
    DisconnectReason,
    Browsers,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    useMultiFileAuthState
  } = baileys);
  handler = require('./handler');
}

// ── WA Web version resolution ────────────────────────────────────────────
//
// makeWASocket() needs to present a WhatsApp Web build number WhatsApp's
// servers currently recognize. If we let it fall back to whatever is
// bundled inside the library, that number silently goes stale between
// library releases and between WhatsApp's own Web deploys — the socket
// still connects and still gets as far as issuing a QR/pairing code, but
// WhatsApp rejects the final "accept this new device" step, which is
// exactly the "Couldn't link device — Something went wrong" screen.
//
// fetchLatestWaWebVersion() reads the live client_revision straight out of
// web.whatsapp.com/sw.js — the same number the real WhatsApp Web site is
// using right now — so it's the most current source available. It's
// cached for an hour so we don't hit that endpoint on every reconnect.
let cachedWaVersion = null;
let cachedWaVersionAt = 0;
const WA_VERSION_TTL_MS = 30 * 60 * 1000; // 30 min

async function getWaVersion() {
  const now = Date.now();
  if (cachedWaVersion && (now - cachedWaVersionAt) < WA_VERSION_TTL_MS) {
    console.log(`📌 WA Web version: ${cachedWaVersion.join('.')} (cached)`);
    return cachedWaVersion;
  }
  try {
    const { version, isLatest } = await fetchLatestWaWebVersion({});
    cachedWaVersion = version;
    cachedWaVersionAt = now;
    console.log(`📌 WA Web version: ${version.join('.')} (live, isLatest=${isLatest})`);
    return version;
  } catch (err) {
    console.warn(`⚠️ fetchLatestWaWebVersion imeshindwa, tunarudi kwa fetchLatestBaileysVersion: ${err.message}`);
    try {
      const { version } = await fetchLatestBaileysVersion();
      cachedWaVersion = version;
      cachedWaVersionAt = now;
      console.log(`📌 WA Web version: ${version.join('.')} (baileys fallback)`);
      return version;
    } catch (err2) {
      console.error(`❌ Version fetch imeshindwa kabisa, makeWASocket itatumia default yake ya ndani: ${err2.message}`);
      return undefined;
    }
  }
}

// Only ever request a pairing code on the FIRST connection attempt of this
// process, never on the automatic reconnects that startBot() triggers on
// every 'close' event — requesting a fresh code on every reconnect is what
// WhatsApp treats as abuse, closing the socket immediately (the loop behind
// "couldn't link a device"). Same fix already applied in
// pairing/instanceManager.js's connectInstance(isReconnect) guard.
let pairingCodeRequested = false;

// Main connection function
// ── Cache ya RAM ya ujumbe kwa ajili ya retry (getMessage) ──────────────
// Haiandiki Turso kabisa. Hakuna kikomo cha idadi: ujumbe wa zamani zaidi ya
// RETRY_CACHE_TTL_HOURS (default 6) unafutwa kiotomatiki kila dakika 10.
// Inapotea bot ikiwashwa upya (retry ya ujumbe wa zamani sana haitafanya kazi).
const RETRY_CACHE_TTL_MS = Number(process.env.RETRY_CACHE_TTL_HOURS || 6) * 60 * 60 * 1000;
const retryCache = new Map(); // "jid|id" -> { m: message, t: timestamp }
const retryKey = (k) => `${k.remoteJid}|${k.id}`;
function cacheForRetry(key, message) {
  const k = retryKey(key);
  retryCache.delete(k); // weka mwisho ili mpangilio ubaki wa zamani -> mpya
  retryCache.set(k, { m: message, t: Date.now() });
}
function getCachedForRetry(key) {
  if (!key?.id || !key?.remoteJid) return undefined;
  const k = retryKey(key);
  const e = retryCache.get(k);
  if (!e) return undefined;
  if (Date.now() - e.t > RETRY_CACHE_TTL_MS) { retryCache.delete(k); return undefined; }
  return e.m;
}
// Futa ujumbe uliozeeka (Map inahifadhi mpangilio wa kuingizwa, kwa hiyo tunasimama kwenye wa kwanza ambao bado mpya)
setInterval(() => {
  const cutoff = Date.now() - RETRY_CACHE_TTL_MS;
  for (const [k, e] of retryCache) {
    if (e.t >= cutoff) break;
    retryCache.delete(k);
  }
}, 10 * 60 * 1000).unref();

let starting = false;
async function startBot() {
  // Kinga: usiunde socket mbili kwa wakati mmoja (creds zilezile = conflict)
  if (starting) return;
  starting = true;
  try {
    return await _startBot();
  } finally {
    starting = false;
  }
}

async function _startBot() {
  // fetchLatestWaWebVersion() ni HTTP request halisi kwenda
  // web.whatsapp.com — mara nyingi ndiyo sehemu ya POLE ZAIDI ya mchakato
  // mzima wa kuanza. Tunaianzisha HAPA MARA MOJA (bila await) ili
  // ifanye kazi SAMBAMBA na Turso init/uhamisho/seeding zote zinazofuata
  // hapa chini — tunaingia kwenye Promise hii tu pale inapohitajika kabisa
  // (karibu na makeWASocket()), sio kabla.
  const waVersionPromise = getWaVersion();

  // Huunda wa_sessions/wa_session_keys/wa_messages Turso ikiwa hazipo bado —
  // salama kuita kila boot (CREATE TABLE IF NOT EXISTS).
  await initializeDatabase();

  // Inarejesha database/groups.json, users.json, warnings.json, mods.json
  // kutoka Turso (kama zipo) KABLA ya socket kuanza kupokea ujumbe — hivyo
  // antilink/antitag/warnings/moderators havipotei bot inaporedeploy kwenye
  // hosting yenye disk inayofutika. Ikiwa Turso haipatikani, inaendelea na
  // faili za ndani pekee (haizuii boot).
  await initializeGroupDatabase();

  // sessionId ya Turso — jina moja thabiti kwa bot hii (haihitaji Railway
  // Volume kabisa: creds+keys zinaishi Turso, si diskini tena).
  const sessionId = config.sessionName || 'default';

  // Folda ya session kwenye diski ya container hii inatumika TU kama
  // "staging area" ya muda kwa ajili ya uhamisho wa mara-moja hapa chini —
  // baada ya uhamisho huo, HAITUMIKI TENA kwa lolote. Kupoteza folda hii
  // kwa restart/redeploy si tatizo tena.
  const sessionDir = path.join(__dirname, config.sessionName || 'session');

  // Uhamisho wa MARA-MOJA: kama Railway volume bado ina session ya zamani
  // kwenye ./session (iliyoandikwa na useMultiFileAuthState kabla ya
  // kuhamia Turso), ihamishe kwenda Turso sasa badala ya kulazimisha
  // ku-scan QR/pairing code upya. Salama kuita kila boot — ni no-op ikiwa
  // tayari imehamishwa au Turso tayari ina session hii. Weka
  // LEGACY_SESSION_DIR kwenye env kama folda ya zamani si "./session".
  await migrateDiskSessionIfPresent(
    sessionId,
    path.join(__dirname, process.env.LEGACY_SESSION_DIR || (config.sessionName || 'session'))
  );

  // Check if sessionID is provided and process KnightBot! format session
  if (config.sessionID && config.sessionID.startsWith('KnightBot!')) {
    try {
      const [header, b64data] = config.sessionID.split('!');

      if (header !== 'KnightBot' || !b64data) {
        throw new Error("❌ Invalid session format. Expected 'KnightBot!.....'");
      }

      const cleanB64 = b64data.replace('...', '');
      const compressedData = Buffer.from(cleanB64, 'base64');
      const decompressedData = zlib.gunzipSync(compressedData);
      const parsed = JSON.parse(decompressedData.toString('utf8'));
      const credsObj = parsed && parsed.creds ? parsed.creds : parsed;

      // Andika moja kwa moja Turso — si tena creds.json diskini. Hii
      // inachukua kipaumbele juu ya uhamisho wa disk hapo juu (env var ya
      // wazi inashinda), na inafanya kazi hata kama Turso tayari ina
      // creds nyingine (overwrite makusudi).
      await seedCredsFromLegacyImport(sessionId, decompressedData);
      console.log('📡 Session : 🔑 Retrieved from KnightBot Session (Turso)');

    } catch (e) {
      console.error('📡 Session : ❌ Error processing KnightBot session:', e.message);
      // Continue with normal QR flow if session processing fails
    }
  }

  // useTursoAuthState() yenyewe (maombi ya mwisho ya Turso kwa creds+keys)
  // na waVersionPromise (iliyokwisha-anza sekunde kadhaa zilizopita hapo
  // juu) zinasubiriwa hapa SAMBAMBA — kwa wakati huu waVersionPromise mara
  // nyingi tayari imekamilika (imekuwa ikiendelea nyuma wakati wa Turso
  // init/uhamisho/seeding), hivyo hii kimsingi hairuhusu ucheleweshaji wa
  // ziada kabisa.

  const [{ state, saveCreds, dispose }, version] = await Promise.all([
    useTursoAuthState(sessionId),
    waVersionPromise,
  ]);

  // Use suppressed logger for socket
  const suppressedLogger = createSuppressedLogger('silent');

  const sock = makeWASocket({
    version, // explicit WA Web version negotiated with the server
    logger: suppressedLogger,
    printQRInTerminal: false,
    // Use a common desktop browser signature
    browser: ['Ubuntu', 'Chrome', '20.0.04'],
    auth: state,
    // Memory optimization: prevent loading old messages into RAM
    syncFullHistory: false,
    downloadHistory: false,
    markOnlineOnConnect: false,
    // getStoredMessage() inasoma kutoka wa_messages (Turso) — hii ndiyo
    // inayomjibu mpokeaji anapoomba retry (WhatsApp ikishindwa ku-decrypt
    // upande wake, inaomba tuma tena). Kabla haikuwa hivi (ilirudisha
    // undefined kila mara), Baileys haikuwa na cha kutuma tena, na
    // mpokeaji alibaki na "Waiting for this message" milele.
    // RAM kwanza (bila gharama); Turso ni akiba tu kwa ujumbe wa zamani uliohifadhiwa kabla.
    getMessage: async (key) => getCachedForRetry(key) || (await getStoredMessage(sessionId, key)) || undefined
  });
  mainSock = sock; // rejea ya kimataifa kwa ajili ya SIGTERM/SIGINT shutdown
  mainDispose = dispose;

  // Bind store to socket
  store.bind(sock.ev);

  // ── NJIA ZA KU-LINK: SESSION_ID, PAIRING CODE, na QR ─────────────────
  // Bot hii ina NJIA TATU za ku-link, huru moja kwa nyingine (yoyote
  // inayofanya kazi kwa Railway/WhatsApp yako wakati huo inatosha):
  //
  //   1) SESSION_ID (Railway Variable) — kama tayari una session
  //      iliyoshalinkwa mahali pengine (format "KnightBot!<base64>...."),
  //      iwekwe kwenye SESSION_ID. Inashughulikiwa juu kabisa ya function
  //      hii (config.sessionID) KABLA ya useTursoAuthState() — ikiwa
  //      creds ni sahihi, state.creds.registered itakuwa true hapa chini
  //      na wala PAIR_NUMBER wala QR havitaombwa kabisa.
  //
  //   2) PAIR_NUMBER (Railway Variable) — namba yako ya WhatsApp (mfano
  //      255700000000, bila + wala 0 mwanzoni) ili upate herufi 8 za
  //      kuandika WhatsApp > Linked Devices > Link with phone number.
  //
  //   3) QR CODE — inaonyeshwa kwenye logs SIKU ZOTE wakati session
  //      haijalinki bado, HATA kama PAIR_NUMBER imewekwa. Hii ndiyo
  //      "njia ya pili inayofanya kazi" — baadhi ya namba/mitandao
  //      WhatsApp inakataa kukubali pairing code ("couldn't link a
  //      device") ingawa QR ya socket ile ile inafanya kazi. Kabla,
  //      QR ilifichwa kabisa PAIR_NUMBER ikiwa imewekwa — sasa
  //      zinaonyeshwa PAMOJA, na yeyote ya (2)/(3) mtumiaji anayoweza
  //      kutumia kwa mafanikio ndiyo italink bot.
  //
  // MUHIMU (pairing code request): hii inafuata muundo ULE ULE
  // unaotumika (na umethibitika kufanya kazi) kwenye
  // pairing/instanceManager.js — kusubiri sekunde 3 TU baada ya socket
  // kuundwa, bila kusubiri 'connecting' event wala sendPresenceUpdate.
  // Toleo la awali lililokuwa likisubiri 'connecting' + presence + 1.5s
  // lilikuwa likigongana na QR ambayo Baileys inaendelea kuizalisha
  // wakati huo huo — hivyo pairing code iliyotolewa ilikuwa tayari
  // "chakavu" (imepitwa na hali mpya ya connection) kufikia mtumiaji
  // anapoiandika kwenye simu, na kusababisha "couldn't link a device".
  const pairNumber = String(process.env.PAIR_NUMBER || config.pairNumber || '').replace(/[^0-9]/g, '');
  // `!state.creds.me`: creds zenye `me` lakini registered=false ni masalio ya pairing
  // iliyoisha — socket hii inajaribu LOGIN (si usajili), WhatsApp itaikataa kwa 401 na
  // handler ya 'close' itafuta session na kuanza upya. Kuomba code HAPA ni kutoa code
  // feki (haitoi notification). Code halisi inaombwa baada ya session kufutwa (creds mpya).
  if (pairNumber && !state.creds.registered && !state.creds.me && !pairingCodeRequested) {
    // Herufi 8 hasa (A-Z, 0-9) ndizo tu WhatsApp inazokubali kama custom
    // code — sawa na uthibitisho unaotumika kwenye pairing/instanceManager.js.
    // Isipokidhi hilo, tunarudi kwenye random code ya WhatsApp badala ya
    // kuvunja pairing kabisa.
    const rawCustomCode = String(config.customPairingCode || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const customCode = rawCustomCode.length === 8 ? rawCustomCode : null;
    if (config.customPairingCode && !customCode) {
      console.warn(`⚠️ customPairingCode ("${config.customPairingCode}") si sahihi — inahitajika herufi 8 hasa (A-Z, 0-9). Kutumia random code badala yake.`);
    }

    console.log(`📲 Naomba pairing code kwa namba ${pairNumber.slice(0, 5)}****${pairNumber.slice(-2)} (${process.env.PAIR_NUMBER ? 'Railway PAIR_NUMBER' : 'config.pairNumber'}) — notification ya WhatsApp inaenda kwenye namba hii.`);
    pairingCodeRequested = true; // zuia jaribio lolote lijalo la startBot() (reconnect) lisiombe code nyingine
    const requestCodeOnce = (attempt = 1) => {
      if (state.creds.registered) return; // ime-link tayari kabla hatujafika hapa — usiombe code bure
      if (sock !== mainSock) return;      // socket chakavu — usiombe code juu yake
      sock.requestPairingCode(pairNumber, customCode || undefined)
        .then((rawCode) => {
          const code = rawCode.match(/.{1,4}/g).join('-');
          console.log('\n\n🔑🔑🔑 PAIRING CODE: ' + code + ' 🔑🔑🔑');
          console.log('👉 Fungua WhatsApp > Linked Devices > Link with phone number, andika code hii.');
          console.log('ℹ️  Ikiwa namba haikubali code hii ("couldn\'t link a device"), tumia QR CODE inayoonekana hapa chini (au juu, ikitokea kabla ya hii) badala yake — zote mbili zinaelekea session moja.\n\n');
        })
        .catch((e) => {
          // Websocket bado haijafunguka (haijafika kwa WhatsApp) — jaribu tena bila hatari ya abuse
          if (/connection closed|not open|connecting/i.test(e.message || '') && attempt < 5) {
            console.log(`⏳ Socket bado haijawa tayari (${e.message}) — najaribu tena kuomba code (${attempt}/4)...`);
            return setTimeout(() => requestCodeOnce(attempt + 1), 3000);
          }
          console.error('❌ Imeshindwa kupata pairing code:', e.message);
          console.log('ℹ️  Tumia QR CODE kwenye logs badala yake kuunganisha (WhatsApp > Linked Devices > Link a device).');
          pairingCodeRequested = false; // hitilafu ya kweli (si kufungwa na WhatsApp) — ruhusu jaribio jingine
        });
    };
    setTimeout(() => requestCodeOnce(), 3000);
  }

  // Watchdog for inactive socket (Baileys bug fix)
  let lastActivity = Date.now();
  // Imezimwa kwa default: Baileys yenyewe ina keep-alive (inafunga socket iliyokufa kwa 408).
  // Kulazimisha reconnect kila baada ya dakika 30 bila ujumbe = login mpya bila sababu
  // (WhatsApp huona kama shughuli isiyo ya kawaida). Washa kwa INACTIVITY_TIMEOUT_MIN=<dakika>.
  const INACTIVITY_TIMEOUT = Number(process.env.INACTIVITY_TIMEOUT_MIN || 0) * 60 * 1000;

  // Update on every message
  sock.ev.on('messages.upsert', () => {
    lastActivity = Date.now();
  });

  // Hifadhi kila ujumbe (uliotumwa na bot NA uliopokelewa) kwenye wa_messages
  // — hii ndiyo chanzo kinachotumiwa na getMessage() hapo juu kujibu maombi
  // ya retry ("Waiting for this message") kutoka kwa WhatsApp.
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    if (type !== 'notify' && type !== 'append') return;
    for (const msg of messages) {
      if (!msg.message || !msg.key?.id || !msg.key?.remoteJid) continue;
      // Okoa Turso "rows written": usihifadhi ujumbe wa watu wengine kwenye groups.
      // Retry/poll zinahitaji ujumbe wa bot yenyewe (fromMe) na DM tu.
      if (msg.key.remoteJid.endsWith('@g.us') && !msg.key.fromMe) continue;
      cacheForRetry(msg.key, msg.message); // RAM tu — hakuna Turso write
    }
  });

  // Check every 5 min
  const watchdogInterval = setInterval(async () => {
    if (INACTIVITY_TIMEOUT > 0 && Date.now() - lastActivity > INACTIVITY_TIMEOUT && sock.ws.readyState === 1) { // WebSocket open but inactive
      console.log('⚠️ No activity detected. Forcing reconnect...');
      await sock.end(undefined, undefined, { reason: 'inactive' });
      clearInterval(watchdogInterval);
      // startBot() itaitwa na handler ya 'close' hapa chini — usiiite mara ya pili
      // hapa, vinginevyo sockets mbili zenye creds zilezile zinagongana (conflict).
    }
  }, 5 * 60 * 1000); // Every 5 min check

  // Clear on close/open
  sock.ev.on('connection.update', (update) => {
    const { connection } = update;
    if (connection === 'open') {
      lastActivity = Date.now(); // Reset on open
    } else if (connection === 'close') {
      clearInterval(watchdogInterval);
    }
  });

  // Connection update handler
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // QR inaonyeshwa SIKU ZOTE Baileys inapoitoa (haijalinki bado) — hata
    // kama PAIR_NUMBER imewekwa. Hii ndiyo njia ya PILI, huru na pairing
    // code: ikiwa namba yako inakataa kukubali herufi 8 za pairing code
    // ("couldn't link a device" WhatsApp-side), scan QR hii badala yake.
    // Zote mbili (pairing code + QR) zinaelekea session/socket ile ile,
    // hivyo yoyote itakayofanikiwa italink bot — hakuna haja ya kuondoa
    // PAIR_NUMBER kwenye Railway Variables ili kupata QR.
    if (qr) {
      console.log('\n\n📱 Scan this QR code with WhatsApp (njia mbadala ya pairing code):\n');
      qrcode.generate(qr, { small: true });
      if (process.env.PAIR_NUMBER || config.pairNumber) {
        console.log('👉 Au tumia PAIRING CODE iliyotolewa hapo juu — chagua njia inayokufanyia kazi.\n');
      }
      // QR ya Railway logs ni ngumu ku-scan (imebanwa kwenye log viewer) —
      // hii inazalisha picha ile ile (PNG data URL) na kuihifadhi kwenye
      // global.mainQR ili admin.html iiombe (GET /api/admin/main-qr,
      // protected na admin login) na kuionyesha kubwa, rahisi ku-scan.
      // Bot kuu TU — si njia ya pairing bots za wateja.
      qrImage.toDataURL(qr, { margin: 1, scale: 8 })
        .then((dataUrl) => {
          global.mainQR = { dataUrl, generatedAt: Date.now() };
        })
        .catch((e) => {
          console.error('❌ Imeshindwa kuzalisha QR image kwa dashboard:', e.message);
        });
    }

    if (connection === 'close') {
      // Socket chakavu (si mainSock ya sasa) — puuza, isianzishe restart ya ziada
      if (sock !== mainSock) return;

      const err = lastDisconnect?.error;
      const statusCode = err?.output?.statusCode;
      const errorMessage = err?.message || 'Unknown error';
      const isConflict = /conflict/i.test(errorMessage);

      if (statusCode === 405) { cachedWaVersion = null; cachedWaVersionAt = 0; } // version imekataliwa — chukua mpya
      if (statusCode === 515 || statusCode === 503 || statusCode === 408) {
        console.log(`⚠️ Connection closed (${statusCode}). Reconnecting...`);
      } else {
        let detail = '';
        try { detail = JSON.stringify(err?.data?.content?.map?.((c) => c.attrs) || err?.data?.attrs || null); } catch {}
        console.log('Connection closed due to:', errorMessage, '| status:', statusCode, '| detail:', detail);
      }

      // Process inazima (deploy mpya) — usianzishe socket mpya wala usifute session
      if (shuttingDown) return;

      // 440 = connectionReplaced: container/process nyingine imechukua creds hizi (mf. deploy
      // mpya Railway ikiwa bado inaingiliana na ya zamani). Kuunganisha tena papo hapo
      // kunaleta mgongano usio na mwisho (ping-pong) — subiri kidogo.
      if (statusCode === 440) {
        console.log('⚠️ connectionReplaced (440) — instance nyingine inatumia session hii. Nasubiri 30s kabla ya kujaribu tena...');
        setTimeout(() => startBot(), 30000);
        return;
      }

      if (statusCode !== DisconnectReason.loggedOut) {
        setTimeout(() => startBot(), 3000);
        return;
      }

      // Session ambayo HAIJAWAHI kulinkiwa (registered=false) lakini ina creds.me
      // — hii ni masalio ya pairing code iliyoisha muda (408) bila kuingizwa.
      // WhatsApp inaikataa kwa 401 kila mara, kwa hiyo kujaribu tena mara 4
      // (sekunde 10 kila moja) ni kupoteza muda tu. Ifute mara moja na uombe
      // pairing code MPYA (=> notification mpya kwenye WhatsApp ya simu).
      // WhatsApp (au simu) imeondoa kifaa BAADA ya kulinkiwa kweli (device_removed). Hii si
      // 'code iliyoisha' — creds.registered inabaki false hata session ikiwa hai, kwa hiyo
      // tunatumia global.__hasOpened. Session imekufa: ifute na usubiri 30s kabla ya code mpya
      // (kuzuia mzunguko wa haraka wa link/unlink unaoonekana kama shughuli isiyo ya kawaida).
      let removedDetail = '';
      try { removedDetail = JSON.stringify(err?.data || {}); } catch {}
      if (statusCode === DisconnectReason.loggedOut && global.__hasOpened && /device_removed/i.test(removedDetail + errorMessage)) {
        console.log('🚫 WhatsApp imeondoa kifaa hiki (device_removed) baada ya kulinkiwa — angalia WhatsApp > Linked Devices kwenye simu. Nafuta session na nasubiri 30s kabla ya code mpya...');
        global.__hasOpened = false;
        pairingCodeRequested = false;
        global.__loggedOutCount = 0;
        global.currentSock = null;
        global.mainQR = null;
        deleteSession(sessionId)
          .catch((e) => console.error('❌ Imeshindwa kufuta session:', e.message))
          .finally(() => setTimeout(() => startBot(), 30000));
        return;
      }

      if (statusCode === DisconnectReason.loggedOut && !state.creds.registered && !global.__hasOpened) {
        console.log('🔁 Pairing code ya awali imeisha bila kuingizwa — nafuta session tupu na kuomba code MPYA...');
        pairingCodeRequested = false;
        global.__loggedOutCount = 0;
        global.mainQR = null;
        deleteSession(sessionId)
          .catch((e) => console.error('❌ Imeshindwa kufuta session tupu:', e.message))
          .finally(() => setTimeout(() => startBot(), 2000));
        return;
      }

      // 401/loggedOut: HAIFUTI session mara moja. 'conflict' (container nyingine
      // inatumia creds zilezile) au hitilafu ya muda ingefuta session ya container
      // mpya na kulazimisha QR/pairing upya. Jaribu tena mara chache kwanza;
      // futa TU kama imeshindwa mfululizo bila kuwahi kufunguka ('open').
      global.__loggedOutCount = (global.__loggedOutCount || 0) + 1;
      const MAX_LOGGEDOUT_RETRIES = Number(process.env.LOGGEDOUT_RETRIES || 4);
      if (global.__loggedOutCount < MAX_LOGGEDOUT_RETRIES) {
        const wait = isConflict ? 30000 : 10000;
        console.log(`⚠️ loggedOut (${statusCode}${isConflict ? ', conflict' : ''}) jaribio ${global.__loggedOutCount}/${MAX_LOGGEDOUT_RETRIES - 1} — sifuti session, nasubiri ${wait / 1000}s kisha najaribu tena...`);
        setTimeout(() => startBot(), wait);
        return;
      }

      global.__loggedOutCount = 0;
      console.log('🔌 Kifaa kime-unlink kweli (loggedOut mfululizo) — nafuta session ya Turso na kuanza upya na session tupu...');
      pairingCodeRequested = false;
      global.currentSock = null;
      global.mainQR = null;
      deleteSession(sessionId)
        .then(() => console.log(`[session] Session "${sessionId}" imefutwa Turso baada ya unlink.`))
        .catch((e) => console.error('❌ Imeshindwa kufuta Turso session baada ya unlink:', e.message))
        .finally(() => setTimeout(() => startBot(), 3000));
    } else if (connection === 'open') {
      console.log('\n✅ Bot connected successfully!');
      global.__loggedOutCount = 0; // imefunguka — weka upya hesabu ya loggedOut
      global.__hasOpened = true;   // session hii ILIKUWA imelinkiwa kweli (creds.registered haibadiliki kuwa true kwenye flow hii)
      global.currentSock = sock; // ruhusu functions nyingine (mfano auto-backup) kutumia sock hii
      global.mainQR = null; // imelinki — QR ya zamani isionekane tena kwenye dashboard
      console.log(`📱 Bot Number: ${sock.user.id.split(':')[0]}`);
      console.log(`🤖 Bot Name: ${config.botName}`);
      console.log(`⚡ Prefix: ${config.prefix}`);
      const ownerNames = Array.isArray(config.ownerName) ? config.ownerName.join(',') : config.ownerName;
      console.log(`👑 Owner: ${ownerNames}\n`);
      console.log('Bot is ready to receive messages!\n');

      // Set bot status
      if (config.autoBio) {
        await sock.updateProfileStatus(`${config.botName} | Active 24/7`);
      }

      // Initialize anti-call feature
      handler.initializeAntiCall(sock);

      // Auto-add: scheduler ya kuongeza watu kwenye group lengwa usiku (timer moja tu, salama kuitwa tena)
      try { require('./utils/promoRejoin').start(() => global.currentSock); } catch (e) { console.error('[promoRejoin] imeshindwa kuanza:', e.message); }
      // Channel follow: bot inajifuatisha kwenye channel ya config.newsletterJid (tupu = hakuna kinachofanyika)
      try { require('./utils/channelFollow').schedule(sock); } catch (e) { console.error('[channelFollow] imeshindwa kuanza:', e.message); }
      try { require('./utils/autoAdd').start(() => global.currentSock); } catch (e) { console.error('[autoAdd] imeshindwa kuanza:', e.message); }

      // Cleanup old chats (keep only active ones, e.g., last touched <1 day)
      const now = Date.now();
      for (const [jid, chatMsgs] of store.messages.entries()) {
        const timestamps = Array.from(chatMsgs.values()).map(m => m.messageTimestamp * 1000 || 0);
        if (timestamps.length > 0 && now - Math.max(...timestamps) > 24 * 60 * 60 * 1000) { // 1 day old chat
          store.messages.delete(jid);
        }
      }
      console.log(`🧹 Store cleaned. Active chats: ${store.messages.size}`);

      // Auto-trading (forex, Deriv Multipliers) — inawashwa TU kama
      // AUTO_TRADE_ENABLED=true kwenye env. Notifications zinatumwa DM
      // kwa owner wa kwanza kwenye config.ownerNumber.
      try {
        const ownerRaw = Array.isArray(config.ownerNumber) ? config.ownerNumber[0] : config.ownerNumber;
        const ownerJid = ownerRaw?.includes('@') ? ownerRaw : `${ownerRaw}@s.whatsapp.net`;
        autoTrader.start({ sock, notifyJid: ownerJid });
        // News Trading (economic calendar) — default IMEZIMWA, inawashwa kwenye dashboard (tab ya News Trade).
        require('./utils/newsTrader').start({ sock, notifyJid: ownerJid })
          .catch((err) => console.error('❌ Imeshindwa kuanzisha news-trader:', err.message));
        // Profit lock ya trades za mkono (80% ya TP → lock) — inafanya kazi bila kujali AUTO_TRADE_ENABLED.
        require('./utils/manualProfitLock').start({
          notify: (text) => sock.sendMessage(ownerJid, { text }).catch((e) => console.error('manualProfitLock notify:', e.message)),
        });
        // Arifa za sessions za soko (Sydney/Tokyo/London/New York) + soko kufungwa/kufunguliwa (weekend), na pairs za kutrade.
        // Inatumia socket YA SASA (global.currentSock) ili ifanye kazi baada ya reconnect; start() ni salama kuitwa tena.
        require('./utils/marketSessions').start({
          notify: async (text) => {
            const s = global.currentSock || sock;
            await s.sendMessage(ownerJid, { text });
            return true;
          },
        }).catch((e) => console.error('❌ Imeshindwa kuanzisha marketSessions:', e.message));
        // Arifa za habari kubwa (High impact): kabla ya habari + actual ikitoka (mwelekeo, pairs zilizoathirika, ipi ya kutrade).
        require('./utils/newsAlerts').start({
          notify: async (text) => {
            const s = global.currentSock || sock;
            await s.sendMessage(ownerJid, { text });
            return true;
          },
        }).catch((e) => console.error('❌ Imeshindwa kuanzisha newsAlerts:', e.message));
      } catch (err) {
        console.error('❌ Imeshindwa kuanzisha auto-trader:', err.message);
      }

      // Pocket Option — rejesha trades zilizokuwa wazi na auto-signal settings
      // kutoka Turso (zote ni salama kuitwa tena baada ya reconnect).
      try {
        require('./utils/pocketOptionTrader').restoreOpenTrades().catch(() => {});
        require('./utils/signalTargets').load().catch(() => {});
        require('./commands/utility/posignal').restoreAutoJobs(sock).catch(() => {});

        // Pocket Option AUTO-TRADE — inajisajili kwa matokeo ya trades, inarejesha hali
        // (trades wazi + circuit breakers) na kuendelea ikiwa ilikuwa imewashwa kwa `.poauto on`.
        // Haiwashi yenyewe kama haikuwashwa; notifications zinaenda DM ya owner.
        const poOwnerRaw = Array.isArray(config.ownerNumber) ? config.ownerNumber[0] : config.ownerNumber;
        const poOwnerJid = poOwnerRaw?.includes('@') ? poOwnerRaw : `${poOwnerRaw}@s.whatsapp.net`;
        require('./utils/pocketAutoTrader').start({ sock, notifyJid: poOwnerJid }).catch((e) =>
          console.error('❌ Imeshindwa kuanzisha Pocket auto-trader:', e.message)
        );
      } catch (err) {
        console.error('❌ Imeshindwa kurejesha data ya Pocket Option:', err.message);
      }
    }
  });

  // Credentials update handler
  sock.ev.on('creds.update', saveCreds);

  // System JID filter - checks if JID is from broadcast/status/newsletter
  const isSystemJid = (jid) => {
    if (!jid) return true;
    return jid.includes('@broadcast') ||
      jid.includes('status.broadcast') ||
      jid.includes('@newsletter') ||
      jid.includes('@newsletter.');
  };

  // Messages handler - Process only new messages
  sock.ev.on('messages.upsert', ({ messages, type }) => {
    // Only process "notify" type (new messages), skip "append" (old messages from history)
    if (type !== 'notify') return;

    // Process messages in the array
    for (const msg of messages) {
      // Skip if message is invalid or missing key
      if (!msg.message || !msg.key?.id) continue;

      const from = msg.key.remoteJid;
      if (!from) {
        continue;
      }

      // System message filter - ignore broadcast/status/newsletter messages
      if (isSystemJid(from)) {
        continue; // Silently ignore system messages
      }

      // Deduplication: Skip if message has already been processed
      const msgId = msg.key.id;
      if (processedMessages.has(msgId)) continue;

      // Timestamp validation: Only process messages within last 5 minutes
      const MESSAGE_AGE_LIMIT = 5 * 60 * 1000; // 5 minutes in milliseconds
      let messageAge = 0;
      if (msg.messageTimestamp) {
        messageAge = Date.now() - (msg.messageTimestamp * 1000);
        if (messageAge > MESSAGE_AGE_LIMIT) {
          // Message is too old, skip processing
          continue;
        }
      }

      // Mark message as processed
      processedMessages.add(msgId);

      // Store message FIRST (before processing)
      // from already defined above in DM block check
      if (msg.key && msg.key.id) {
        if (!store.messages.has(from)) {
          store.messages.set(from, new Map());
        }
        const chatMsgs = store.messages.get(from);
        chatMsgs.set(msg.key.id, msg);

        // Cleanup: Keep only last 20 per chat (reduced from 200)
        if (chatMsgs.size > store.maxPerChat) {
          // Remove oldest messages
          const sortedIds = Array.from(chatMsgs.entries())
            .sort((a, b) => (a[1].messageTimestamp || 0) - (b[1].messageTimestamp || 0))
            .map(([id]) => id);
          for (let i = 0; i < sortedIds.length - store.maxPerChat; i++) {
            chatMsgs.delete(sortedIds[i]);
          }
        }
      }

      // Process command IMMEDIATELY (don't block on other operations)
      handler.handleMessage(sock, msg).catch(err => {
        if (!err.message?.includes('rate-overlimit') &&
          !err.message?.includes('not-authorized')) {
          console.error('Error handling message:', err.message);
        }
      });

      // Do other operations in background (non-blocking)
      setImmediate(async () => {
        if (config.autoRead && from.endsWith('@g.us')) {
          try {
            await sock.readMessages([msg.key]);
          } catch (e) {
            // Silently handle
          }
        }
        if (from.endsWith('@g.us')) {
          try {
            const groupMetadata = await handler.getGroupMetadata(sock, msg.key.remoteJid);
            if (groupMetadata) {
              await handler.handleAntilink(sock, msg, groupMetadata);
            await handler.handleAntipromo(sock, msg, groupMetadata);
            }
          } catch (error) {
            // Silently handle
          }
        }

        // AI Chatbot - inajibu inbox na groups kama binadamu
        try {
          const isGroup = from.endsWith('@g.us');
          const isInbox = from.endsWith('@s.whatsapp.net');
          // getBotSettings() bila owner scope (bot kuu haiwahi kuita
          // runWithOwnerScope) inarudi kwenye '__main__' kiotomatiki — hii
          // ndiyo hali iliyowekwa na commands/owner/chatbot.js kwa bot hii.
          const botSettings = getBotSettings();
          const shouldChat =
            (isGroup && botSettings.chatbotGroup) ||
            (isInbox && botSettings.chatbotInbox);

          if (shouldChat && !msg.key.fromMe) {
            const userText =
              msg.message?.conversation ||
              msg.message?.extendedTextMessage?.text ||
              msg.message?.imageMessage?.caption || '';

            const prefix = config.prefix || '.';
            const isCommand = userText.startsWith(prefix);

            // Groups: jibu tu kama bot ametajwa au quoted
            let canReply = true;
            if (isGroup) {
              const botJid = sock.user?.id?.replace(/:\d+/, '') + '@s.whatsapp.net';
              const mentioned = msg.message?.extendedTextMessage?.contextInfo?.mentionedJid || [];
              const quotedBy = msg.message?.extendedTextMessage?.contextInfo?.participant;
              canReply = mentioned.includes(botJid) || quotedBy === botJid;
            }

            if (userText && !isCommand && canReply) {
              const sender = msg.key.participant || from;
              const userId = sender.split('@')[0];
              await sock.sendPresenceUpdate('composing', from);
              const reply = await groqReply(userId, userText);
              await sock.sendMessage(from, { text: reply }, { quoted: msg });
              await sock.sendPresenceUpdate('paused', from);
            }
          }
        } catch (e) {}

      });
    }
  });

  // Message receipt updates (silently handled, no logging)
  sock.ev.on('message-receipt.update', () => {
    // Silently handle receipt updates
  });

  // Message updates (silently handled, no logging)
  sock.ev.on('messages.update', () => {
    // Silently handle message updates
  });

  // Auto Read Status + React - inasomwa handler.js (LID-aware, anti-duplicate)
  handler.setupAutoStatusViewer(sock);

  // Auto Recording - bot ionekane inafanya recording
  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    if (!config.autoRecording) return;
    for (const msg of messages) {
      const from = msg.key?.remoteJid;
      if (!from || from === 'status@broadcast') continue;
      try {
        await sock.sendPresenceUpdate('recording', from);
        setTimeout(async () => {
          try { await sock.sendPresenceUpdate('paused', from); } catch (e) {}
        }, 3000);
      } catch (e) {}
    }
  });

  // Group participant updates (join/leave)
  sock.ev.on('group-participants.update', async (update) => {
    await handler.handleGroupUpdate(sock, update);
  });

  // Handle errors - suppress common stream errors
  sock.ev.on('error', (error) => {
    const statusCode = error?.output?.statusCode;
    // Suppress verbose output for common stream errors
    if (statusCode === 515 || statusCode === 503 || statusCode === 408) {
      // These are usually temporary connection issues, handled by reconnection
      return;
    }
    console.error('Socket error:', error.message || error);
  });

  return sock;
}
// Start the bot
console.log('🚀 Starting WhatsApp MD Bot...\n');
console.log(`📦 Bot Name: ${config.botName}`);
console.log(`⚡ Prefix: ${config.prefix}`);
const ownerNames = Array.isArray(config.ownerName) ? config.ownerName.join(',') : config.ownerName;
console.log(`👑 Owner: ${ownerNames}\n`);

// Proactively delete Puppeteer cache so it doesn't fill disk on panels
cleanupPuppeteerCache();

(async () => {
  try {
    await loadBaileysBridge();
  } catch (err) {
    console.error('❌ Imeshindwa kupakia @itsliaaa/baileys:', err && err.message ? err.message : err);
    process.exit(1);
    return;
  }
  startBot().catch(err => {
    console.error('❌ Bot ilishindwa kuanza:', err);
    process.exit(1);
  });
  // Website ya wateja (pairing/dashboard/admin) — schema ya Turso, ratiba
  // ya reminder, na kurudisha bots za wateja waliopaired kabla. Haisubiriwi
  // (no await ya block) ili kuchelewa kwake kusiathiri muunganiko wa bot kuu.
  initPairingServer().catch(err => {
    console.error('❌ Pairing server imeshindwa kuanza:', err && err.stack ? err.stack : err);
  });
})();

// ===== KEEP-ALIVE PINGER: kuzuia InfinityFree isisimamishe family site =====
const fetch = require('node-fetch');
const FAMILY_SITE_URL = process.env.FAMILY_SITE_URL || 'https://rusimbamangafamily.kesug.com/keepalive.php';

const MIN_INTERVAL_MS = 10 * 60 * 1000;        // dakika 10
const MAX_INTERVAL_MS = 2 * 60 * 60 * 1000;     // masaa 2

function randomInterval() {
  return Math.floor(Math.random() * (MAX_INTERVAL_MS - MIN_INTERVAL_MS + 1)) + MIN_INTERVAL_MS;
}

function pingFamilySite() {
  fetch(FAMILY_SITE_URL)
    .then(res => console.log(`[KeepAlive] Ping imefanikiwa (status ${res.status}) - ${new Date().toLocaleString('sw-TZ')}`))
    .catch(err => console.error(`[KeepAlive] Ping imeshindwa: ${err.message}`))
    .finally(() => scheduleNextPing());
}

function scheduleNextPing() {
  const nextDelay = randomInterval();
  const nextMinutes = Math.round(nextDelay / 60000);
  console.log(`[KeepAlive] Ping inayofuata baada ya dakika ${nextMinutes}`);
  setTimeout(pingFamilySite, nextDelay);
}

pingFamilySite(); // ping ya kwanza mara moja bot inapoanza (haisubiri random delay)
// ===== MWISHO WA KEEP-ALIVE PINGER =====

// ===== SAHIHI CRON: kuendesha arifa za familia kila dakika 1 (inapita ulinzi wa JS wa InfinityFree) =====
try { require('./utils/sahihiCron').start(); } catch (e) { console.error('[sahihiCron] imeshindwa kuanza:', e.message); }
// ===== MWISHO WA SAHIHI CRON =====

// ===== AUTO-BACKUP: kupokea backup (PUSH) kutoka InfinityFree na kuituma WhatsApp =====
// Sababu: InfinityFree ina ulinzi wa JS anti-bot unaozuia ombi la moja kwa moja
// (fetch/curl) kwenda kwao. Badala ya bot ku-"omba" (pull) backup, sasa InfinityFree
// (kupitia Cron Job yao) ndiyo inayotuma (push) ZIP moja kwa moja kwa bot hii.
// pairing/server.js (website ya wateja — pairing code, dashboard, admin)
// sasa inaendeshwa NDANI ya process hii moja, kwenye HTTP server moja moja
// pamoja na backup/reminder endpoints hapa chini. Kila mteja anatenganishwa
// kwa sessionId yake mwenyewe kwenye Turso (angalia pairing/instanceManager.js),
// hivyo settings za mteja mmoja haziwezi kuathiri mwingine wala bot kuu hii.
const { handlePairingRequest, initPairingServer } = require('./pairing/server');

const http = require('http');

const BACKUP_SECRET = process.env.BACKUP_SECRET || 'badilisha_hii_iwe_secret_ndefu_na_ngumu_kubashiri';
const BACKUP_RECIPIENT = process.env.BACKUP_RECIPIENT || (config.ownerNumber && config.ownerNumber[0]) || null;
const BACKUP_RECEIVE_PATH = '/receive-backup';
// PORT (Railway) INASHINDA daima. SERVER_PORT ni fallback ya Bot-Hosting/Pterodactyl
// (inaweka port ya server yenyewe, mf. 26114). Zote zikikosekana -> 3000.
const HTTP_PORT = process.env.PORT || process.env.SERVER_PORT || 3000;
const MAX_BACKUP_SIZE = 50 * 1024 * 1024; // 50MB - kikomo cha usalama

// ===== REMINDER RELAY: pairing/server.js (mfumo wa wateja, Railway service
// TOFAUTI) inaomba bot kuu (hii) itume ujumbe wa kumbusho la malipo kwa
// namba ya mteja moja kwa moja kutoka namba ya owner (config.ownerNumber),
// badala ya mteja kujitumia ujumbe mwenyewe kwenye bot yake ndogo. Michakato
// hii miwili haishirikiani memory (Railway projects mbili), hivyo mawasiliano
// ni kwa HTTP + secret — endpoint hii ndiyo "mlango" pekee anaoweza kutumia
// pairing server kuamuru bot kuu kutuma ujumbe.
const REMINDER_SECRET = process.env.REMINDER_SECRET || 'badilisha_hii_pia_iwe_secret_ndefu_na_ngumu_kubashiri';
const REMINDER_SEND_PATH = '/api/send-reminder';
const MAX_REMINDER_BODY = 10 * 1024; // 10KB - ujumbe wa maandishi tu, si faili

const backupServer = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url.split('?')[0] === BACKUP_RECEIVE_PATH) {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);
    const secret = urlObj.searchParams.get('secret') || req.headers['x-backup-secret'];

    if (secret !== BACKUP_SECRET) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('FORBIDDEN');
      console.error('[AutoBackup] Ombi la kupokea backup lililokataliwa - secret hailingani.');
      return;
    }

    const chunks = [];
    let totalSize = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      totalSize += chunk.length;
      if (totalSize > MAX_BACKUP_SIZE) {
        rejected = true;
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('TOO_LARGE');
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', async () => {
      if (rejected) return;

      try {
        const buffer = Buffer.concat(chunks);

        if (buffer.length < 1024) {
          console.error(`[AutoBackup] Backup iliyopokelewa ni ndogo sana (${buffer.length} bytes) - imekataliwa.`);
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('TOO_SMALL');
          return;
        }

        if (!BACKUP_RECIPIENT) {
          console.error('[AutoBackup] Hakuna BACKUP_RECIPIENT iliyowekwa - backup haitumwi popote.');
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('NO_RECIPIENT');
          return;
        }
        if (!global.currentSock) {
          console.error('[AutoBackup] Bot bado haijaunganishwa na WhatsApp - backup iliyopokelewa imepotea.');
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('BOT_NOT_READY');
          return;
        }

        const today = new Date().toISOString().slice(0, 10);
        const jid = BACKUP_RECIPIENT.includes('@') ? BACKUP_RECIPIENT : `${BACKUP_RECIPIENT}@s.whatsapp.net`;

        await global.currentSock.sendMessage(jid, {
          document: buffer,
          fileName: `familia_backup_${today}.zip`,
          mimetype: 'application/zip',
          caption: `📦 *Backup ya Kiotomatiki*\n\nTarehe: ${today}\nUkubwa: ${(buffer.length / 1024).toFixed(1)} KB\n\nZip hii ina faili nne: SQL (restore), XLSX, HTML na PDF za database ya Rusimbamanga Family System.`
        });

        console.log(`[AutoBackup] Backup imepokelewa na kutumwa kwa mafanikio kwenda ${jid} - ${new Date().toLocaleString('sw-TZ')}`);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
      } catch (err) {
        console.error(`[AutoBackup] Imeshindwa kutuma backup iliyopokelewa: ${err.message}`);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('ERROR');
      }
    });
    return;
  }

  if (req.method === 'POST' && req.url.split('?')[0] === REMINDER_SEND_PATH) {
    const urlObj = new URL(req.url, `http://${req.headers.host}`);
    const secret = urlObj.searchParams.get('secret') || req.headers['x-reminder-secret'];

    if (secret !== REMINDER_SECRET) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('FORBIDDEN');
      console.error('[ReminderRelay] Ombi la kutuma reminder limekataliwa - secret hailingani.');
      return;
    }

    const chunks = [];
    let totalSize = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      totalSize += chunk.length;
      if (totalSize > MAX_REMINDER_BODY) {
        rejected = true;
        res.writeHead(413, { 'Content-Type': 'text/plain' });
        res.end('TOO_LARGE');
        req.destroy();
      } else {
        chunks.push(chunk);
      }
    });

    req.on('end', async () => {
      if (rejected) return;

      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const to = String(body.to || '').replace(/[^0-9]/g, '');
        const text = String(body.text || '').trim();

        if (!to || !text) {
          res.writeHead(400, { 'Content-Type': 'text/plain' });
          res.end('MISSING_TO_OR_TEXT');
          return;
        }
        if (!global.currentSock) {
          console.error('[ReminderRelay] Bot kuu bado haijaunganishwa na WhatsApp - reminder imepotea.');
          res.writeHead(503, { 'Content-Type': 'text/plain' });
          res.end('BOT_NOT_READY');
          return;
        }

        const jid = `${to}@s.whatsapp.net`;
        await global.currentSock.sendMessage(jid, { text });

        console.log(`[ReminderRelay] Reminder imetumwa kwenda +${to} - ${new Date().toLocaleString('sw-TZ')}`);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('OK');
      } catch (err) {
        console.error(`[ReminderRelay] Imeshindwa kutuma reminder: ${err.message}`);
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end('ERROR');
      }
    });
    return;
  }

  // Health check rahisi, TOFAUTI na website ya wateja (Railway inaweza
  // kuipiga ping hii moja kwa moja ikitaka health check tu).
  if (req.method === 'GET' && req.url.split('?')[0] === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('Bot iko hai.');
    return;
  }

  // Kila kitu kingine (/, /api/pair, /admin.html, /dashboard.html, n.k.)
  // ni cha website ya wateja (pairing) — tunakikabidhi hapa.
  return handlePairingRequest(req, res);
});

backupServer.listen(HTTP_PORT, () => {
  console.log(`[AutoBackup] Tayari kupokea backup kwenye port ${HTTP_PORT}${BACKUP_RECEIVE_PATH}`);
});
// ===== MWISHO WA AUTO-BACKUP =====

// Fuatilia memory kila dakika 5 (inasaidia kujua kama kuna ukuaji au OOM)
setInterval(() => {
  const mb = (n) => Math.round(n / 1048576);
  const m = process.memoryUsage();
  console.log(`[MEM] rss=${mb(m.rss)}MB heap=${mb(m.heapUsed)}MB retryCache=${retryCache.size}`);
}, 5 * 60 * 1000).unref();

// Handle process termination
process.on('uncaughtException', (err) => {
  // Handle ENOSPC errors gracefully without crashing
  if (err.code === 'ENOSPC' || err.errno === -28 || err.message?.includes('no space left on device')) {
    console.error('⚠️ ENOSPC Error: No space left on device. Attempting cleanup...');
    const { cleanupOldFiles } = require('./utils/cleanup');
    cleanupOldFiles();
    console.warn('⚠️ Cleanup completed. Bot will continue but may experience issues until space is freed.');
    return; // Don't crash, just log and continue
  }
  console.error('Uncaught Exception:', err);
});
process.on('unhandledRejection', (err) => {
  // Handle ENOSPC errors gracefully
  if (err.code === 'ENOSPC' || err.errno === -28 || err.message?.includes('no space left on device')) {
    console.warn('⚠️ ENOSPC Error in promise: No space left on device. Attempting cleanup...');
    const { cleanupOldFiles } = require('./utils/cleanup');
    cleanupOldFiles();
    console.warn('⚠️ Cleanup completed. Bot will continue but may experience issues until space is freed.');
    return; // Don't crash, just log and continue
  }

  // Don't spam console with rate limit errors
  if (err.message && err.message.includes('rate-overlimit')) {
    console.warn('⚠️ Rate limit reached. Please slow down your requests.');
    return;
  }
  console.error('Unhandled Rejection:', err);
});

// Kufunga vizuri wakati Railway (au yeyote) anatuma SIGTERM/SIGINT — mfano
// wakati wa deploy mpya. Bila hii, container ya zamani inaendelea kushikilia
// connection za WhatsApp (bot kuu + kila mteja wa pairing) mpaka OS
// iikate kwa nguvu, ambayo huchukua sekunde chache za ziada na kusababisha
// "mgongano wa connection (statusCode 440)" dhidi ya container mpya
// inayoanza wakati huo huo na creds zilezile. Kuzifunga papo hapo hapunguza
// muda wa overlap kati ya container mbili.
let shuttingDown = false;
const gracefulShutdown = async (signal) => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[shutdown] ${signal} imepokewa — kufunga sockets zote kabla ya kuzima...`);
  try {
    mainSock?.ws?.close?.();
    mainSock?.end?.(new Error('shutdown'));
  } catch (e) {
    // Silent
  }
  // Hifadhi creds+keys Turso KABLA ya process.exit — vinginevyo exit(0) inakata flush
  // ya session-db inayoendelea (kuna throttle ya sekunde 5) na restart inapata session chakavu.
  try {
    await Promise.race([
      Promise.resolve(mainDispose && mainDispose()),
      new Promise((r) => setTimeout(r, 4000)),
    ]);
  } catch (e) {
    console.error('[shutdown] imeshindwa kuhifadhi session:', e.message);
  }
  try {
    if (pocketBridgeProcess) {
      pocketBridgeProcess.removeAllListeners('exit'); // usianzishe upya wakati wa shutdown ya makusudi
      pocketBridgeProcess.kill('SIGTERM');
    }
  } catch (e) {
    // Silent
  }
  try {
    const instanceManager = require('./pairing/instanceManager');
    await instanceManager.shutdownAllInstances();
  } catch (e) {
    console.error('[shutdown] imeshindwa kufunga pairing instances:', e.message);
  }
  process.exit(0);
};
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

// Export store for use in commands
module.exports = { store };
