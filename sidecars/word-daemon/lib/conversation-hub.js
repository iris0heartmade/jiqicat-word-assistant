'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { resolveAppDataDir, atomicWriteJson, readJsonSafe } = require('./paths');

const IGNORED_TITLE_PATTERNS = [
  /\[极其猫待机台词引擎\]/i,
  /\[JIQICAT_CHATTER_INTERNAL\]/i,
];

function isInternalTitle(title) {
  const s = String(title || '');
  return IGNORED_TITLE_PATTERNS.some((re) => re.test(s));
}

function resolveAgentApiInvocation() {
  const exeEnv = (process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  const file = exeEnv || 'agentapi';
  const isDirect = !exeEnv || path.basename(exeEnv).toLowerCase().startsWith('agentapi');
  return { file, prefix: isDirect ? [] : ['agentapi'] };
}

function normalizeFsPath(p) {
  if (!p || typeof p !== 'string') return '';
  let out = p.trim();
  if (out.startsWith('file://')) {
    out = out.replace(/^file:\/\/\/?/i, '');
    try { out = decodeURIComponent(out); } catch {}
  }
  out = out.replace(/\//g, '\\').replace(/[\\]+$/, '');
  return out;
}

function httpPostJson(urlString, headers, bodyObj, timeoutMs = 2000) {
  return new Promise((resolve) => {
    try {
      const u = new URL(urlString);
      const payload = Buffer.from(JSON.stringify(bodyObj), 'utf-8');
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port || 80,
          path: u.pathname + u.search,
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': payload.length,
            ...headers,
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf-8');
            try {
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, data: JSON.parse(text) });
            } catch {
              resolve({ ok: false, data: null });
            }
          });
        },
      );
      req.on('error', () => resolve({ ok: false, data: null }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, data: null });
      });
      req.write(payload);
      req.end();
    } catch {
      resolve({ ok: false, data: null });
    }
  });
}

/**
 * Discovers, caches, and resolves real Antigravity conversations so the floating
 * desktop widget works as an extension interactive window of any Antigravity
 * writing project conversation.
 */
class ConversationHub {
  constructor(files, configStore, options = {}) {
    this.files = files;
    this.configStore = configStore;
    this.appDataDir = options.appDataDir || resolveAppDataDir();
    this.brainDir = path.join(this.appDataDir, 'brain');
    this.catalogPath = path.join(files.dataDir, 'conversations_catalog.json');
    this.onUpdated = typeof options.onUpdated === 'function' ? options.onUpdated : null;

    const saved = readJsonSafe(this.catalogPath, { items: {} }) || { items: {} };
    this.items = saved.items && typeof saved.items === 'object' ? saved.items : {};
    this.metaInFlight = new Set();
    this.lastLsPollAt = 0;
    this.lastBrainScanAt = 0;
  }

  _persist() {
    try {
      // Keep the most recent 40 conversations on disk
      const sorted = this.listConversations(40);
      const compact = {};
      for (const c of sorted) compact[c.id] = c;
      atomicWriteJson(this.catalogPath, { items: compact, updatedAt: Date.now() });
    } catch {}
  }

  _upsert(entry) {
    if (!entry || !entry.id) return;
    const id = String(entry.id).trim();
    if (!id) return;
    if (isInternalTitle(entry.title)) return;

    const prev = this.items[id] || { id };
    const merged = {
      id,
      title: entry.title || prev.title || `对话 ${id.slice(0, 8)}`,
      projectId: entry.projectId || prev.projectId || '',
      workspacePath: entry.workspacePath || prev.workspacePath || '',
      workspaceName: entry.workspaceName || prev.workspaceName || '',
      runState: entry.runState || prev.runState || 'RUN_STATE_IDLE',
      updatedAt: Math.max(Number(entry.updatedAt) || 0, Number(prev.updatedAt) || 0) || Date.now(),
    };
    if (!merged.workspaceName && merged.workspacePath) {
      merged.workspaceName = path.basename(merged.workspacePath);
    }
    this.items[id] = merged;
  }

