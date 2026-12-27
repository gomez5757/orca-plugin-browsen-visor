import { execFile } from 'node:child_process';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getMessages, resolveLocale, t } from './i18n.mjs';

const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url));
const PANEL_HTML_PATH = join(PLUGIN_DIR, 'panel.html');

const HANDSHAKE = {
  minVersion: 1,
  maxVersion: 2,
  capabilities: { features: [], security: [] },
};
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const FRAME_HEADER_BYTES = 28;
const MAX_WS_PAYLOAD = 4 * 1024 * 1024;
const MAX_BINARY_FRAME_BYTES = 250_000; // Fits safely inside Orca's 256 KiB post limit with metadata.
const MAX_BASE64_FRAME_CHARS = 225_000;
const FRAME_WINDOW_MS = 10_000;
const MAX_FRAME_POSTS_PER_WINDOW = 160; // Leaves 40 slots for state/meta/control inside Orca's 200/10s cap.
const RECONNECT_DELAYS = [500, 1000, 2000, 4000, 8000, 15_000, 30_000];
const FOLLOW_COOLDOWN_MS = 5000;
const NATIVE_HOST_HINT = process.platform === 'win32'
  ? '%LOCALAPPDATA%\\Browsen\\native-host'
  : '~/.browsen/native-host';

let orcaApi;
let settingsSubscription = null;
let languageSetting = 'auto';
let preferredClientLocales = null;
let currentLocale = resolveLocale(languageSetting);
let peer = null;
let connecting = false;
let connectAttempt = 0;
let reconnectTimer = null;
let idleCloseTimer = null;
let resizeTimer = null;
let ackPaceTimer = null;
const activePanels = new Set();

// Minimal RFC 6455 loopback server (1-hop binary extension stream + optional 60fps embedded-browser viewer).
let httpServer = null;
let wsPort = 0;
let extToken = '';
let uiToken = '';
let cookieSecret = '';
let extSocket = null;
const fastClients = new Set();

let browsers = [];
let panicActive = false;
let lastError = null;
const tabsByKey = new Map();

let selectedBrowser = '';
let selectedProfile;
let watchedTabId = null;
let controlOwner = 'none';
let followAgent = true;
let fitMode = 'fit';
let autoZoom = true;
let zoom = 1.0;
let panelWidth = 900;
let panelHeight = 760;
let viewWidth = 900;
let viewHeight = 760;
let dpr = 1.25;
let quality = 64;
let resScale = 1.0;
let lastQualityChangeAt = 0;
let lastUserInputAt = 0;
let pendingWatchMeta = null;
let framePostTimes = [];
let sizeSamples = [];
let lastBinaryFrame = null;

const browserKey = (browser, profile) => `${String(browser || '').toLowerCase()}|${profile || ''}`;

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length || !a.length) return false;
  return timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function hasAnyClient() {
  return activePanels.size > 0 || fastClients.size > 0;
}

function targetFps() {
  return fastClients.size > 0 ? 60 : 19;
}

// --- Minimal zero-dependency RFC 6455 WebSocket helpers ---
function wsFrameHeader(opcode, length) {
  if (length < 126) {
    return Buffer.from([0x80 | opcode, length]);
  }
  if (length < 65536) {
    const h = Buffer.allocUnsafe(4);
    h[0] = 0x80 | opcode;
    h[1] = 126;
    h.writeUInt16BE(length, 2);
    return h;
  }
  const h = Buffer.allocUnsafe(10);
  h[0] = 0x80 | opcode;
  h[1] = 127;
  h.writeBigUInt64BE(BigInt(length), 2);
  return h;
}

function wsSend(socket, opcode, payload) {
  if (!socket || socket.destroyed || !socket.writable) return false;
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  socket.write(wsFrameHeader(opcode, buf.length));
  if (buf.length) socket.write(buf);
  return true;
}

function wsSendText(socket, obj) {
  return wsSend(socket, 0x1, Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj), 'utf8'));
}

function wsSendBinary(socket, buf) {
  if (!socket || socket.destroyed || !socket.writable || socket.writableLength > 512 * 1024) return false;
  return wsSend(socket, 0x2, buf);
}

