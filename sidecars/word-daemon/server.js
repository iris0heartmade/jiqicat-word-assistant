'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { URL } = require('node:url');

const {
  resolveAppDataDir,
  resolveSharedDataDir,
  atomicWriteJson,
  getDataFiles,
} = require('./lib/paths');
const { ConfigStore } = require('./lib/config-store');
const { WordBridge } = require('./lib/word-bridge');
const { ConversationHub } = require('./lib/conversation-hub');
const { AssistantEngine } = require('./lib/assistant-engine');
const { FloatingWidgetManager } = require('./lib/floating-widget-manager');

const CAT_PROFILES = [
  {
    id: 'neon',
    name: '氖氖猫',
    model: 'inherit',
    role: '跟随原对话模型',
    accentFrom: '#60a5fa',
    accentTo: '#f472b6',
    ringHex: '#818CF8',
    mini: '/assets/mini_neon.png',
    portrait: '/assets/cat_neon.png',
  },
  {
    id: 'hydrogen',
    name: '氢氢猫',
    model: 'flash_lite',
    role: '极速润色轻骑',
    accentFrom: '#38bdf8',
    accentTo: '#34d399',
    ringHex: '#38BDF8',
    mini: '/assets/mini_hydrogen.png',
    portrait: '/assets/cat_hydrogen.png',
  },
  {
    id: 'carbon',
    name: '碳碳猫',
    model: 'pro',
    role: '深度逻辑架构师',
    accentFrom: '#a855f7',
    accentTo: '#ec4899',
    ringHex: '#A855F7',
    mini: '/assets/mini_carbon.png',
    portrait: '/assets/cat_carbon.png',
  },
  {
    id: 'argon',
    name: '氩氩猫',
    model: 'flash',
    role: '严谨审校排障官',
    accentFrom: '#818cf8',
    accentTo: '#38bdf8',
    ringHex: '#6366F1',
    mini: '/assets/mini_argon.png',
    portrait: '/assets/cat_argon.png',
  },
];

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
};

