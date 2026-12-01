import {
  makeWASocket,
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import QRCode from 'qrcode';
import { rimraf } from 'rimraf';
import path from 'path';
import pino from 'pino';
import fs from 'fs';
import { queueMessageLog } from './firestoreService.js';

const SESSIONS_DIR = path.resolve('./sessions');
const logger = pino({ level: 'silent' });
const FALLBACK_WA_VERSION = [2, 3000, 1043857760];
const VERSION_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

// 12-hour in-memory cache for fetched WA Web version to prevent spamming version-check requests
const versionCache = {
  version: null,
  isLatest: false,
  timestamp: 0
};
let pendingVersionFetch = null;

// Global strictly In-Memory Maps to eliminate ephemeral Firestore write quota exhaustion
export const activeSockets = new Map(); // userId -> { userId, userEmail, sock, status, phone, qrBase64 }
export const activeQRCodes = new Map(); // userId -> qrCodeBase64 string
export const activeUserStatuses = new Map(); // userId -> { status, phone, qr }

// Backward compatibility alias
export const activeSessions = activeSockets;
export { activeCampaigns } from './campaignManager.js';

function ensureSessionsDir() {
  if (!fs.existsSync(SESSIONS_DIR)) {
    fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  }
}

function getUserSessionDir(userId) {
  ensureSessionsDir();
  return path.join(SESSIONS_DIR, `auth_info_${userId}`);
}

/**
- Removes all local auth directories (current, legacy, and root-level) for a specific userId.
 */
async function clearUserAuthDirs(userId) {
  if (!userId) return;
  const localDir = path.join(SESSIONS_DIR, `auth_info_${userId}`);
  const legacyDir = path.join(SESSIONS_DIR, String(userId));
  const rootAuthDir = path.resolve(`./auth_info_${userId}`);

  for (const dir of [localDir, legacyDir, rootAuthDir]) {
    try {
      if (fs.existsSync(dir)) {
        await rimraf(dir);
      }
    } catch (err) {
      console.warn(`[WhatsApp] Cleanup warning for ${dir}:`, err?.message);
    }
  }
}

/**
- Validates whether creds.json in the auth folder is readable and structurally valid.
 */
function hasValidCredsFile(dir) {
  const credsPath = path.join(dir, 'creds.json');
  if (!fs.existsSync(credsPath)) return false;
  try {
    const raw = fs.readFileSync(credsPath, 'utf8');
    if (!raw || !raw.trim()) return false;
    const parsed = JSON.parse(raw);
    return !!(parsed && typeof parsed === 'object' && parsed.noiseKey && parsed.signedIdentityKey);
  } catch {
    return false;
  }
}

/**
- Dynamically fetches the latest WhatsApp Web version and caches it in memory for 12 hours.
- Deduplicates concurrent fetches and falls back safely on timeout or network failure.
 */
async function resolveWhatsAppVersion() {
  const now = Date.now();
  if (versionCache.version && now - versionCache.timestamp < VERSION_CACHE_TTL_MS) {
    return versionCache.version;
  }

  if (pendingVersionFetch) {
    return await pendingVersionFetch;
  }

  pendingVersionFetch = (async () => {
    try {
      const versionData = await Promise.race([
        fetchLatestBaileysVersion(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Baileys version fetch timeout')), 5000))
      ]);

      let resolvedVersion = versionData?.version;
      let isLatest = Boolean(versionData?.isLatest);

      if (!isLatest) {
        try {
          const waWebData = await Promise.race([
            fetchLatestWaWebVersion(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('WA Web version fetch timeout')), 4000))
          ]);
          if (waWebData?.isLatest && Array.isArray(waWebData.version)) {
            resolvedVersion = waWebData.version;
            isLatest = true;
          }
        } catch {
          // keep versionData.version if WA Web check timed out
        }
      }

      if (Array.isArray(resolvedVersion) && resolvedVersion.length === 3) {
        versionCache.version = resolvedVersion;
        versionCache.isLatest = isLatest;
        versionCache.timestamp = Date.now();
        console.log(`[WhatsApp] Cached WA Web version for 12h: ${resolvedVersion.join('.')} (isLatest: ${isLatest})`);
        return resolvedVersion;
      }
    } catch (err) {
      console.warn('[WhatsApp] Dynamic version fetch failed, using safe fallback:', err?.message);
    }

    return versionCache.version || FALLBACK_WA_VERSION;
  })();

  try {
    return await pendingVersionFetch;
  } finally {
    pendingVersionFetch = null;
  }
}