function attachWsParser(socket, onMessage, onClose) {
  let buffer = Buffer.alloc(0);
  let fragOpcode = 0;
  let fragChunks = [];
  let fragBytes = 0;
  let closed = false;

  const finish = () => {
    if (closed) return;
    closed = true;
    buffer = Buffer.alloc(0);
    fragChunks = [];
    onClose();
  };

  socket.setNoDelay(true);
  socket.on('error', finish);
  socket.on('close', finish);
  socket.on('end', finish);

  socket.on('data', chunk => {
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    while (buffer.length >= 2) {
      const b0 = buffer[0];
      const b1 = buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buffer.length < 4) return;
        len = buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buffer.length < 10) return;
        const big = buffer.readBigUInt64BE(2);
        if (big > BigInt(MAX_WS_PAYLOAD)) { socket.destroy(); return; }
        len = Number(big);
        offset = 10;
      }
      if (len > MAX_WS_PAYLOAD || !masked) { socket.destroy(); return; }
      const total = offset + 4 + len;
      if (buffer.length < total) return;

      const mask0 = buffer[offset];
      const mask1 = buffer[offset + 1];
      const mask2 = buffer[offset + 2];
      const mask3 = buffer[offset + 3];
      const payload = Buffer.allocUnsafe(len);
      const start = offset + 4;
      for (let i = 0; i < len; i++) {
        const m = (i & 3) === 0 ? mask0 : (i & 3) === 1 ? mask1 : (i & 3) === 2 ? mask2 : mask3;
        payload[i] = buffer[start + i] ^ m;
      }
      buffer = buffer.subarray(total);

      if (opcode === 0x8) {
        wsSend(socket, 0x8, Buffer.alloc(0));
        socket.end();
        return;
      }
      if (opcode === 0x9) {
        wsSend(socket, 0xa, payload);
        continue;
      }
      if (opcode === 0xa) continue;

      if (opcode !== 0x0) {
        if (fin) {
          onMessage(opcode, payload);
        } else {
          fragOpcode = opcode;
          fragChunks = [payload];
          fragBytes = payload.length;
        }
      } else {
        fragBytes += payload.length;
        if (fragBytes > MAX_WS_PAYLOAD) { socket.destroy(); return; }
        fragChunks.push(payload);
        if (fin) {
          const full = Buffer.concat(fragChunks, fragBytes);
          const op = fragOpcode;
          fragOpcode = 0;
          fragChunks = [];
          fragBytes = 0;
          onMessage(op, full);
        }
      }
    }
  });
}

function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) out[part.slice(0, idx).trim()] = part.slice(idx + 1).trim();
  }
  return out;
}

