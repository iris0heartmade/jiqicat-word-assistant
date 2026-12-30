'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const {
  ASSISTANT_CONV_MARKER,
  resolveAppDataDir,
  atomicWriteJson,
  readJsonSafe,
} = require('./paths');

function formatClock(ts = Date.now()) {
  const d = new Date(ts);
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function resolveAgentApiInvocation() {
  const exeEnv = (process.env.ANTIGRAVITY_AGENTAPI_EXE || '').trim();
  const file = exeEnv || 'agentapi';
  const isDirectAgentApi = !exeEnv || path.basename(exeEnv).toLowerCase().startsWith('agentapi');
  return {
    file,
    prefix: isDirectAgentApi ? [] : ['agentapi'],
  };
}

function runAgentApi(args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const { file, prefix } = resolveAgentApiInvocation();
    execFile(
      file,
      [...prefix, ...args],
      {
        encoding: 'utf-8',
        env: { ...process.env },
        timeout: timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: err.message, stderr: String(stderr || '') });
          return;
        }
        const raw = String(stdout || '').trim();
        try {
          resolve({ ok: true, data: raw ? JSON.parse(raw) : {}, raw });
        } catch {
          resolve({ ok: true, data: null, raw });
        }
      },
    );
  });
}

function extractConversationId(apiResult) {
  if (!apiResult || !apiResult.ok) return '';
  const d = apiResult.data;
  if (d && typeof d === 'object') {
    const direct =
      d.conversationId ||
      d.conversation_id ||
      (d.conversation && d.conversation.id) ||
      (d.response && (d.response.conversationId || d.response.conversation_id));
    if (typeof direct === 'string' && direct.trim()) return direct.trim();
  }
  const raw = apiResult.raw || '';
  const uuidMatch = raw.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
  return uuidMatch ? uuidMatch[0] : '';
}

function getHighestStepIndex(transcriptPath) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return -1;
    const lines = fs.readFileSync(transcriptPath, 'utf-8').split(/\r?\n/);
    let maxIdx = -1;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (obj && typeof obj.step_index === 'number' && obj.step_index > maxIdx) {
          maxIdx = obj.step_index;
        }
      } catch {}
    }
    return maxIdx;
  } catch {
    return -1;
  }
}

function readLatestPlannerResponse(transcriptPath, afterStepIndex = -1) {
  try {
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return null;
    const content = fs.readFileSync(transcriptPath, 'utf-8');
    const lines = content.split(/\r?\n/);
    let latest = null;
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        const obj = JSON.parse(t);
        if (
          obj &&
          obj.type === 'PLANNER_RESPONSE' &&
          typeof obj.content === 'string' &&
          obj.content.trim().length > 0 &&
          (typeof obj.step_index !== 'number' || obj.step_index > afterStepIndex)
        ) {
          latest = obj;
        }
      } catch {}
    }
    return latest;
  } catch {
    return null;
  }
}

class AssistantEngine {
  constructor(files, configStore, wordBridge, options = {}) {
    this.files = files;
    this.configStore = configStore;
    this.wordBridge = wordBridge;
    this.appDataDir = options.appDataDir || resolveAppDataDir();
    this.runAgentApiFn = options.runAgentApiFn || runAgentApi;
    this.onUpdated = typeof options.onUpdated === 'function' ? options.onUpdated : null;

    this.session = readJsonSafe(files.sessionPath, {}) || {};
    this.status = 'idle'; // 'idle' | 'thinking' | 'editing' | 'done' | 'error'
    this.currentAction = '🐾 待命中 · 选中 Word 文字或直接输入指令';
    this.startedAt = 0;
    this.finishedAt = 0;
    this.lastPrompt = '';
    this.lastReply = '';
    this.lastError = '';
    this.inFlight = false;
    this.activeRunId = 0;
    this.stopSignalReceived = false;

    const savedHist = readJsonSafe(files.historyPath, { timeline: [], messages: [] }) || {};
    this.timeline = Array.isArray(savedHist.timeline) ? savedHist.timeline.slice(-24) : [];
    this.messages = Array.isArray(savedHist.messages) ? savedHist.messages.slice(-16) : [];
  }

  _notify() {
    if (this.onUpdated) this.onUpdated();
  }

  _persistHistory() {
    try {
      atomicWriteJson(this.files.historyPath, {
        timeline: this.timeline.slice(-24),
        messages: this.messages.slice(-16),
      });
    } catch {}
  }

