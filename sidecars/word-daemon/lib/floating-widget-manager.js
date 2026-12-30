'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

/**
 * Manages the always-on-top Windows WPF floating desktop input bar
 * (`scripts/floating-widget.ps1`) for Jiqicat Word Assistant.
 */
class FloatingWidgetManager {
  constructor(options = {}) {
    this.scriptPath = options.scriptPath || path.join(__dirname, '..', 'scripts', 'floating-widget.ps1');
    this.assetsDir = options.assetsDir || path.join(__dirname, '..', 'web', 'assets');
    this.platform = options.platform || process.platform;
    this.dryRun = Boolean(options.dryRun || process.env.JIQICAT_WORD_DRY_RUN === '1');
    this.onClosedByUser = typeof options.onClosedByUser === 'function' ? options.onClosedByUser : null;

    this.proc = null;
    this.isOpen = false;
    this.closing = false;
    this.lastError = null;
  }

  getStatus() {
    return {
      isOpen: this.isOpen,
      pid: this.proc ? this.proc.pid : null,
      supported: this.platform === 'win32',
      dryRun: this.dryRun,
      lastError: this.lastError,
    };
  }

  open(params = {}) {
    if (this.isOpen) return { ok: true, alreadyOpen: true };
    this.closing = false;
    this.lastError = null;

    if (this.dryRun) {
      this.isOpen = true;
      return { ok: true, dryRun: true };
    }

    if (this.platform !== 'win32') {
      this.lastError = '桌面悬浮写作条仅支持 Windows 系统';
      return { ok: false, error: this.lastError };
    }

    if (!fs.existsSync(this.scriptPath)) {
      this.lastError = `floating-widget.ps1 not found at ${this.scriptPath}`;
      return { ok: false, error: this.lastError };
    }

    const escapedPath = this.scriptPath.replace(/'/g, "''");
    const bootstrapCmd = `$code = [System.IO.File]::ReadAllText('${escapedPath}', [System.Text.Encoding]::UTF8); & ([scriptblock]::Create($code))`;

    const env = {
      ...process.env,
      JIQICAT_WORD_BASE_URL: params.baseUrl || '',
      JIQICAT_WORD_TOKEN: params.token || '',
      JIQICAT_WORD_ASSETS_DIR: this.assetsDir,
    };

    try {
      const child = spawn(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-WindowStyle', 'Hidden', '-Command', bootstrapCmd],
        {
          env,
          detached: false,
          stdio: ['ignore', 'ignore', 'pipe'],
          windowsHide: true,
        },
      );

      this.proc = child;
      this.isOpen = true;

      let errBuf = '';
      child.stderr.on('data', (chunk) => {
        if (errBuf.length < 1500) errBuf += chunk.toString('utf-8');
      });

      child.on('exit', () => {
        if (this.proc === child) this.proc = null;
        const wasOpen = this.isOpen;
        this.isOpen = false;
        if (errBuf.trim()) {
          this.lastError = errBuf.trim().slice(0, 400);
        }
        if (wasOpen && !this.closing && this.onClosedByUser) {
          this.onClosedByUser();
        }
      });

      child.on('error', (err) => {
        if (this.proc === child) this.proc = null;
        this.isOpen = false;
        this.lastError = err instanceof Error ? err.message : String(err);
      });

      return { ok: true, pid: child.pid };
    } catch (err) {
      this.isOpen = false;
      this.lastError = err instanceof Error ? err.message : String(err);
      return { ok: false, error: this.lastError };
    }
  }

  close() {
    this.closing = true;
    const wasOpen = this.isOpen;
    this.isOpen = false;

    if (this.dryRun) {
      this.closing = false;
      return Promise.resolve({ ok: true, wasOpen, dryRun: true });
    }

    if (this.proc) {
      try {
        this.proc.kill();
      } catch {}
      this.proc = null;
    }

    this.closing = false;
    return Promise.resolve({ ok: true, wasOpen });
  }
}

module.exports = { FloatingWidgetManager };