/**
- Periodic background ping / keep-alive heartbeat interval (every 3 minutes)
- to maintain active connected sockets in Node.js memory. Zero DB writes.
 */
const HEARTBEAT_INTERVAL_MS = 3 * 60 * 1000;
setInterval(async () => {
  for (const [userId, session] of activeSockets.entries()) {
    if (session && session.status === 'connected' && session.sock) {
      try {
        await session.sock.sendPresenceUpdate('available');
        if (session.sock.ws && typeof session.sock.ws.ping === 'function') {
          session.sock.ws.ping();
        }
      } catch (err) {
        // quiet in-memory notice
      }
    }
  }
}, HEARTBEAT_INTERVAL_MS);

/**
- Returns current session status for a specific user strictly from memory.
- Zero Firestore reads/writes.
 */
export async function getSessionStatus(userId) {
  if (!userId) {
    return { status: 'disconnected', qr: null, phone: null };
  }

  const qr = activeQRCodes.get(userId) || null;
  const memStatus = activeUserStatuses.get(userId);
  const session = activeSockets.get(userId);

  let status = memStatus?.status || session?.status || 'disconnected';
  let phone = memStatus?.phone || session?.phone || null;

  if (!phone && session?.sock?.user?.id) {
    phone = session.sock.user.id.split(':')[0] || session.sock.user.id;
  }

  // If QR code is present and status is not connected, reflect 'qr'
  if (qr && status !== 'connected') {
    status = 'qr';
  }

  return {
    status,
    qr: status === 'connected' ? null : qr,
    phone
  };
}

/**
- Core WhatsApp Session Starter and Manager (Per-User Isolated, In-Memory Ephemeral Data)
 */
