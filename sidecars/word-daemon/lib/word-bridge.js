'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Serialized, persistent PowerShell STA COM worker bridge for live Microsoft Word.
 * Uses Base64-encoded UTF-8 JSON framing over stdin/stdout so Chinese text,
 * emojis, and multi-line paragraphs never suffer Windows codepage corruption.
 */
class WordBridge {
  constructor(options = {}) {
    this.workerScript =
      options.workerScript || path.join(__dirname, '..', 'scripts', 'word-com-worker.ps1');
    this.platform = options.platform || process.platform;
    this.proc = null;
    this.ready = false;
    this.readyPromise = null;
    this.buffer = '';
    this.nextId = 1;
    this.queue = [];
    this.inflight = null;
    this.closed = false;
    this.lastStatus = {
      running: false,
      docCount: 0,
      activeDoc: null,
      selection: null,
      openDocs: [],
      updatedAt: 0,
    };
  }

  getCachedStatus() {
    return { ...this.lastStatus };
  }

  _ensureWorker() {
    if (this.closed) {
      return Promise.reject(new Error('WordBridge is closed'));
    }
    if (this.platform !== 'win32') {
      return Promise.reject(new Error('Word COM 联动仅支持 Windows 桌面版 Microsoft Word'));
    }
    if (this.proc && this.ready) {
      return Promise.resolve();
    }
    if (this.readyPromise) {
      return this.readyPromise;
    }

    this.readyPromise = new Promise((resolve, reject) => {
      if (!fs.existsSync(this.workerScript)) {
        this.readyPromise = null;
        reject(new Error(`word-com-worker.ps1 not found at ${this.workerScript}`));
        return;
      }

      const escapedPath = this.workerScript.replace(/'/g, "''");
      const bootstrapCmd = `$code = [System.IO.File]::ReadAllText('${escapedPath}', [System.Text.Encoding]::UTF8); & ([scriptblock]::Create($code))`;

      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', bootstrapCmd],
        {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );

      this.proc = child;
      this.buffer = '';
      let settled = false;
      let errBuf = '';

      const startupTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.readyPromise = null;
          try { child.kill(); } catch {}
          reject(new Error(`Word COM worker startup timeout${errBuf ? `: ${errBuf.slice(0, 200)}` : ''}`));
        }
      }, 10000);

      child.stderr.on('data', (chunk) => {
        if (errBuf.length < 2000) errBuf += chunk.toString('utf-8');
      });

      child.stdout.on('data', (chunk) => {
        this.buffer += chunk.toString('utf-8');
        let idx;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
          const rawLine = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (!rawLine.startsWith('B64:')) continue;

          let msg;
          try {
            const jsonStr = Buffer.from(rawLine.slice(4), 'base64').toString('utf-8');
            msg = JSON.parse(jsonStr);
          } catch {
            continue;
          }

          if (msg && msg.ready && !settled) {
            settled = true;
            clearTimeout(startupTimer);
            this.ready = true;
            this.readyPromise = null;
            resolve();
            continue;
          }

          if (this.inflight && String(msg.id || '') === String(this.inflight.id)) {
            const current = this.inflight;
            this.inflight = null;
            clearTimeout(current.timer);
            if (msg.ok && (current.action === 'status' || current.action === 'snapshot')) {
              this.lastStatus = {
                running: Boolean(msg.running),
                docCount: msg.docCount || 0,
                activeDoc: msg.activeDoc || null,
                selection: msg.selection || null,
                openDocs: Array.isArray(msg.openDocs) ? msg.openDocs : [],
                updatedAt: Date.now(),
              };
            }
            current.resolve(msg);
            this._drainQueue();
          }
        }
      });

      child.on('exit', () => {
        clearTimeout(startupTimer);
        if (this.proc === child) {
          this.proc = null;
          this.ready = false;
          this.readyPromise = null;
        }
        if (!settled) {
          settled = true;
          reject(new Error(`Word COM worker exited during startup${errBuf ? `: ${errBuf.slice(0, 200)}` : ''}`));
        }
        if (this.inflight) {
          const cur = this.inflight;
          this.inflight = null;
          clearTimeout(cur.timer);
          cur.reject(new Error('Word COM worker exited unexpectedly'));
        }
        this._drainQueue();
      });

      child.on('error', (err) => {
        clearTimeout(startupTimer);
        if (!settled) {
          settled = true;
          this.readyPromise = null;
          reject(err);
        }
      });
    });

    return this.readyPromise;
  }

  _drainQueue() {
    if (this.inflight || this.queue.length === 0 || this.closed) return;
    const item = this.queue.shift();
    this._ensureWorker()
      .then(() => {
        if (!this.proc || !this.proc.stdin.writable) {
          throw new Error('Word COM worker stdin is not writable');
        }
        const id = String(this.nextId++);
        const payload = JSON.stringify({ id, action: item.action, params: item.params || {} });
        const line = Buffer.from(payload, 'utf-8').toString('base64') + '\n';

        const timer = setTimeout(() => {
          if (this.inflight && this.inflight.id === id) {
            this.inflight = null;
            // Restart worker if hung on a COM modal dialog
            try { this.proc && this.proc.kill(); } catch {}
            this.proc = null;
            this.ready = false;
            item.reject(new Error(`Word COM 操作超时（${item.action}），请检查 Word 是否有未关闭的弹窗。`));
            this._drainQueue();
          }
        }, item.timeoutMs);

        this.inflight = {
          id,
          action: item.action,
          resolve: item.resolve,
          reject: item.reject,
          timer,
        };
        this.proc.stdin.write(line, 'utf-8');
      })
      .catch((err) => {
        item.reject(err);
        this._drainQueue();
      });
  }

  request(action, params = {}, timeoutMs = 15000) {
    if (this.closed) {
      return Promise.reject(new Error('WordBridge is closed'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ action, params, timeoutMs, resolve, reject });
      this._drainQueue();
    });
  }

  async close() {
    this.closed = true;
    while (this.queue.length > 0) {
      const item = this.queue.shift();
      item.reject(new Error('WordBridge closing'));
    }
    if (this.inflight) {
      clearTimeout(this.inflight.timer);
      this.inflight.reject(new Error('WordBridge closing'));
      this.inflight = null;
    }
    if (this.proc) {
      try {
        const line = Buffer.from(JSON.stringify({ id: 'exit', action: 'exit' }), 'utf-8').toString('base64') + '\n';
        if (this.proc.stdin.writable) this.proc.stdin.write(line, 'utf-8');
      } catch {}
      const p = this.proc;
      this.proc = null;
      this.ready = false;
      setTimeout(() => {
        try { p.kill(); } catch {}
      }, 250).unref();
    }
  }
}

module.exports = { WordBridge };