async function ensureLocalServer() {
  if (httpServer && wsPort) return;
  extToken = randomBytes(32).toString('hex');
  uiToken = randomBytes(32).toString('hex');
  cookieSecret = randomBytes(32).toString('hex');

  httpServer = createServer((req, res) => {
    const url = new URL(req.url || '/', `http://127.0.0.1:${wsPort || 80}`);
    if (url.pathname === '/viewer') {
      const tok = url.searchParams.get('token');
      if (tok && safeEqual(tok, uiToken)) {
        res.writeHead(302, {
          Location: '/viewer',
          'Set-Cookie': `bv_sid=${cookieSecret}; HttpOnly; SameSite=Strict; Path=/`,
          'Cache-Control': 'no-store',
        });
        res.end();
        return;
      }
      const cookies = parseCookies(req.headers.cookie);
      if (!safeEqual(cookies.bv_sid, cookieSecret)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden');
        return;
      }
      try {
        const html = readFileSync(PANEL_HTML_PATH, 'utf8');
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
      } catch {
        res.writeHead(500);
        res.end('Panel HTML missing');
      }
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  httpServer.on('upgrade', (req, socket) => {
    const remote = socket.remoteAddress || '';
    if (remote !== '127.0.0.1' && remote !== '::ffff:127.0.0.1' && remote !== '::1') {
      socket.destroy();
      return;
    }
    const wsKey = req.headers['sec-websocket-key'];
    if (typeof wsKey !== 'string' || !wsKey) {
      socket.destroy();
      return;
    }
    const url = new URL(req.url || '/', `http://127.0.0.1:${wsPort}`);
    const accept = createHash('sha1').update(wsKey + WS_GUID).digest('base64');

    if (url.pathname === '/ext') {
      const tok = url.searchParams.get('token') || '';
      if (!safeEqual(tok, extToken)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      if (extSocket && extSocket !== socket) {
        try { extSocket.destroy(); } catch { /* ignore */ }
      }
      extSocket = socket;
      attachWsParser(
        socket,
        (opcode, payload) => {
          if (opcode === 0x2) handleBinaryExtensionFrame(payload);
        },
        () => {
          if (extSocket === socket) extSocket = null;
        },
      );
      return;
    }

    if (url.pathname === '/ws') {
      const origin = req.headers.origin || '';
      const cookies = parseCookies(req.headers.cookie);
      if (origin !== `http://127.0.0.1:${wsPort}` || !safeEqual(cookies.bv_sid, cookieSecret)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n'
        + 'Upgrade: websocket\r\n'
        + 'Connection: Upgrade\r\n'
        + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      clearTimeout(idleCloseTimer);
      idleCloseTimer = null;
      const wasEmpty = fastClients.size === 0;
      fastClients.add(socket);
      wsSendText(socket, { event: 'state', payload: currentUiSnapshot() });
      if (lastBinaryFrame) wsSendBinary(socket, lastBinaryFrame);
      if (!peer && !connecting) void connectBridgeNow();
      else if (wasEmpty && watchedTabId !== null) requestWatch(watchedTabId);

      attachWsParser(
        socket,
        (opcode, payload) => {
          if (opcode !== 0x1) return;
          let msg;
          try { msg = JSON.parse(payload.toString('utf8')); } catch { return; }
          if (msg.type === 'input') handleInputMessage(msg);
          else if (msg.type === 'cmd') void handleCommand(msg).catch(() => undefined);
          else if (msg.type === 'resize') handleResize(msg);
        },
        () => {
          fastClients.delete(socket);
          if (fastClients.size === 0 && watchedTabId !== null && activePanels.size > 0) {
            requestWatch(watchedTabId);
          }
          scheduleIdleDisconnect();
        },
      );
      return;
    }

    socket.destroy();
  });

  await new Promise((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address();
      wsPort = typeof addr === 'object' && addr ? addr.port : 0;
      resolve();
    });
  });
}

function stopLocalServer() {
  clearTimeout(ackPaceTimer);
  ackPaceTimer = null;
  if (extSocket) {
    try { extSocket.destroy(); } catch { /* ignore */ }
    extSocket = null;
  }
  for (const s of fastClients) {
    try { s.destroy(); } catch { /* ignore */ }
  }
  fastClients.clear();
  if (httpServer) {
    try { httpServer.close(); } catch { /* ignore */ }
    httpServer = null;
  }
  wsPort = 0;
  lastBinaryFrame = null;
}

function sendExtAck(tabId, seq, delayMs = 0) {
  if (!extSocket || extSocket.destroyed) return;
  if (delayMs <= 0) {
    clearTimeout(ackPaceTimer);
    ackPaceTimer = null;
    wsSendText(extSocket, { op: 'ack', tabId, seq });
    return;
  }
  clearTimeout(ackPaceTimer);
  ackPaceTimer = setTimeout(() => {
    ackPaceTimer = null;
    if (extSocket && !extSocket.destroyed && watchedTabId === tabId) {
      wsSendText(extSocket, { op: 'ack', tabId, seq });
    }
  }, delayMs);
}

function broadcastEvent(event, payload) {
  if (orcaApi && activePanels.size > 0) {
    orcaApi.panels.post(event, payload);
  }
  if (fastClients.size > 0) {
    const text = JSON.stringify({ event, payload });
    for (const s of fastClients) wsSendText(s, text);
  }
}

function pruneFrameBudget(now) {
  let drop = 0;
  while (drop < framePostTimes.length && now - framePostTimes[drop] >= FRAME_WINDOW_MS) drop++;
  if (drop > 0) framePostTimes.splice(0, drop);
}

function nextBudgetDelayMs() {
  const now = Date.now();
  pruneFrameBudget(now);
  if (framePostTimes.length < MAX_FRAME_POSTS_PER_WINDOW) return 0;
  return Math.max(25, FRAME_WINDOW_MS - (now - framePostTimes[0]) + 5);
}

function adjustBinaryQuality(byteLen) {
  sizeSamples.push(byteLen);
  if (sizeSamples.length > 8) sizeSamples.shift();
  const now = Date.now();
  if (now - lastQualityChangeAt < 2500 || sizeSamples.length < 4) return;
  const avg = sizeSamples.reduce((a, b) => a + b, 0) / sizeSamples.length;
  let nextQ = quality;
  let nextScale = resScale;
  if (avg > 180_000) {
    if (quality > 38) nextQ = Math.max(38, quality - 10);
    else if (resScale > 0.65) nextScale = Math.max(0.65, Math.round((resScale - 0.15) * 100) / 100);
  } else if (avg < 85_000) {
    if (resScale < 1.0) nextScale = Math.min(1.0, Math.round((resScale + 0.15) * 100) / 100);
    else if (quality < 72) nextQ = Math.min(72, quality + 6);
  }
  if (nextQ !== quality || nextScale !== resScale) {
    quality = nextQ;
    resScale = nextScale;
    lastQualityChangeAt = now;
    if (watchedTabId !== null) requestWatch(watchedTabId);
  }
}

function handleBinaryExtensionFrame(packet) {
  if (!Buffer.isBuffer(packet) || packet.length <= FRAME_HEADER_BYTES) return;
  if (packet[0] !== 1) return; // JPEG frame
  const tabId = packet.readUInt32LE(4);
  const seq = packet.readUInt32LE(8);
  const w = packet.readUInt16LE(12);
  const h = packet.readUInt16LE(14);
  const vw = packet.readUInt16LE(16);
  const vh = packet.readUInt16LE(18);
  const ts = packet.readDoubleLE(20);
  if (tabId !== watchedTabId) {
    sendExtAck(tabId, seq, 0);
    return;
  }

  lastBinaryFrame = packet;
  const jpegLen = packet.length - FRAME_HEADER_BYTES;

  // 1) Embedded-browser 60fps clients: zero-copy binary fan-out, immediate ack.
  if (fastClients.size > 0) {
    for (const s of fastClients) wsSendBinary(s, packet);
    sendExtAck(tabId, seq, 0);
  }

  // 2) Orca right-sidebar panel: exact ArrayBuffer over structured clone (no base64, no JSON).
  if (orcaApi && activePanels.size > 0) {
    if (jpegLen > MAX_BINARY_FRAME_BYTES) {
      if (quality > 35) quality = Math.max(35, quality - 10);
      else if (resScale > 0.55) resScale = Math.max(0.55, Math.round((resScale - 0.15) * 100) / 100);
      lastQualityChangeAt = Date.now();
      requestWatch(watchedTabId);
      if (fastClients.size === 0) sendExtAck(tabId, seq, 60);
      return;
    }
    adjustBinaryQuality(jpegLen);
    const delay = nextBudgetDelayMs();
    if (delay > 0) {
      if (fastClients.size === 0) sendExtAck(tabId, seq, Math.min(delay, 90));
      return;
    }
    framePostTimes.push(Date.now());
    // Exact-sized standalone ArrayBuffer: Orca's byte counter measures buffer.byteLength.
    const exact = new Uint8Array(jpegLen);
    exact.set(packet.subarray(FRAME_HEADER_BYTES));
    orcaApi.panels.post('frame', { tabId, seq, w, h, vw, vh, ts, buf: exact.buffer });
    if (fastClients.size === 0) sendExtAck(tabId, seq, 0);
  }
}

function nativeHostRoots() {
  const roots = [];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    roots.push(join(process.env.LOCALAPPDATA, 'Browsen', 'native-host'));
  }
  const home = homedir();
  if (home) {
    roots.push(join(home, '.browsen', 'native-host'));
  }
  return roots;
}

async function loadNativeHost() {
  for (const root of nativeHostRoots()) {
    try {
      const activePath = join(root, 'active.json');
      if (!existsSync(activePath)) continue;
      const active = JSON.parse(readFileSync(activePath, 'utf8'));
      if (!active?.release || !/^release-[a-z0-9]+$/i.test(active.release)) continue;
      const entry = join(root, active.release, 'dist', 'index.js');
      if (!existsSync(entry)) continue;
      const mod = await import(pathToFileURL(entry).href);
      if (typeof mod?.connectBridge === 'function') return mod;
    } catch { /* Try next candidate root. */ }
  }
  throw new Error('NATIVE_HOST_NOT_FOUND');
}

function sendBridge(msg) {
  if (!peer) return;
  void peer.send(msg).catch(() => {
    disconnectBridge();
    scheduleReconnect();
  });
}

function currentSelection() {
  const wanted = browsers.find(b => selectedBrowser && b.browser === selectedBrowser && (!selectedProfile || b.profile === selectedProfile))
    ?? browsers.find(b => b.browser === 'chrome')
    ?? browsers.find(b => b.browser === 'brave')
    ?? browsers[0];
  if (wanted) {
    selectedBrowser = wanted.browser;
    selectedProfile = wanted.profile;
  }
  return wanted;
}

function normalizeClientLocales(input) {
  if (!input || typeof input !== 'object') return null;
  if (Array.isArray(input.locales)) {
    const list = input.locales.filter(item => typeof item === 'string' && item.trim()).slice(0, 8);
    if (list.length) return list;
  }
  if (typeof input.locale === 'string' && input.locale.trim()) {
    return [input.locale.trim()];
  }
  return null;
}

function localizedErrorText(code) {
  if (code === 'NATIVE_HOST_NOT_FOUND') return t(currentLocale, 'nativeHostNotFoundTitle');
  if (code === 'DAEMON_UNAVAILABLE') return t(currentLocale, 'errDaemonUnavailable');
  return null;
}

function refreshLocale(nextSetting = languageSetting, nextClientLocales = preferredClientLocales) {
  languageSetting = typeof nextSetting === 'string' && nextSetting.trim() ? nextSetting.trim() : 'auto';
  if (nextClientLocales) preferredClientLocales = nextClientLocales;
  const resolved = resolveLocale(languageSetting, preferredClientLocales);
  const changed = resolved !== currentLocale;
  currentLocale = resolved;
  return changed;
}

async function readLanguageSetting() {
  if (!orcaApi?.settings?.get) return 'auto';
  try {
    const raw = await orcaApi.settings.get();
    return typeof raw?.language === 'string' && raw.language.trim() ? raw.language.trim() : 'auto';
  } catch {
    return 'auto';
  }
}

function currentUiSnapshot() {
  const sel = currentSelection();
  const key = sel ? browserKey(sel.browser, sel.profile) : browserKey(selectedBrowser, selectedProfile);
  return {
    locale: currentLocale,
    messages: getMessages(currentLocale),
    connected: !!peer,
    connecting,
    directWs: !!(extSocket && !extSocket.destroyed),
    fastViewCount: fastClients.size,
    panic: panicActive,
    lastError,
    lastErrorText: localizedErrorText(lastError),
    nativeHostHint: NATIVE_HOST_HINT,
    browsers,
    selectedBrowser,
    selectedProfile: selectedProfile ?? null,
    watchedTabId,
    controlOwner,
    followAgent,
    fitMode,
    autoZoom,
    zoom,
    tabs: tabsByKey.get(key) ?? [],
    meta: pendingWatchMeta,
  };
}

function pushUiSnapshot() {
  broadcastEvent('state', currentUiSnapshot());
}

function requestWatch(tabId) {
  const sel = currentSelection();
  if (!peer || !sel || !sel.supported || tabId == null) return;
  if (watchedTabId !== tabId) {
    lastBinaryFrame = null;
    resScale = 1.0;
    sizeSamples = [];
  }
  watchedTabId = tabId;
  const maxWidth = Math.max(320, Math.min(1800, Math.round(panelWidth * resScale)));
  const maxHeight = Math.max(240, Math.min(1800, Math.round(panelHeight * resScale)));
  const watchMsg = {
    type: 'viewer:watch',
    browser: sel.browser,
    ...(sel.profile && { profile: sel.profile }),
    tabId,
    maxWidth,
    maxHeight,
    viewWidth: Math.max(320, Math.min(2400, Math.round(viewWidth))),
    viewHeight: Math.max(240, Math.min(2400, Math.round(viewHeight))),
    dpr,
    zoom,
    autoZoom,
    // Scale the canvas locally. Remote fitting resizes the actual browser tab.
    fitViewport: false,
    quality,
    fps: targetFps(),
    ...(wsPort > 0 && extToken && { wsPort, wsToken: extToken }),
  };
  sendBridge(watchMsg);
  pushUiSnapshot();
}

function pickInitialTab() {
  const sel = currentSelection();
  if (!sel || !sel.supported) return;
  const tabs = tabsByKey.get(browserKey(sel.browser, sel.profile)) ?? [];
  if (watchedTabId !== null && tabs.some(t => t.id === watchedTabId && t.viewable)) return;
  const candidate =
    tabs.find(t => t.agent && t.busy && t.viewable)
    ?? tabs.find(t => t.agent && t.viewable)
    ?? tabs.find(t => t.active && t.viewable)
    ?? tabs.find(t => t.viewable);
  if (candidate) {
    requestWatch(candidate.id);
  } else {
    watchedTabId = null;
    pushUiSnapshot();
  }
}

function handleDaemonMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'viewer:state') {
    browsers = Array.isArray(msg.browsers) ? msg.browsers : [];
    panicActive = !!msg.panic;
    currentSelection();
    pushUiSnapshot();
    pickInitialTab();
    return;
  }
  if (msg.type === 'viewer:tabs') {
    const key = browserKey(msg.browser, msg.profile);
    tabsByKey.set(key, Array.isArray(msg.tabs) ? msg.tabs : []);
    const sel = currentSelection();
    if (sel && browserKey(sel.browser, sel.profile) === key) {
      pushUiSnapshot();
      pickInitialTab();
    }
    return;
  }
  // Fallback path when direct binary WebSocket is not connected.
  if (msg.type === 'viewer:frame') {
    if (msg.tabId !== watchedTabId || (extSocket && !extSocket.destroyed)) return;
    const len = typeof msg.data === 'string' ? msg.data.length : 0;
    if (len > MAX_BASE64_FRAME_CHARS) {
      if (quality > 35) quality = Math.max(35, quality - 10);
      else if (resScale > 0.55) resScale = Math.max(0.55, Math.round((resScale - 0.15) * 100) / 100);
      lastQualityChangeAt = Date.now();
      requestWatch(watchedTabId);
      return;
    }
    if (nextBudgetDelayMs() > 0) return;
    framePostTimes.push(Date.now());
    const raw = Buffer.from(msg.data, 'base64');
    if (orcaApi && activePanels.size > 0 && raw.byteLength <= MAX_BINARY_FRAME_BYTES) {
      const exact = new Uint8Array(raw.byteLength);
      exact.set(raw);
      orcaApi.panels.post('frame', {
        tabId: msg.tabId, seq: msg.seq, w: msg.w, h: msg.h, vw: msg.vw, vh: msg.vh, ts: msg.ts, buf: exact.buffer,
      });
    }
    if (fastClients.size > 0) {
      const packet = Buffer.allocUnsafe(FRAME_HEADER_BYTES + raw.byteLength);
      packet[0] = 1;
      packet[1] = 0;
      packet.writeUInt16LE(0, 2);
      packet.writeUInt32LE(msg.tabId >>> 0, 4);
      packet.writeUInt32LE(msg.seq >>> 0, 8);
      packet.writeUInt16LE(Math.min(65535, msg.w || 0), 12);
      packet.writeUInt16LE(Math.min(65535, msg.h || 0), 14);
      packet.writeUInt16LE(Math.min(65535, Math.round(msg.vw || 0)), 16);
      packet.writeUInt16LE(Math.min(65535, Math.round(msg.vh || 0)), 18);
      packet.writeDoubleLE(msg.ts || Date.now(), 20);
      raw.copy(packet, FRAME_HEADER_BYTES);
      for (const s of fastClients) wsSendBinary(s, packet);
    }
    return;
  }
  if (msg.type === 'viewer:meta') {
    if (msg.tabId === watchedTabId) {
      pendingWatchMeta = msg;
      broadcastEvent('meta', msg);
    }
    return;
  }
  if (msg.type === 'viewer:control') {
    if (msg.tabId === watchedTabId) {
      controlOwner = msg.owner || 'none';
      broadcastEvent('control', { tabId: msg.tabId, owner: controlOwner });
    }
    return;
  }
  if (msg.type === 'viewer:activity') {
    broadcastEvent('activity', msg);
    if (
      followAgent
      && msg.state === 'start'
      && Date.now() - lastUserInputAt > FOLLOW_COOLDOWN_MS
      && (msg.browser === selectedBrowser || !browsers.some(b => b.browser === selectedBrowser))
    ) {
      if (msg.browser !== selectedBrowser) {
        selectedBrowser = msg.browser;
        selectedProfile = msg.profile;
      }
      if (msg.tabId !== watchedTabId) {
        requestWatch(msg.tabId);
      }
    }
    return;
  }
  if (msg.type === 'viewer:error') {
    broadcastEvent('error', msg);
  }
}