export async function startWhatsAppSession(userId, options = {}) {
  if (!userId) throw new Error('User ID is required to start a WhatsApp session');

  ensureSessionsDir();
  const {
    forceFresh = true,
    isRestart = false,
    maxWaitMs = 15000,
    restartCount = 0,
    retryCount = 0,
    userEmail = null
  } = options;

  let sessionEntry = activeSockets.get(userId);

  if (isRestart && sessionEntry) {
    console.log(`[WhatsApp] In-memory socket restart (code 515) for user ${userId} (attempt ${restartCount + 1})...`);
    try {
      sessionEntry.sock?.ws?.close();
    } catch (e) {}
    sessionEntry.sock = null;
    sessionEntry.status = 'connecting';
    if (userEmail) sessionEntry.userEmail = userEmail;
    activeUserStatuses.set(userId, { status: 'connecting', phone: sessionEntry.phone || null, qr: null });
  } else {
    // Terminate existing socket if any for this user
    if (sessionEntry) {
      try {
        sessionEntry.sock?.ws?.close();
        sessionEntry.sock?.end?.(undefined);
      } catch (e) {}
      activeSockets.delete(userId);
    }

    activeQRCodes.delete(userId);

    const localDir = getUserSessionDir(userId);
    if (forceFresh) {
      await clearUserAuthDirs(userId);
      fs.mkdirSync(localDir, { recursive: true });
    } else if (fs.existsSync(path.join(localDir, 'creds.json')) && !hasValidCredsFile(localDir)) {
      console.warn(`[WhatsApp] Detected corrupted creds.json for user ${userId}. Clearing stale auth folder.`);
      await clearUserAuthDirs(userId);
      fs.mkdirSync(localDir, { recursive: true });
    }

    sessionEntry = {
      userId,
      userEmail: userEmail || sessionEntry?.userEmail || null,
      sock: null,
      status: 'connecting',
      qrBase64: null,
      phone: null
    };
    activeSockets.set(userId, sessionEntry);
    activeUserStatuses.set(userId, { status: 'connecting', phone: null, qr: null });
  }

  // Local filesystem multi-file auth state (zero Firestore writes)
  const localDir = getUserSessionDir(userId);
  fs.mkdirSync(localDir, { recursive: true });
  const { state, saveCreds } = await useMultiFileAuthState(localDir);

  // Fetch latest WhatsApp Web version with safe timeout & modern fallback
  const version = await resolveWhatsAppVersion();

  return new Promise((resolve, reject) => {
    let resolved = false;
    let sockRef = null;

    const finalize = (payload) => {
      if (!resolved) {
        resolved = true;
        clearTimeout(safetyTimeout);
        resolve(payload);
      }
    };

    const safetyTimeout = setTimeout(async () => {
      if (resolved) return;

      const currentQR = activeQRCodes.get(userId) || sessionEntry.qrBase64 || null;
      if (currentQR) {
        finalize({ status: 'qr', qr: currentQR, phone: sessionEntry.phone || null });
        return;
      }

      if (sessionEntry.status === 'connected') {
        finalize({ status: 'connected', qr: null, phone: sessionEntry.phone || null });
        return;
      }

      console.warn(`[WhatsApp] Session initialization timed out after ${maxWaitMs}ms for user ${userId}. Resetting state.`);
      try {
        sockRef?.ws?.close();
        sockRef?.end?.(undefined);
      } catch (e) {}

      if (activeSockets.get(userId) === sessionEntry) {
        activeSockets.delete(userId);
        activeQRCodes.delete(userId);
        activeUserStatuses.set(userId, { status: 'disconnected', phone: null, qr: null });
      }
      sessionEntry.status = 'disconnected';
      sessionEntry.sock = null;

      await clearUserAuthDirs(userId);

      finalize({
        status: 'disconnected',
        qr: null,
        phone: null,
        error: 'Session initialization timed out. Please try again.'
      });
    }, maxWaitMs);

    try {
        const sock = makeWASocket({
        version,
        browser: ['Ubuntu', 'Chrome', '122.0.6261.128'], // استخدام بصمة متصفح سطح مكتب مستقرة وغير محظورة
        auth: state,
        printQRInTerminal: false,
        logger,
        syncFullHistory: false,
        connectTimeoutMs: 30000,
        keepAliveIntervalMs: 25000,
        defaultQueryTimeoutMs: 30000,
        markOnlineOnConnect: false
      });

      sockRef = sock;
      sessionEntry.sock = sock;

      // Guard WebSocket 'error' events so handshake failures (e.g. 405) never crash Node.js
      if (sock.ws && typeof sock.ws.on === 'function') {
        sock.ws.on('error', (wsErr) => {
          console.warn(`[WhatsApp] WebSocket error caught gracefully for user ${userId}:`, wsErr?.message || wsErr);
        });
      }

      sock.ev.on('creds.update', async () => {
        try {
          await saveCreds();
        } catch (err) {
          console.warn(`[WhatsApp] saveCreds warning for ${userId}:`, err?.message);
        }
      });

      sock.ev.on('connection.update', async (update) => {
        try {
          if (activeSockets.get(userId) !== sessionEntry || sessionEntry.sock !== sock) {
            return;
          }

          const { connection, lastDisconnect, qr } = update;

          if (qr) {
            try {
              const qrBase64 = await QRCode.toDataURL(qr);
              sessionEntry.status = 'qr';
              sessionEntry.qrBase64 = qrBase64;
              
              activeQRCodes.set(userId, qrBase64);
              activeUserStatuses.set(userId, { status: 'qr', phone: null, qr: qrBase64 });
              console.log(`[WhatsApp] In-memory QR code ready for user ${userId}`);

              finalize({ status: 'qr', qr: qrBase64 });
            } catch (err) {
              console.error(`[WhatsApp] QR generation error for ${userId}:`, err);
            }
          }

          if (connection === 'open') {
            const rawPhone = sock.user?.id ? (sock.user.id.split(':')[0] || sock.user.id) : null;
            console.log(`[WhatsApp] Connected successfully for user ${userId} (Phone: ${rawPhone})`);
            
            sessionEntry.status = 'connected';
            sessionEntry.qrBase64 = null;
            sessionEntry.phone = rawPhone;
            sessionEntry.sock = sock;
            sessionEntry.user = sock.user;
            sessionEntry.sendMessage = (jid, content, opts) => sock.sendMessage(jid, content, opts);
            
            activeSockets.set(userId, sessionEntry);

            activeQRCodes.delete(userId);
            activeUserStatuses.set(userId, { status: 'connected', phone: rawPhone, qr: null });

            finalize({ status: 'connected', phone: rawPhone });
          }

          if (connection === 'close') {
            const error = lastDisconnect?.error;
            const statusCode =
              error?.output?.statusCode ||
              error?.output?.payload?.statusCode ||
              error?.statusCode;

            if (statusCode === 405) {
              console.warn(
                `[WhatsApp] WARNING: Connection rejected with StatusCode 405 for user ${userId} (${error?.message || 'Connection Failure'}). Clearing session state safely so QR generation can be retried without crashing.`
              );
              versionCache.timestamp = 0;
            } else {
              console.log(`[WhatsApp] Connection closed for user ${userId}. StatusCode: ${statusCode}`);
            }

            if ((statusCode === 515 || statusCode === DisconnectReason.restartRequired) && restartCount < 2) {
              console.log(`[WhatsApp] Disconnect code 515 for user ${userId}. Restarting in memory...`);
              sessionEntry.status = 'connecting';
              activeUserStatuses.set(userId, { status: 'connecting', phone: sessionEntry.phone || null, qr: null });
              
              startWhatsAppSession(userId, {
                forceFresh: false,
                isRestart: true,
                maxWaitMs,
                restartCount: restartCount + 1,
                retryCount,
                userEmail: sessionEntry.userEmail
              }).then((res) => {
                finalize(res);
              }).catch((err) => {
                console.error(`[WhatsApp] Restart error for ${userId}:`, err);
                finalize({ status: 'disconnected', qr: null, error: err?.message || 'Restart failed' });
              });
              return;
            }

            const isStaleOrInvalidAuth =
              statusCode === 401 ||
              statusCode === DisconnectReason.loggedOut ||
              statusCode === 403 ||
              statusCode === 405 ||
              statusCode === 500 ||
              statusCode === DisconnectReason.badSession ||
              (!forceFresh && statusCode !== 515);

            if (isStaleOrInvalidAuth) {
              console.log(`[WhatsApp] Clearing stale/invalid auth folder for user ${userId} (code: ${statusCode}).`);
              await clearUserAuthDirs(userId);

              if (!forceFresh && statusCode !== 401 && statusCode !== DisconnectReason.loggedOut && retryCount < 1) {
                console.log(`[WhatsApp] Auto-recovering from stale session for ${userId} by generating a fresh QR code...`);
                startWhatsAppSession(userId, {
                  forceFresh: true,
                  isRestart: false,
                  maxWaitMs,
                  retryCount: retryCount + 1,
                  userEmail: sessionEntry.userEmail
                })
                  .then((res) => finalize(res))
                  .catch((err) => finalize({ status: 'disconnected', qr: null, error: err?.message }));
                return;
              }
            }

            try {
              sock?.ws?.close();
              sock?.end?.(undefined);
            } catch (e) {}

            sessionEntry.status = 'disconnected';
            sessionEntry.qrBase64 = null;
            sessionEntry.phone = null;
            sessionEntry.sock = null;

            activeSockets.delete(userId);
            activeQRCodes.delete(userId);
            activeUserStatuses.set(userId, { status: 'disconnected', phone: null, qr: null });

            const closeMessage =
              statusCode === 405
                ? 'WhatsApp connection rejected (StatusCode 405). Session reset safely—please click "Generate My QR Code" to try again.'
                : `Socket closed (${statusCode || 'unknown'})`;

            finalize({
              status: 'disconnected',
              qr: null,
              error: closeMessage
            });
          }
        } catch (handlerErr) {
          console.warn(`[WhatsApp] Caught unexpected error in connection.update for user ${userId}:`, handlerErr?.message || handlerErr);
          sessionEntry.status = 'disconnected';
          sessionEntry.qrBase64 = null;
          sessionEntry.phone = null;
          sessionEntry.sock = null;
          activeSockets.delete(userId);
          activeQRCodes.delete(userId);
          activeUserStatuses.set(userId, { status: 'disconnected', phone: null, qr: null });
          finalize({
            status: 'disconnected',
            qr: null,
            error: handlerErr?.message || 'WhatsApp connection error. Please try generating a QR code again.'
          });
        }
      });

      sock.ev.on('messages.upsert', async (m) => {
        if (m.type === 'notify') {
          for (const msg of m.messages) {
            if (msg.key?.fromMe) {
              queueMessageLog({
                userId,
                remoteJid: msg.key.remoteJid,
                messageId: msg.key.id,
                status: 'sent'
              });
            }
          }
        }
      });
    } catch (err) {
      clearTimeout(safetyTimeout);
      sessionEntry.status = 'disconnected';
      activeSockets.delete(userId);
      activeQRCodes.delete(userId);
      activeUserStatuses.set(userId, { status: 'disconnected', phone: null, qr: null });
      reject(err);
    }
  });
}