  pushStep(text, kind = 'info') {
    const clean = String(text || '').trim();
    if (!clean) return;
    const now = Date.now();
    this.timeline.push({
      ts: now,
      time: formatClock(now),
      text: clean.slice(0, 140),
      kind,
    });
    if (this.timeline.length > 24) {
      this.timeline = this.timeline.slice(-24);
    }
    this._persistHistory();
    this._notify();
  }

  getSnapshot() {
    const now = Date.now();
    const elapsedMs =
      this.inFlight && this.startedAt > 0
        ? Math.max(0, now - this.startedAt)
        : this.finishedAt > this.startedAt && this.startedAt > 0
          ? this.finishedAt - this.startedAt
          : 0;
    return {
      status: this.status,
      inFlight: this.inFlight,
      currentAction: this.currentAction,
      elapsedMs,
      startedAt: this.startedAt,
      finishedAt: this.finishedAt,
      conversationId: this.session.conversationId || '',
      lastPrompt: this.lastPrompt,
      lastReply: this.lastReply,
      lastError: this.lastError,
      timeline: this.timeline.slice(-12),
      messages: this.messages.slice(-10),
    };
  }

  reportWordToolStart(label) {
    if (this.inFlight) {
      this.status = 'editing';
    } else {
      this.status = 'editing';
      this.startedAt = Date.now();
    }
    this.currentAction = label || '✍️ 正在操作 Word 文档...';
    this.pushStep(this.currentAction, 'word');
  }

  reportWordToolFinish(action, ok, detail = '') {
    if (!ok) {
      this.pushStep(`⚠️ Word 操作失败 (${action}): ${String(detail || '').slice(0, 80)}`, 'error');
    } else {
      const doneText = detail ? `✓ ${detail}` : `✓ 完成 Word 操作 (${action})`;
      this.pushStep(doneText, 'ok');
    }
    if (!this.inFlight) {
      this.status = ok ? 'done' : 'error';
      this.finishedAt = Date.now();
      this.currentAction = ok ? '✅ Word 协同编辑已完成' : `⚠️ ${String(detail || '操作失败').slice(0, 60)}`;
      this._notify();
    }
  }

  ingestHookEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    const phase = String(evt.phase || '');
    const label = String(evt.label || '').trim();

    if (evt.hookEventName === 'Stop') {
      this.stopSignalReceived = true;
      if (!this.inFlight && this.status === 'editing') {
        this.status = 'done';
        this.finishedAt = Date.now();
        this.currentAction = '✅ 本轮 Word 协同修改已完成';
      }
      this._notify();
      return;
    }