function disconnectBridge() {
  clearTimeout(reconnectTimer);
  reconnectTimer = null;
  const old = peer;
  peer = null;
  connecting = false;
  controlOwner = 'none';
  if (old) {
    try { void old.send({ type: 'viewer:unwatch' }).catch(() => undefined); } catch { /* ignore */ }
    try { old.close(); } catch { /* ignore */ }
  }
  pushUiSnapshot();
}

function scheduleIdleDisconnect() {
  if (hasAnyClient()) return;
  clearTimeout(idleCloseTimer);
  idleCloseTimer = setTimeout(() => {
    idleCloseTimer = null;
    if (!hasAnyClient()) {
      watchedTabId = null;
      pendingWatchMeta = null;
      disconnectBridge();
      stopLocalServer();
    }
  }, 1500);
}

function scheduleReconnect() {
  if (!hasAnyClient() || reconnectTimer || peer || connecting) return;
  const delayMs = RECONNECT_DELAYS[Math.min(connectAttempt, RECONNECT_DELAYS.length - 1)];
  connectAttempt++;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    void connectBridgeNow();
  }, delayMs);
}

async function connectBridgeNow() {
  if (peer || connecting || !hasAnyClient()) return;
  connecting = true;
  pushUiSnapshot();
  let opened = null;
  try {
    await ensureLocalServer();
    const host = await loadNativeHost();
    opened = await host.connectBridge({ role: 'viewer', mode: 'interactive' });
    await opened.send(HANDSHAKE);
    const first = await opened.messages.next();
    if (first.done || !first.value?.ok) throw new Error('HANDSHAKE_FAILED');
    if (!hasAnyClient()) {
      opened.close();
      return;
    }
    peer = opened;
    connecting = false;
    lastError = null;
    connectAttempt = 0;
    sendBridge({ type: 'viewer:hello', v: 1 });
    pushUiSnapshot();
    void (async () => {
      try {
        for await (const raw of opened.messages) {
          if (peer !== opened) break;
          handleDaemonMessage(raw);
        }
      } catch { /* connection dropped */ }
      if (peer === opened) {
        peer = null;
        controlOwner = 'none';
        lastError = 'DAEMON_UNAVAILABLE';
        pushUiSnapshot();
        scheduleReconnect();
      }
    })();
  } catch (err) {
    connecting = false;
    if (opened) try { opened.close(); } catch { /* ignore */ }
    const code = err instanceof Error && err.message === 'NATIVE_HOST_NOT_FOUND'
      ? 'NATIVE_HOST_NOT_FOUND'
      : 'DAEMON_UNAVAILABLE';
    lastError = code;
    broadcastEvent('error', { code, message: localizedErrorText(code) ?? code });
    pushUiSnapshot();
    scheduleReconnect();
  }
}