export async function startFreshSession(userId, options = {}) {
  return await startWhatsAppSession(userId, { forceFresh: true, ...options });
}

export const startSession = startFreshSession;

export async function disconnectWhatsAppSession(userId) {
  if (!userId) return { status: 'disconnected', message: 'No user ID specified' };

  const session = activeSockets.get(userId);
  if (session) {
    if (session.sock) {
      try {
        await session.sock.logout().catch(() => {});
      } catch (err) {}
      try {
        session.sock.ws?.close();
        session.sock.end?.(undefined);
      } catch (err) {}
    }
    activeSockets.delete(userId);
  }

  activeQRCodes.delete(userId);
  activeUserStatuses.set(userId, { status: 'disconnected', phone: null, qr: null });

  await clearUserAuthDirs(userId);
  console.log(`[WhatsApp] Deleted local auth directory for user: ${userId}`);

  return { status: 'disconnected', message: 'Session disconnected and auth cleared' };
}

export const resetSession = disconnectWhatsAppSession;
export const logoutSession = disconnectWhatsAppSession;

export function isUserConnecting(userId) {
  const session = activeSockets.get(userId);
  const userStatus = activeUserStatuses.get(userId);
  return (session?.status === 'connecting') || (userStatus?.status === 'connecting');
}

export function isWhatsAppConnectingOrInitializing() {
  for (const s of activeSockets.values()) {
    if (s && s.status === 'connecting') {
      return true;
    }
  }
  return false;
}