    if (phase === 'thinking') {
      this.status = 'thinking';
      if (label) this.currentAction = label;
      this.pushStep(this.currentAction, 'thinking');
    } else if (phase === 'editing' || phase === 'working') {
      this.status = phase === 'editing' ? 'editing' : 'thinking';
      if (label) {
        this.currentAction = label;
        this.pushStep(label, phase === 'editing' ? 'word' : 'info');
      }
    } else if (phase === 'error') {
      if (label) this.pushStep(label, 'error');
    }
  }

  resetConversation() {
    this.session = {};
    try {
      atomicWriteJson(this.files.sessionPath, this.session);
    } catch {}
    this.status = 'idle';
    this.currentAction = '✨ 已开启全新 Word 写作对话';
    this.lastReply = '';
    this.lastError = '';
    this.messages = [];
    this.pushStep('✨ 已重置写作对话上下文', 'info');
    this._persistHistory();
    this._notify();
    return { ok: true };
  }

  _buildPrompt(userPrompt, snapshot, cfg, trackChanges) {
    const parts = [
      ASSISTANT_CONV_MARKER,
      '你是「极其猫 Word 写作助手」，正在和用户实时协同编辑其本地打开的 Microsoft Word 文档。',
      '',
      '【执行规则】',
      '1. 请直接调用 Word MCP 工具（服务器名 `jiqicat-word-assistant_jiqicat_word_com` 或 `jiqicat_word_com` 下的 `word_*` 工具）来读取和修改用户当前打开的 Word 文档（无需用户保存或关闭文档）。',
      `2. 本次修改的修订模式（Track Changes）偏好：trackChanges = ${trackChanges ? 'true（开启修订模式，让用户可在 Word 里直观审阅接受/拒绝）' : 'false（直接修改原文）'}。`,
      '3. 若用户要求润色/改写/精简选中文字，优先调用 `word_replace_selection`；若在光标处续写，调用 `word_insert_at_cursor`；若修改特定段落，调用 `word_edit_paragraph`；若审阅提意见，调用 `word_add_comment` 插入批注；如需看更多上下文，可调用 `word_read_document`。',
      '4. 不要轻易调用 `word_save`，除非用户明确要求保存。',
      '5. 修改完成后，用 1~3 句简洁可爱的中文总结你刚才在 Word 里改了什么（适合直接展示在桌面小悬浮条里）。',
    ];

    if (cfg.writingStylePrompt) {
      parts.push(`6. 用户全局写作风格偏好：${cfg.writingStylePrompt}`);
    }

    if (cfg.autoAttachWordContext && snapshot && snapshot.running && snapshot.activeDoc) {
      const doc = snapshot.activeDoc;
      const sel = snapshot.selection || {};
      parts.push('', '【当前 Word 实时快照（免保存直接读取）】');
      parts.push(
        `- 文档名：${doc.name}（共 ${doc.paragraphCount} 段 / 约 ${doc.wordCount} 字，修订模式当前为 ${doc.trackRevisions ? '开启' : '关闭'}）`,
      );
      if (sel.hasSelection && sel.text) {
        parts.push(`- 用户当前选中范围：第 ${sel.startParaIndex}~${sel.endParaIndex} 段（共 ${sel.charCount} 字）`);
        parts.push('```text');
        parts.push(sel.text);
        parts.push('```');
      } else {
        parts.push(`- 用户当前无选中文字，光标位于第 ${sel.startParaIndex || 1} 段`);
        if (sel.cursorParagraphText) {
          parts.push(`- 光标所在段全文：「${sel.cursorParagraphText}」`);
        }
      }
      if (Array.isArray(sel.contextBefore) && sel.contextBefore.length > 0) {
        parts.push(
          '- 前文参考：' +
            sel.contextBefore.map((p) => `[第${p.index}段] ${p.text.slice(0, 140)}`).join(' | '),
        );
      }
      if (Array.isArray(sel.contextAfter) && sel.contextAfter.length > 0) {
        parts.push(
          '- 后文参考：' +
            sel.contextAfter.map((p) => `[第${p.index}段] ${p.text.slice(0, 140)}`).join(' | '),
        );
      }
    } else if (cfg.autoAttachWordContext) {
      parts.push('', '【提示】当前未检测到已打开的 Word 文档；若用户刚刚打开，可先调用 `word_status` 确认。');
    }

    parts.push('', '【用户指令】', userPrompt);
    return parts.join('\n');
  }

  async submitUserPrompt(rawPrompt, options = {}) {
    const userPrompt = String(rawPrompt || '').trim();
    if (!userPrompt) {
      return { ok: false, error: '请输入要让极其猫处理的指令。' };
    }
    if (this.inFlight) {
      return { ok: false, error: '极其猫正在处理上一条指令，请稍候几秒喵~' };
    }

    const cfg = this.configStore.getConfig();
    const trackChanges =
      typeof options.trackChanges === 'boolean' ? options.trackChanges : cfg.trackChangesDefault;

    const runId = ++this.activeRunId;
    this.inFlight = true;
    this.stopSignalReceived = false;
    this.status = 'thinking';
    this.startedAt = Date.now();
    this.finishedAt = 0;
    this.lastPrompt = userPrompt;
    this.lastError = '';
    this.currentAction = '📖 正在读取当前 Word 文档与选区...';

    this.messages.push({
      role: 'user',
      text: userPrompt,
      time: formatClock(this.startedAt),
    });
    if (this.messages.length > 16) this.messages = this.messages.slice(-16);
    this.pushStep(`🗣️ 收到指令：${userPrompt.slice(0, 60)}`, 'user');

    // Run asynchronously so HTTP caller returns immediately
    this._executeRun(runId, userPrompt, cfg, trackChanges).catch(() => {});
    return { ok: true, accepted: true, runId };
  }

  async _executeRun(runId, userPrompt, cfg, trackChanges) {
    try {
      let snapshot = null;
      if (cfg.autoAttachWordContext) {
        try {
          snapshot = await this.wordBridge.request('snapshot', {}, 8000);
        } catch {
          snapshot = null;
        }
      }

      if (snapshot && snapshot.running && snapshot.activeDoc) {
        const selInfo =
          snapshot.selection && snapshot.selection.hasSelection
            ? `已锁定选区 ${snapshot.selection.charCount} 字`
            : `光标在第 ${snapshot.selection ? snapshot.selection.startParaIndex : 1} 段`;
        this.pushStep(`📄 已连接「${snapshot.activeDoc.name}」(${selInfo})`, 'word');
      }

      this.currentAction = '🧠 极其猫正在思考修改方案...';
      this._notify();

      const fullPrompt = this._buildPrompt(userPrompt, snapshot, cfg, trackChanges);
      let convId = this.session.conversationId || '';
      let transcriptPath = convId
        ? path.join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
        : '';
      let prevStepIdx = transcriptPath ? getHighestStepIndex(transcriptPath) : -1;

      let apiRes;
      if (convId) {
        apiRes = await this.runAgentApiFn([
          'send-message',
          '--as-user',
          `--model=${cfg.aiModel}`,
          convId,
          fullPrompt,
        ]);
        if (!apiRes.ok) {
          convId = '';
        }
      }

      if (!convId) {
        apiRes = await this.runAgentApiFn([
          'new-conversation',
          `--model=${cfg.aiModel}`,
          '--title=[极其猫 Word 写作助手]',
          fullPrompt,
        ]);
        if (!apiRes.ok) {
          throw new Error(apiRes.error || '调用 Antigravity agentapi 失败');
        }
        convId = extractConversationId(apiRes);
        if (!convId) {
          throw new Error('无法解析新建写作对话 ID');
        }
        this.session = {
          conversationId: convId,
          createdAt: Date.now(),
          updatedAt: Date.now(),
        };
        atomicWriteJson(this.files.sessionPath, this.session);
        transcriptPath = path.join(
          this.appDataDir,
          'brain',
          convId,
          '.system_generated',
          'logs',
          'transcript.jsonl',
        );
        prevStepIdx = -1;
      }

      // Poll transcript.jsonl up to 180 seconds for completion
      const deadline = Date.now() + 180000;
      let latestReply = '';
      let latestStepSeen = prevStepIdx;
      let stableSince = 0;

      while (Date.now() < deadline && this.activeRunId === runId) {
        const resp = readLatestPlannerResponse(transcriptPath, prevStepIdx);
        if (resp && resp.content) {
          const stepNum = typeof resp.step_index === 'number' ? resp.step_index : prevStepIdx + 1;
          if (stepNum > latestStepSeen || resp.content !== latestReply) {
            latestStepSeen = stepNum;
            latestReply = resp.content.trim();
            stableSince = Date.now();
          }
          // Finish immediately once Stop hook arrived, or after response stays stable for 2.2s
          if (this.stopSignalReceived || (stableSince > 0 && Date.now() - stableSince >= 2200)) {
            break;
          }
        } else if (this.stopSignalReceived) {
          // Give transcript flush 800ms after Stop hook
          await new Promise((r) => setTimeout(r, 800));
          const finalResp = readLatestPlannerResponse(transcriptPath, prevStepIdx);
          if (finalResp && finalResp.content) {
            latestReply = finalResp.content.trim();
          }
          break;
        }
        await new Promise((r) => setTimeout(r, 500));
      }

      if (this.activeRunId !== runId) return;

      // Refresh Word status immediately so selection/word count updates
      this.wordBridge.request('status', {}, 5000).catch(() => {});

      if (!latestReply) {
        if (this.stopSignalReceived) {
          latestReply = '已完成本次 Word 协同操作，请在 Word 窗口查看最新变动喵~';
        } else {
          throw new Error('等待 AI 响应超时（3 分钟），可在 Antigravity 对话中查看详细进度。');
        }
      }

      this.lastReply = latestReply;
      this.status = 'done';
      this.finishedAt = Date.now();
      const firstLine = latestReply.replace(/\s+/g, ' ').trim();
      this.currentAction = `✅ ${firstLine.length > 52 ? firstLine.slice(0, 52) + '…' : firstLine}`;
      this.messages.push({
        role: 'assistant',
        text: latestReply,
        time: formatClock(this.finishedAt),
      });
      if (this.messages.length > 16) this.messages = this.messages.slice(-16);
      this.pushStep('✅ 已完成本轮 Word 协同修改', 'ok');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.status = 'error';
      this.finishedAt = Date.now();
      this.lastError = msg;
      this.currentAction = `⚠️ ${msg.slice(0, 64)}`;
      this.pushStep(`⚠️ 出错：${msg.slice(0, 90)}`, 'error');
    } finally {
      if (this.activeRunId === runId) {
        this.inFlight = false;
        this._persistHistory();
        this._notify();
      }
    }
  }
}

module.exports = { AssistantEngine };