  ingestCatalogFromHook(payload) {
    let changed = false;
    if (payload && payload.conversationId) {
      const wsPath = normalizeFsPath(
        (Array.isArray(payload.workspacePaths) && payload.workspacePaths[0]) || payload.cwd || '',
      );
      this._upsert({
        id: payload.conversationId,
        title: payload.title || '',
        projectId: payload.projectId || '',
        workspacePath: wsPath,
        workspaceName: wsPath ? path.basename(wsPath) : '',
        runState: payload.hookEventName === 'Stop' ? 'RUN_STATE_IDLE' : 'RUN_STATE_RUNNING',
        updatedAt: Date.now(),
      });
      changed = true;
    }

    if (payload && Array.isArray(payload.conversations)) {
      for (const c of payload.conversations) {
        if (!c || !c.id || isInternalTitle(c.title)) continue;
        const ts = c.updateTime ? Date.parse(c.updateTime) : 0;
        this._upsert({
          id: c.id,
          title: c.title || '',
          projectId: c.projectId || '',
          runState: c.runState || 'RUN_STATE_IDLE',
          updatedAt: Number.isFinite(ts) && ts > 0 ? ts : Date.now(),
        });
        this._enrichMetadataAsync(c.id);
        changed = true;
      }
    }

    if (changed) {
      this._persist();
      if (this.onUpdated) this.onUpdated();
    }
  }

  _enrichMetadataAsync(convId) {
    const existing = this.items[convId];
    if (!convId || this.metaInFlight.has(convId)) return;
    if (existing && existing.workspacePath && existing.projectId) return;

    this.metaInFlight.add(convId);
    const { file, prefix } = resolveAgentApiInvocation();
    execFile(
      file,
      [...prefix, 'get-conversation-metadata', convId],
      { encoding: 'utf-8', timeout: 4500, windowsHide: true },
      (err, stdout) => {
        this.metaInFlight.delete(convId);
        if (err) return;
        try {
          const parsed = JSON.parse(String(stdout || '').trim() || '{}');
          const meta =
            parsed?.response?.conversationMetadata?.metadata ||
            parsed?.conversationMetadata?.metadata ||
            parsed?.metadata ||
            {};
          const uris = Array.isArray(meta.workspaceUris) ? meta.workspaceUris : [];
          const wsFolder =
            (Array.isArray(meta.workspaces) && meta.workspaces[0] && meta.workspaces[0].workspaceFolderAbsoluteUri) ||
            uris[0] ||
            '';
          const wsPath = normalizeFsPath(wsFolder);
          const projectId = typeof meta.projectId === 'string' ? meta.projectId : '';
          if (wsPath || projectId) {
            this._upsert({
              id: convId,
              workspacePath: wsPath,
              workspaceName: wsPath ? path.basename(wsPath) : '',
              projectId,
            });
            this._persist();
            if (this.onUpdated) this.onUpdated();
          }
        } catch {}
      },
    );
  }

