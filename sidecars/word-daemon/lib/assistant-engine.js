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
  constructor(files, configStore, wordBridge, conversationHub, options = {}) {
    this.files = files;
    this.configStore = configStore;
    this.wordBridge = wordBridge;
    this.conversationHub = conversationHub;
    this.appDataDir = options.appDataDir || resolveAppDataDir();
    this.runAgentApiFn = options.runAgentApiFn || runAgentApi;
    this.onUpdated = typeof options.onUpdated === 'function' ? options.onUpdated : null;

    this.session = readJsonSafe(files.sessionPath, {}) || {};
    this.status = 'idle'; // 'idle' | 'thinking' | 'editing' | 'done' | 'error'
    this.currentAction = '🐾 待命中 · 已作为 Antigravity 悬浮交互窗就绪';
    this.startedAt = 0;
    this.finishedAt = 0;
    this.lastPrompt = '';
    this.lastReply = '';
    this.lastError = '';
    this.inFlight = false;
    this.activeRunId = 0;
    this.activeConvId = '';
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

  getBoundTarget() {
    const wordStatus = this.wordBridge ? this.wordBridge.getCachedStatus() : null;
    return this.conversationHub ? this.conversationHub.resolveTarget(wordStatus) : null;
  }

  getSnapshot() {
    const now = Date.now();
    const target = this.getBoundTarget();
    const elapsedMs =
      (this.inFlight || this.status === 'thinking' || this.status === 'editing') && this.startedAt > 0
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
      conversationId: (target && target.id) || this.session.conversationId || '',
      boundTarget: target,
      lastPrompt: this.lastPrompt,
      lastReply: this.lastReply,
      lastError: this.lastError,
      timeline: this.timeline.slice(-12),
      messages: this.messages.slice(-10),
    };
  }

  reportWordToolStart(label) {
    if (!this.inFlight && this.status !== 'thinking' && this.status !== 'editing') {
      this.startedAt = Date.now();
    }
    this.status = 'editing';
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
      this.currentAction = ok ? '✅ Word 实时编辑已完成' : `⚠️ ${String(detail || '操作失败').slice(0, 60)}`;
      this._notify();
    }
  }

  ingestHookEvent(evt) {
    if (!evt || typeof evt !== 'object') return;
    if (this.conversationHub) {
      this.conversationHub.ingestCatalogFromHook(evt);
    }

    const evtConvId = String(evt.conversationId || '').trim();
    const target = this.getBoundTarget();
    const trackedId = this.activeConvId || (target && target.id) || '';
    const isTrackedConv = Boolean(evtConvId && trackedId && evtConvId === trackedId);
    const isWordTool = Boolean(evt.isWordTool);

    // Track activity if it belongs to our bound conversation OR calls any Word MCP tool
    if (!isTrackedConv && !isWordTool) return;

    const phase = String(evt.phase || '');
    const label = String(evt.label || '').trim();

    if (evt.hookEventName === 'Stop') {
      if (isTrackedConv) this.stopSignalReceived = true;
      if (!this.inFlight) {
        // Also read latest reply from main-window conversation so the floating drawer stays in sync!
        if (evtConvId) {
          const tPath = path.join(this.appDataDir, 'brain', evtConvId, '.system_generated', 'logs', 'transcript.jsonl');
          const resp = readLatestPlannerResponse(tPath, -1);
          if (resp && resp.content) {
            this.lastReply = resp.content.trim();
            const oneLine = this.lastReply.replace(/\s+/g, ' ').trim();
            this.currentAction = `✅ ${oneLine.length > 52 ? oneLine.slice(0, 52) + '…' : oneLine}`;
          } else {
            this.currentAction = '✅ 本轮协作已完成！';
          }
        }
        this.status = 'done';
        this.finishedAt = Date.now();
      }
      this._notify();
      return;
    }

    if (!this.inFlight && this.status !== 'thinking' && this.status !== 'editing') {
      this.startedAt = Date.now();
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

  bindConversation(mode = 'auto', conversationId = '') {
    if (mode === 'pinned' && conversationId) {
      this.configStore.updateConfig({ bindMode: 'pinned', boundConversationId: conversationId });
      const info = this.conversationHub ? this.conversationHub.getConversation(conversationId) : null;
      const title = (info && info.title) || conversationId.slice(0, 8);
      this.currentAction = `🔗 已锁定对话「${title.slice(0, 26)}」`;
      this.pushStep(this.currentAction, 'info');
    } else {
      this.configStore.updateConfig({ bindMode: 'auto', boundConversationId: '' });
      const target = this.getBoundTarget();
      const title = (target && target.title) || '最近活跃项目会话';
      this.currentAction = `🔄 已切回自动跟随（当前：${title.slice(0, 22)}）`;
      this.pushStep(this.currentAction, 'info');
    }
    this._notify();
    return { ok: true, config: this.configStore.getConfig(), boundTarget: this.getBoundTarget() };
  }

  async startNewProjectConversation(projectIdOverride = '', title = '') {
    const curTarget = this.getBoundTarget();
    const projectId = projectIdOverride || (curTarget && curTarget.projectId) || '';
    if (this.conversationHub) {
      const created = await this.conversationHub.createProjectConversation(
        projectId,
        title || '极其猫 Word 写作协同',
      );
      if (created && created.ok && created.conversation) {
        this.configStore.updateConfig({
          bindMode: 'pinned',
          boundConversationId: created.conversation.id,
        });
        this.status = 'idle';
        this.lastReply = '';
        this.lastError = '';
        this.messages = [];
        this.currentAction = `✨ 已在当前项目新建并绑定对话「${created.conversation.title}」`;
        this.pushStep(this.currentAction, 'ok');
        this._persistHistory();
        this._notify();
        return { ok: true, conversation: created.conversation };
      }
    }

    // Fallback: clear pinned id so next prompt creates a fresh conversation
    this.session = {};
    try { atomicWriteJson(this.files.sessionPath, this.session); } catch {}
    this.configStore.updateConfig({ bindMode: 'pinned', boundConversationId: '__NEW__' });
    this.status = 'idle';
    this.lastReply = '';
    this.lastError = '';
    this.messages = [];
    this.currentAction = '✨ 发送下一条消息时将开启全新写作对话';
    this.pushStep(this.currentAction, 'info');
    this._persistHistory();
    this._notify();
    return { ok: true, deferred: true };
  }

  _buildPrompt(userPrompt, snapshot, cfg, trackChanges) {
    const parts = [];

    if (cfg.autoAttachWordContext && snapshot && snapshot.running && snapshot.activeDoc) {
      const doc = snapshot.activeDoc;
      const sel = snapshot.selection || {};
      parts.push(`[极其猫桌面悬浮窗 · Word 实时上下文]`);
      parts.push(
        `- 当前 Word 文档：${doc.name}（共 ${doc.paragraphCount} 段 / 约 ${doc.wordCount} 字；本次修订模式偏好：trackChanges=${trackChanges ? 'true' : 'false'}）`,
      );
      if (doc.localPath) {
        parts.push(`- 本地路径：${doc.localPath}`);
      }
      if (sel.hasSelection && sel.text) {
        parts.push(`- 当前选中范围：第 ${sel.startParaIndex}~${sel.endParaIndex} 段（${sel.charCount} 字）`);
        parts.push('```text');
        parts.push(sel.text);
        parts.push('```');
      } else {
        parts.push(`- 当前无选区，光标位于第 ${sel.startParaIndex || 1} 段`);
        if (sel.cursorParagraphText) {
          parts.push(`- 光标所在段：「${sel.cursorParagraphText}」`);
        }
      }
      if (Array.isArray(sel.contextBefore) && sel.contextBefore.length > 0) {
        parts.push('- 前文相邻段落：');
        for (const p of sel.contextBefore) {
          parts.push(`  [第${p.index}段] ${String(p.text || '').slice(0, 600)}`);
        }
      }
      if (Array.isArray(sel.contextAfter) && sel.contextAfter.length > 0) {
        parts.push('- 后文相邻段落：');
        for (const p of sel.contextAfter) {
          parts.push(`  [第${p.index}段] ${String(p.text || '').slice(0, 600)}`);
        }
      }
      parts.push(
        `- 协作提示：你处于当前写作项目会话中，可自行决定查阅或更新项目目录中的设定集/数据库/大纲/其他文档，并直接调用 Word MCP（\`jiqicat-word-assistant_jiqicat_word_com\` 的 \`word_*\` 工具）免保存实时编辑当前打开的 Word 文档（默认遵循上述 trackChanges 偏好，勿随意保存）。`,
      );
      if (cfg.writingStylePrompt) {
        parts.push(`- 风格补充：${cfg.writingStylePrompt}`);
      }
      parts.push('', userPrompt);
    } else {
      parts.push(userPrompt);
    }

    return parts.join('\n');
  }

  async submitUserPrompt(rawPrompt, options = {}) {
    const userPrompt = String(rawPrompt || '').trim();
    if (!userPrompt) {
      return { ok: false, error: '请输入要发送的指令。' };
    }
    if (this.inFlight) {
      return { ok: false, error: '当前绑定的对话正在处理中，请稍候喵~' };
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
    this.currentAction = '📖 正在读取 Word 实时坐标与项目会话...';

    this.messages.push({
      role: 'user',
      text: userPrompt,
      time: formatClock(this.startedAt),
    });
    if (this.messages.length > 16) this.messages = this.messages.slice(-16);
    this.pushStep(`🗣️ 发送指令：${userPrompt.slice(0, 60)}`, 'user');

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

      if (this.conversationHub) {
        await this.conversationHub.refreshFromLanguageServer(false).catch(() => {});
      }

      const wantForceNew = cfg.bindMode === 'pinned' && cfg.boundConversationId === '__NEW__';
      const target = wantForceNew ? null : this.conversationHub ? this.conversationHub.resolveTarget(snapshot) : null;
      let convId = (target && target.id) || '';

      if (snapshot && snapshot.running && snapshot.activeDoc) {
        const selInfo =
          snapshot.selection && snapshot.selection.hasSelection
            ? `已选 ${snapshot.selection.charCount} 字`
            : `第 ${snapshot.selection ? snapshot.selection.startParaIndex : 1} 段`;
        const targetLabel = target && target.title ? ` → 会话「${target.title.slice(0, 18)}」` : '';
        this.pushStep(`📄 ${snapshot.activeDoc.name} (${selInfo})${targetLabel}`, 'word');
      }

      this.currentAction = '🧠 已投递至 Antigravity 项目会话，思考中...';
      this._notify();

      const fullPrompt = this._buildPrompt(userPrompt, snapshot, cfg, trackChanges);
      let transcriptPath = convId
        ? path.join(this.appDataDir, 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl')
        : '';
      let prevStepIdx = transcriptPath ? getHighestStepIndex(transcriptPath) : -1;

      const modelArgs = cfg.aiModel && cfg.aiModel !== 'inherit' ? [`--model=${cfg.aiModel}`] : [];
      let apiRes;

      if (convId) {
        this.activeConvId = convId;
        apiRes = await this.runAgentApiFn([
          'send-message',
          '--as-user',
          ...modelArgs,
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
          ...modelArgs,
          '--title=[极其猫 Word 写作助手]',
          `${ASSISTANT_CONV_MARKER}\n${fullPrompt}`,
        ]);
        if (!apiRes.ok) {
          throw new Error(apiRes.error || '调用 Antigravity agentapi 失败');
        }
        convId = extractConversationId(apiRes);
        if (!convId) {
          throw new Error('无法解析新建写作对话 ID');
        }
        this.activeConvId = convId;
        this.session = { conversationId: convId, createdAt: Date.now(), updatedAt: Date.now() };
        atomicWriteJson(this.files.sessionPath, this.session);
        if (wantForceNew) {
          this.configStore.updateConfig({ bindMode: 'pinned', boundConversationId: convId });
        }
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

      // Poll transcript.jsonl up to 240 seconds (project reads + Word edits can take multiple steps)
      const deadline = Date.now() + 240000;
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
          if (this.stopSignalReceived || (stableSince > 0 && Date.now() - stableSince >= 2500)) {
            break;
          }
        } else if (this.stopSignalReceived) {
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

      this.wordBridge.request('status', {}, 5000).catch(() => {});

      if (!latestReply) {
        if (this.stopSignalReceived) {
          latestReply = '已完成本次协作，请在 Word 或 Antigravity 对话中查看结果喵~';
        } else {
          throw new Error('等待响应超时，可在 Antigravity 主窗口继续查看进度。');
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
      this.pushStep('✅ 本轮协作已完成', 'ok');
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
        this.activeConvId = '';
        this._persistHistory();
        this._notify();
      }
    }
  }
}

module.exports = { AssistantEngine };