function loadPreloadJs() {
  try {
    const p = path.join(resolveAppDataDir(), 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf-8');
  } catch {}
  return '// sidecar preload stub\n';
}

function injectTokenIntoHtml(html, token) {
  if (!token) return html;
  const safeToken = JSON.stringify(String(token));
  const scriptTag = `<script>window.__JIQICAT_WORD_TOKEN__=${safeToken};</script>`;
  if (html.includes('</head>')) {
    return html.replace('</head>', `${scriptTag}\n</head>`);
  }
  return `${scriptTag}\n${html}`;
}

function readJsonBody(req, maxBytes = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error('Payload Too Large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf-8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function createWordDaemon(options = {}) {
  const dataDir = options.dataDir || resolveSharedDataDir();
  const files = getDataFiles(dataDir);
  const webDir = options.webDir || path.join(__dirname, 'web');
  const host = options.host || '127.0.0.1';
  const envPort = process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
    ? parseInt(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT, 10)
    : NaN;
  const requestedPort = options.port !== undefined ? options.port : Number.isNaN(envPort) ? 0 : envPort;
  const token =
    options.token !== undefined
      ? options.token
      : process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
        process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ||
        process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ||
        '';

  const configStore = new ConfigStore(files);
  const wordBridge = options.wordBridge || new WordBridge();
  const sseClients = new Set();

  let server = null;
  let actualPort = requestedPort;
  let wordPollTimer = null;
  let convPollTimer = null;
  let wordPollInFlight = false;

  const conversationHub = new ConversationHub(files, configStore, {
    onUpdated: () => broadcastState(),
  });

  const assistantEngine = new AssistantEngine(files, configStore, wordBridge, conversationHub, {
    runAgentApiFn: options.runAgentApiFn,
    onUpdated: () => broadcastState(),
  });

  const widgetManager =
    options.widgetManager ||
    new FloatingWidgetManager({
      assetsDir: path.join(webDir, 'assets'),
      dryRun: Boolean(options.dryRun),
      onClosedByUser: () => {
        broadcastState();
      },
    });

  function buildFullState() {
    const wordStatus = wordBridge.getCachedStatus();
    return {
      now: Date.now(),
      config: configStore.getConfig(),
      cats: CAT_PROFILES,
      word: wordStatus,
      conversations: conversationHub.listConversations(15),
      boundTarget: conversationHub.resolveTarget(wordStatus),
      assistant: assistantEngine.getSnapshot(),
      widget: widgetManager.getStatus(),
    };
  }

  function broadcastState() {
    if (sseClients.size === 0) return;
    const payload = `data: ${JSON.stringify(buildFullState())}\n\n`;
    for (const res of sseClients) {
      try {
        if (!res.writableEnded) res.write(payload);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function syncWidget(forceOpen = false) {
    const cfg = configStore.getConfig();
    if ((cfg.widgetEnabled || forceOpen) && actualPort > 0) {
      if (!widgetManager.isOpen) {
        const baseUrl = `http://${host}:${actualPort}`;
        widgetManager.open({ baseUrl, token });
      }
    } else if (!cfg.widgetEnabled && widgetManager.isOpen) {
      widgetManager.close().catch(() => {});
    }
  }

  async function pollWordStatusOnce() {
    if (wordPollInFlight) return wordBridge.getCachedStatus();
    wordPollInFlight = true;
    try {
      const prev = JSON.stringify(wordBridge.getCachedStatus());
      await wordBridge.request('status', {}, 4000);
      const next = JSON.stringify(wordBridge.getCachedStatus());
      if (prev !== next) broadcastState();
    } catch {
    } finally {
      wordPollInFlight = false;
    }
    return wordBridge.getCachedStatus();
  }

  function checkAuth(req) {
    if (!token) return true;
    const headerTok = String(req.headers['x-sidecar-token'] || '').trim();
    if (headerTok === token) return true;
    try {
      const u = new URL(req.url, `http://${host}:${actualPort || 80}`);
      if (u.searchParams.get('token') === token) return true;
    } catch {}
    return false;
  }

  function sendJson(res, obj, status = 200) {
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(obj));
  }

  function serveStatic(res, relPath) {
    const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const full = path.join(webDir, safeRel);
    if (!full.startsWith(webDir) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(full).toLowerCase();
    const mime = MIME_TYPES[ext] || 'application/octet-stream';
    if (ext === '.html') {
      const html = injectTokenIntoHtml(fs.readFileSync(full, 'utf-8'), token);
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'no-store' });
      res.end(html);
      return;
    }
    res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': 'public, max-age=3600' });
    fs.createReadStream(full).pipe(res);
  }

  async function handleRequest(req, res) {
    const parsedUrl = new URL(req.url, `http://${host}:${actualPort || 80}`);
    const pathname = parsedUrl.pathname;

    if (req.method === 'GET') {
      if (pathname === '/' || pathname === '/control.html') {
        serveStatic(res, 'control.html');
        return;
      }
      if (pathname === '/preload.js') {
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
        res.end(loadPreloadJs());
        return;
      }
      if (pathname.startsWith('/assets/')) {
        serveStatic(res, pathname.slice(1));
        return;
      }
      if (pathname === '/api/health') {
        sendJson(res, { ok: true, pid: process.pid, port: actualPort });
        return;
      }
      if (pathname === '/api/state') {
        if (!checkAuth(req)) {
          sendJson(res, { error: 'Unauthorized' }, 401);
          return;
        }
        sendJson(res, buildFullState());
        return;
      }
      if (pathname === '/api/conversations') {
        if (!checkAuth(req)) {
          sendJson(res, { error: 'Unauthorized' }, 401);
          return;
        }
        await conversationHub.refreshFromLanguageServer(true).catch(() => {});
        sendJson(res, {
          ok: true,
          conversations: conversationHub.listConversations(20),
          boundTarget: conversationHub.resolveTarget(wordBridge.getCachedStatus()),
        });
        return;
      }
      if (pathname === '/api/events') {
        if (!checkAuth(req)) {
          sendJson(res, { error: 'Unauthorized' }, 401);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
        });
        res.write(`data: ${JSON.stringify(buildFullState())}\n\n`);
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }
    }

    if (req.method === 'POST') {
      if (!checkAuth(req)) {
        sendJson(res, { error: 'Unauthorized' }, 401);
        return;
      }
      const body = await readJsonBody(req);

      if (pathname === '/api/config') {
        const next = configStore.updateConfig(body);
        syncWidget();
        broadcastState();
        sendJson(res, { ok: true, config: next, widget: widgetManager.getStatus() });
        return;
      }

      if (pathname === '/api/conversations/bind') {
        const result = assistantEngine.bindConversation(body.mode, body.conversationId);
        broadcastState();
        sendJson(res, result);
        return;
      }

      if (pathname === '/api/conversations/new' || pathname === '/api/chat/reset') {
        const result = await assistantEngine.startNewProjectConversation(body.projectId, body.title);
        broadcastState();
        sendJson(res, result);
        return;
      }

      if (pathname === '/api/conversations/refresh') {
        await conversationHub.refreshFromLanguageServer(true).catch(() => {});
        broadcastState();
        sendJson(res, {
          ok: true,
          conversations: conversationHub.listConversations(20),
          boundTarget: conversationHub.resolveTarget(wordBridge.getCachedStatus()),
        });
        return;
      }

      if (pathname === '/api/widget/open') {
        configStore.updateConfig({ widgetEnabled: true });
        const result = widgetManager.open({ baseUrl: `http://${host}:${actualPort}`, token });
        broadcastState();
        sendJson(res, { ok: result.ok, result, widget: widgetManager.getStatus() });
        return;
      }

      if (pathname === '/api/widget/close') {
        const result = await widgetManager.close();
        broadcastState();
        sendJson(res, { ok: true, result, widget: widgetManager.getStatus() });
        return;
      }

      if (pathname === '/api/word/refresh') {
        const word = await pollWordStatusOnce();
        await conversationHub.refreshFromLanguageServer(true).catch(() => {});
        broadcastState();
        sendJson(res, { ok: true, word });
        return;
      }

      if (pathname === '/api/word/exec') {
        const action = String(body.action || '');
        const params = body.params && typeof body.params === 'object' ? body.params : {};
        const activityLabel = String(body.activityLabel || '');
        if (!action) {
          sendJson(res, { ok: false, error: 'Missing action' }, 400);
          return;
        }
        if (action !== 'status' && action !== 'ping') {
          assistantEngine.reportWordToolStart(activityLabel || `✍️ 正在执行 Word 操作 (${action})...`);
        }
        try {
          const result = await wordBridge.request(action, params, 18000);
          if (action !== 'status' && action !== 'ping') {
            let detail = '';
            if (result && result.ok) {
              if (action === 'replace_selection') detail = `已改写选区（${result.newChars || 0}字）`;
              else if (action === 'insert_at_cursor') detail = `已在光标处插入 ${result.insertedChars || 0} 字`;
              else if (action === 'edit_paragraph') detail = `已更新第 ${result.paragraphIndex} 段`;
              else if (action === 'find_replace') detail = `已精准替换 ${result.replacedCount || 0} 处`;
              else if (action === 'add_comment') detail = '已在 Word 中添加批注';
              else if (action === 'read_selection') detail = '已读取当前选区';
              else if (action === 'read_document') detail = `已读取文档段落（共 ${result.totalParagraphs || 0} 段）`;
              else detail = `已完成 ${action}`;
            } else {
              detail = (result && result.error) || '未知错误';
            }
            assistantEngine.reportWordToolFinish(action, Boolean(result && result.ok), detail);
          }
          sendJson(res, result);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          assistantEngine.reportWordToolFinish(action, false, msg);
          sendJson(res, { ok: false, error: msg }, 500);
        }
        return;
      }

      if (pathname === '/api/chat') {
        const result = await assistantEngine.submitUserPrompt(body.prompt, {
          trackChanges: body.trackChanges,
        });
        broadcastState();
        sendJson(res, result, result.ok ? 200 : 400);
        return;
      }

      if (pathname === '/api/hook-event') {
        assistantEngine.ingestHookEvent(body);
        broadcastState();
        sendJson(res, { ok: true });
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  }

  async function start() {
    if (server) return { host, port: actualPort, token };

    server = http.createServer((req, res) => {
      handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          sendJson(res, { error: err instanceof Error ? err.message : String(err) }, 500);
        }
      });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(requestedPort, host, () => {
        const addr = server.address();
        actualPort = addr && typeof addr === 'object' ? addr.port : requestedPort;
        resolve();
      });
    });

    try {
      atomicWriteJson(files.serverInfoPath, {
        host,
        port: actualPort,
        token: token || null,
        pid: process.pid,
        updatedAt: Date.now(),
      });
    } catch {}

    pollWordStatusOnce().catch(() => {});
    conversationHub.refreshFromLanguageServer(true).catch(() => {});

    wordPollTimer = setInterval(() => {
      pollWordStatusOnce().catch(() => {});
    }, options.wordPollIntervalMs || 2200);
    wordPollTimer.unref();

    convPollTimer = setInterval(() => {
      conversationHub.refreshFromLanguageServer(false).catch(() => {});
    }, options.convPollIntervalMs || 6000);
    convPollTimer.unref();

    syncWidget();

    return { host, port: actualPort, token };
  }

  async function stop() {
    if (wordPollTimer) {
      clearInterval(wordPollTimer);
      wordPollTimer = null;
    }
    if (convPollTimer) {
      clearInterval(convPollTimer);
      convPollTimer = null;
    }
    await widgetManager.close();
    await wordBridge.close();

    for (const res of sseClients) {
      try {
        if (!res.writableEnded) res.end();
      } catch {}
    }
    sseClients.clear();

    try {
      if (fs.existsSync(files.serverInfoPath)) {
        const cur = JSON.parse(fs.readFileSync(files.serverInfoPath, 'utf-8'));
        if (cur && cur.pid === process.pid) {
          fs.rmSync(files.serverInfoPath, { force: true });
        }
      }
    } catch {}

    if (server) {
      const s = server;
      server = null;
      s.closeAllConnections?.();
      await new Promise((resolve) => s.close(resolve));
    }
  }

  return {
    start,
    stop,
    buildFullState,
    configStore,
    wordBridge,
    conversationHub,
    assistantEngine,
    widgetManager,
    getPort: () => actualPort,
  };
}

if (require.main === module) {
  const daemon = createWordDaemon();
  daemon
    .start()
    .then(({ host, port }) => {
      console.log(`[jiqicat-word-assistant] Sidecar daemon listening on http://${host}:${port}`);
    })
    .catch((err) => {
      console.error('[jiqicat-word-assistant] Failed to start:', err);
      process.exit(1);
    });

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    daemon.stop().finally(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}

module.exports = {
  createWordDaemon,
  CAT_PROFILES,
};