function handleInputMessage(input) {
  const sel = currentSelection();
  if (!Array.isArray(input.events) || !input.events.length || watchedTabId === null || !sel) return;
  lastUserInputAt = Date.now();
  const events = input.events.slice(0, 64);
  // 1-hop fast path directly over the loopback WebSocket to the extension.
  if (extSocket && !extSocket.destroyed && wsSendText(extSocket, { op: 'input', tabId: watchedTabId, events })) {
    return;
  }
  if (peer) {
    sendBridge({
      type: 'viewer:input',
      browser: sel.browser,
      ...(sel.profile && { profile: sel.profile }),
      tabId: watchedTabId,
      events,
    });
  }
}

function handleResize(input) {
  const nextLocales = normalizeClientLocales(input);
  if (nextLocales && refreshLocale(languageSetting, nextLocales)) {
    pushUiSnapshot();
  }
  if (typeof input.viewWidth !== 'number' || typeof input.viewHeight !== 'number') return;
  const nextVW = Math.max(320, Math.min(2400, Math.round(input.viewWidth)));
  const nextVH = Math.max(240, Math.min(2400, Math.round(input.viewHeight)));
  const nextPW = typeof input.width === 'number' ? Math.max(320, Math.min(1800, Math.round(input.width))) : nextVW;
  const nextPH = typeof input.height === 'number' ? Math.max(240, Math.min(1800, Math.round(input.height))) : nextVH;
  const nextDpr = typeof input.dpr === 'number' ? Math.max(1, Math.min(2, Math.round(input.dpr * 4) / 4)) : dpr;
  if (Math.abs(nextVW - viewWidth) >= 12 || Math.abs(nextVH - viewHeight) >= 12 || nextDpr !== dpr) {
    viewWidth = nextVW;
    viewHeight = nextVH;
    panelWidth = nextPW;
    panelHeight = nextPH;
    dpr = nextDpr;
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      if (watchedTabId !== null && peer) requestWatch(watchedTabId);
    }, 180);
  }
}