  async refreshFromLanguageServer(force = false) {
    const now = Date.now();
    if (!force && now - this.lastLsPollAt < 4000) return false;
    this.lastLsPollAt = now;

    const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    if (!lsAddr || !csrf) {
      this.scanBrainFallback(force);
      return false;
    }

    const res = await httpPostJson(
      `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
      {
        'Connect-Protocol-Version': '1',
        'x-antigravity-csrf-token': csrf,
      },
      { pageSize: 20, includeArchived: false },
      2200,
    );

    if (!res.ok || !res.data || !Array.isArray(res.data.conversations)) {
      this.scanBrainFallback(force);
      return false;
    }

    for (const c of res.data.conversations) {
      if (!c || !c.id) continue;
      const title = (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '';
      if (isInternalTitle(title)) continue;
      const ts = c.state && c.state.updateTime ? Date.parse(c.state.updateTime) : 0;
      this._upsert({
        id: c.id,
        title,
        projectId: (c.metadata && c.metadata.projectId) || '',
        runState: (c.state && c.state.runState) || 'RUN_STATE_IDLE',
        updatedAt: Number.isFinite(ts) && ts > 0 ? ts : now,
      });
      this._enrichMetadataAsync(c.id);
    }

    this._persist();
    return true;
  }

  scanBrainFallback(force = false) {
    const now = Date.now();
    if (!force && now - this.lastBrainScanAt < 8000) return;
    this.lastBrainScanAt = now;

    let entries = [];
    try {
      if (!fs.existsSync(this.brainDir)) return;
      entries = fs.readdirSync(this.brainDir, { withFileTypes: true });
    } catch {
      return;
    }

    const recent = [];
    for (const d of entries) {
      if (!d.isDirectory() || d.name.startsWith('.')) continue;
      const tPath = path.join(this.brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
      try {
        const st = fs.statSync(tPath);
        recent.push({ id: d.name, mtimeMs: st.mtimeMs, tPath });
      } catch {}
    }

    recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const item of recent.slice(0, 12)) {
      if (!this.items[item.id]) {
        // Quick peek to ignore internal chatter sessions
        let skip = false;
        try {
          const fd = fs.openSync(item.tPath, 'r');
          const buf = Buffer.allocUnsafe(2048);
          const n = fs.readSync(fd, buf, 0, 2048, 0);
          fs.closeSync(fd);
          const head = buf.slice(0, n).toString('utf-8');
          if (head.includes('[JIQICAT_CHATTER_INTERNAL]')) skip = true;
        } catch {}
        if (skip) continue;
        this._upsert({ id: item.id, updatedAt: item.mtimeMs });
      } else if (item.mtimeMs > (this.items[item.id].updatedAt || 0)) {
        this.items[item.id].updatedAt = item.mtimeMs;
      }
      this._enrichMetadataAsync(item.id);
    }
  }

  listConversations(limit = 15) {
    return Object.values(this.items)
      .filter((c) => c && c.id && !isInternalTitle(c.title))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, limit);
  }

  getConversation(id) {
    return id && this.items[id] ? { ...this.items[id] } : null;
  }

  /**
   * Resolve the target Antigravity conversation to send messages into:
   * - In 'pinned' mode: returns the pinned conversation if it exists.
   * - In 'auto' mode: prefers the most recent conversation whose workspace folder
   *   contains the currently open Word document's local path (if known); otherwise
   *   returns the most recently active conversation overall.
   */
  resolveTarget(wordStatus = null) {
    const cfg = this.configStore.getConfig();
    const list = this.listConversations(25);

    if (cfg.bindMode === 'pinned' && cfg.boundConversationId) {
      const found = this.items[cfg.boundConversationId];
      if (found) return { ...found, resolvedBy: 'pinned' };
      return {
        id: cfg.boundConversationId,
        title: `已绑定会话 (${cfg.boundConversationId.slice(0, 8)})`,
        projectId: '',
        workspacePath: '',
        workspaceName: '',
        runState: 'RUN_STATE_IDLE',
        updatedAt: Date.now(),
        resolvedBy: 'pinned',
      };
    }

    // Auto mode: try matching current Word doc's local path to a conversation's workspace!
    const docLocalPath =
      wordStatus && wordStatus.activeDoc && wordStatus.activeDoc.localPath
        ? normalizeFsPath(wordStatus.activeDoc.localPath).toLowerCase()
        : '';

    if (docLocalPath) {
      const matched = list.find((c) => {
        const ws = normalizeFsPath(c.workspacePath).toLowerCase();
        return ws && docLocalPath.startsWith(ws);
      });
      if (matched) return { ...matched, resolvedBy: 'auto_project' };
    }

    if (list.length > 0) {
      return { ...list[0], resolvedBy: 'auto_recent' };
    }
    return null;
  }

  async createProjectConversation(projectId = '', title = '') {
    const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
    const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
    const body = {
      title: title || '极其猫 Word 写作协同',
      tags: ['jiqicat-word'],
    };
    if (projectId && projectId !== 'outside-of-project') {
      body.projectId = projectId;
    }

    if (lsAddr && csrf) {
      const res = await httpPostJson(
        `http://${lsAddr}/product.v1.ConversationService/CreateConversation`,
        {
          'Connect-Protocol-Version': '1',
          'x-antigravity-csrf-token': csrf,
        },
        body,
        4000,
      );
      const conv = res.ok && res.data && res.data.conversation;
      if (conv && conv.id) {
        this._upsert({
          id: conv.id,
          title: body.title,
          projectId: (conv.metadata && conv.metadata.projectId) || projectId || '',
          runState: 'RUN_STATE_IDLE',
          updatedAt: Date.now(),
        });
        this._enrichMetadataAsync(conv.id);
        this._persist();
        return { ok: true, conversation: this.getConversation(conv.id) };
      }
    }
    return { ok: false, error: '当前环境无法直接创建项目空会话，发送首条指令时将自动新建。' };
  }
}

module.exports = { ConversationHub, normalizeFsPath };