export function isUserConnected(userId) {
  const session = activeSockets.get(userId);
  return !!(session && session.sock && session.status === 'connected');
}

function isSessionReady(session) {
  return !!(
    session &&
    ((session.status === 'connected' && session.sock) ||
      typeof session.sendMessage === 'function' ||
      typeof session.sock?.sendMessage === 'function')
  );
}

export function getConnectedSession(userId, userEmail = null) {
  if (!userId && !userEmail) {
    return null;
  }

  if (userId) {
    const exactSession = activeSockets.get(userId);
    if (isSessionReady(exactSession)) {
      return exactSession;
    }
  }

  const normalizedId = userId ? String(userId).toLowerCase() : null;
  const normalizedEmail = userEmail ? String(userEmail).toLowerCase() : null;
  const isSuperAdminIdentity =
    normalizedId === 'super-admin' ||
    normalizedId === 'mahmoud.alkhateeb@money.jo' ||
    normalizedEmail === 'mahmoud.alkhateeb@money.jo';

  for (const [key, val] of activeSockets.entries()) {
    const keyLower = String(key).toLowerCase();
    const valEmailLower = val?.userEmail ? String(val.userEmail).toLowerCase() : null;

    const matchesSameUser =
      (normalizedId && keyLower === normalizedId) ||
      (normalizedEmail && (keyLower === normalizedEmail || valEmailLower === normalizedEmail)) ||
      (isSuperAdminIdentity &&
        (keyLower === 'super-admin' ||
          keyLower === 'mahmoud.alkhateeb@money.jo' ||
          valEmailLower === 'mahmoud.alkhateeb@money.jo'));

    if (matchesSameUser && isSessionReady(val)) {
      return val;
    }
  }

  if (userId) {
    const localDir = getUserSessionDir(userId);
    const existing = activeSockets.get(userId);
    if (hasValidCredsFile(localDir) && (!existing || existing.status === 'disconnected')) {
      console.log(`[WhatsApp] Auto-rehydrating existing session on disk for user ${userId}...`);
      startWhatsAppSession(userId, { forceFresh: false, userEmail }).catch(err => {
        console.warn(`[WhatsApp] Rehydration notice for ${userId}:`, err?.message);
      });
    }
  }

  return null;
}