function resolveOrcaCliBin() {
  if (process.env.ORCA_CLI_COMMAND) return process.env.ORCA_CLI_COMMAND;
  const candidates = [];
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca');
    const home = homedir();
    if (home) candidates.push(join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'));
  } else {
    const home = homedir();
    if (home) candidates.push(join(home, '.local', 'bin', 'orca'));
    candidates.push('/usr/local/bin/orca');
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return 'orca';
}

function openFastViewInOrca() {
  if (!wsPort || !uiToken) return false;
  const url = `http://127.0.0.1:${wsPort}/viewer?token=${uiToken}`;
  const orcaBin = resolveOrcaCliBin();
  const opts = process.platform === 'win32' ? { windowsHide: true } : {};
  try {
    execFile(orcaBin, ['tab', 'create', '--url', url, '--split', 'right', '--focus'], opts, err => {
      if (err) orcaApi?.log?.(`openFastView failed: ${err.message}`);
    });
    return true;
  } catch (err) {
    orcaApi?.log?.(`openFastView failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

async function handleCommand(input) {
  if (!input || typeof input !== 'object') return { ok: false };
  const { op } = input;
  const sel = currentSelection();

  if (op === 'retry') {
    connectAttempt = 0;
    lastError = null;
    disconnectBridge();
    void connectBridgeNow();
    return { ok: true };
  }
  if (op === 'openFastView') {
    await ensureLocalServer();
    return { ok: openFastViewInOrca() };
  }
  if (op === 'selectBrowser' && typeof input.browser === 'string') {
    selectedBrowser = input.browser.toLowerCase();
    selectedProfile = typeof input.profile === 'string' ? input.profile : undefined;
    watchedTabId = null;
    pendingWatchMeta = null;
    controlOwner = 'none';
    lastBinaryFrame = null;
    if (extSocket) {
      try { extSocket.destroy(); } catch { /* ignore */ }
      extSocket = null;
    }
    if (peer) sendBridge({ type: 'viewer:unwatch' });
    await savePrefs();
    pushUiSnapshot();
    pickInitialTab();
    return { ok: true };
  }
  if (op === 'selectTab' && typeof input.tabId === 'number') {
    lastUserInputAt = Date.now();
    controlOwner = 'none';
    pendingWatchMeta = null;
    requestWatch(input.tabId);
    return { ok: true };
  }
  if (op === 'setFollow') {
    followAgent = !!input.value;
    await savePrefs();
    pushUiSnapshot();
    return { ok: true };
  }
  if (op === 'setFitMode' && (input.value === 'fit' || input.value === 'contain')) {
    fitMode = input.value;
    if (fitMode === 'fit') autoZoom = true;
    await savePrefs();
    if (watchedTabId !== null && peer) requestWatch(watchedTabId);
    else pushUiSnapshot();
    return { ok: true };
  }
  if (op === 'setZoom') {
    if (input.auto === true) {
      autoZoom = true;
      fitMode = 'fit';
    } else if (typeof input.value === 'number' && Number.isFinite(input.value)) {
      autoZoom = false;
      zoom = Math.max(0.4, Math.min(2, Math.round(input.value * 100) / 100));
      fitMode = 'fit';
    }
    await savePrefs();
    if (watchedTabId !== null && peer) requestWatch(watchedTabId);
    else pushUiSnapshot();
    return { ok: true };
  }
  if (op === 'panic') {
    sendBridge({ type: 'viewer:panic' });
    return { ok: true };
  }
  if (!peer || !sel) return { ok: false };
  const target = { browser: sel.browser, ...(sel.profile && { profile: sel.profile }) };

  if (op === 'control' && watchedTabId !== null) {
    lastUserInputAt = Date.now();
    sendBridge({
      type: 'viewer:control',
      ...target,
      tabId: watchedTabId,
      take: !!input.take,
      ...(input.force && { force: true }),
    });
    return { ok: true };
  }
  if (op === 'nav' && watchedTabId !== null && typeof input.navOp === 'string') {
    lastUserInputAt = Date.now();
    sendBridge({
      type: 'viewer:nav',
      ...target,
      tabId: watchedTabId,
      op: input.navOp,
      ...(typeof input.url === 'string' && { url: input.url }),
    });
    return { ok: true };
  }
  if (op === 'tab' && typeof input.tabOp === 'string') {
    lastUserInputAt = Date.now();
    sendBridge({
      type: 'viewer:tab',
      ...target,
      op: input.tabOp,
      ...(typeof input.tabId === 'number' && { tabId: input.tabId }),
      ...(typeof input.url === 'string' && { url: input.url }),
    });
    return { ok: true };
  }
  if (op === 'dialog' && watchedTabId !== null) {
    sendBridge({
      type: 'viewer:dialog',
      ...target,
      tabId: watchedTabId,
      accept: !!input.accept,
      ...(typeof input.promptText === 'string' && { promptText: input.promptText }),
    });
    return { ok: true };
  }
  return { ok: false };
}

async function savePrefs() {
  try {
    await orcaApi?.storage.set('prefs', { selectedBrowser, followAgent, fitMode, autoZoom, zoom });
  } catch { /* ignore */ }
}

async function loadPrefs() {
  try {
    const saved = await orcaApi?.storage.get('prefs');
    if (saved && typeof saved === 'object') {
      if (typeof saved.selectedBrowser === 'string') selectedBrowser = saved.selectedBrowser;
      if (typeof saved.followAgent === 'boolean') followAgent = saved.followAgent;
      if (saved.fitMode === 'fit' || saved.fitMode === 'contain') fitMode = saved.fitMode;
      if (typeof saved.autoZoom === 'boolean') autoZoom = saved.autoZoom;
      if (typeof saved.zoom === 'number' && saved.zoom >= 0.4 && saved.zoom <= 2) zoom = saved.zoom;
    }
  } catch { /* ignore */ }
}

export default async function activate(orca) {
  orcaApi = orca;
  refreshLocale(await readLanguageSetting());
  await loadPrefs();

  if (orca.settings?.onDidChange) {
    settingsSubscription = orca.settings.onDidChange(async () => {
      const nextLang = await readLanguageSetting();
      if (refreshLocale(nextLang) || hasAnyClient()) {
        pushUiSnapshot();
      }
    });
  }

  orca.commands.register('stop', () => {
    if (!peer) return t(currentLocale, 'cmdStopNotConnected');
    sendBridge({ type: 'viewer:panic' });
    return t(currentLocale, 'cmdStopSent');
  });

  orca.panels.handle('lease', (input, ctx) => {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
    const panelId = ctx.panel.id;
    activePanels.add(panelId);
    const nextLocales = normalizeClientLocales(input);
    if (nextLocales) refreshLocale(languageSetting, nextLocales);
    let resized = false;
    if (input && typeof input === 'object') {
      if (typeof input.viewWidth === 'number' && input.viewWidth >= 280) {
        const nextVW = Math.round(input.viewWidth);
        if (Math.abs(nextVW - viewWidth) >= 8) { viewWidth = nextVW; resized = true; }
      }
      if (typeof input.viewHeight === 'number' && input.viewHeight >= 200) {
        const nextVH = Math.round(input.viewHeight);
        if (Math.abs(nextVH - viewHeight) >= 8) { viewHeight = nextVH; resized = true; }
      }
      if (typeof input.width === 'number' && input.width >= 320) panelWidth = Math.round(input.width);
      if (typeof input.height === 'number' && input.height >= 240) panelHeight = Math.round(input.height);
      if (typeof input.dpr === 'number') dpr = Math.max(1, Math.min(2, Math.round(input.dpr * 4) / 4));
    }
    if (!peer && !connecting) void connectBridgeNow();
    else if (resized && watchedTabId !== null) requestWatch(watchedTabId);
    else pushUiSnapshot();

    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        resolve({ ok: true });
      };
      const onAbort = () => {
        activePanels.delete(panelId);
        scheduleIdleDisconnect();
        done();
      };
      const timer = setTimeout(done, 90_000);
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      if (ctx.signal.aborted) onAbort();
    });
  });

  orca.panels.handle('tick', input => {
    if (!input || typeof input !== 'object') return { ok: true };
    if (Array.isArray(input.events) && input.events.length > 0) handleInputMessage(input);
    handleResize(input);
    return { ok: true };
  });

  orca.panels.handle('cmd', input => handleCommand(input));
}

export function deactivate() {
  clearTimeout(idleCloseTimer);
  clearTimeout(resizeTimer);
  clearTimeout(ackPaceTimer);
  if (settingsSubscription) {
    try {
      if (typeof settingsSubscription.dispose === 'function') settingsSubscription.dispose();
      else if (typeof settingsSubscription === 'function') settingsSubscription();
    } catch { /* ignore */ }
    settingsSubscription = null;
  }
  activePanels.clear();
  disconnectBridge();
  stopLocalServer();
}