export async function sendWhatsAppMessageDirect(userId, to, message, userEmail = null) {
  const session = getConnectedSession(userId, userEmail);
  const actualSock = session?.sock || (typeof session?.sendMessage === 'function' ? session : null);

  if (!session || !actualSock) {
    throw new Error(`WhatsApp session not connected for this user (${userId || 'unknown'})`);
  }

  if (message === undefined || message === null || typeof message !== 'string' || !message.trim()) {
    throw new Error('Message text cannot be empty or undefined');
  }

  try {
    const formattedPhone = to.replace(/[^0-9]/g, '');
    const jid = `${formattedPhone}@s.whatsapp.net`;
    const textToSend = message.trim();

    const result = await actualSock.sendMessage(jid, { text: textToSend });
    return { success: true, messageId: result?.key?.id || result?.id || `msg_${Date.now()}` };
  } catch (err) {
    console.error(`[WhatsApp] Send message error for user ${userId} to ${to}:`, err?.message || err);
    throw new Error('Failed to send WhatsApp message: ' + (err?.message || 'Unknown error'));
  }
}

export async function sendWhatsAppMessage(userId, to, message, userEmail = null) {
  return await sendWhatsAppMessageDirect(userId, to, message, userEmail);
}

export async function autoRestoreSessions() {
  ensureSessionsDir();
  try {
    const entries = fs.readdirSync(SESSIONS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const dirName = entry.name;
        const dirPath = path.join(SESSIONS_DIR, dirName);
        if (fs.existsSync(path.join(dirPath, 'creds.json'))) {
          let userId = dirName;
          if (dirName.startsWith('auth_info_')) {
            userId = dirName.replace('auth_info_', '');
          }
          if (!hasValidCredsFile(dirPath)) {
            console.warn(`[WhatsApp] Skipping & cleaning corrupted saved session on boot: ${dirName}`);
            await clearUserAuthDirs(userId);
            continue;
          }
          if (userId && !activeSockets.has(userId)) {
            console.log(`[WhatsApp] Auto-restoring saved session for user: ${userId}`);
            startWhatsAppSession(userId, { forceFresh: false }).catch(err => {
              console.warn(`[WhatsApp] Auto-restore notice for ${userId}:`, err?.message);
            });
          }
        }
      }
    }
    console.log('[WhatsApp] Server booted. Saved sessions scanned and active in memory.');
  } catch (err) {
    console.warn('[WhatsApp] autoRestoreSessions warning:', err?.message);
  }
}
