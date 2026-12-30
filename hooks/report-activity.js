'use strict';

const http = require('node:http');
const path = require('node:path');
const {
  resolveSharedDataDir,
  readJsonSafe,
  getDataFiles,
} = require('../sidecars/word-daemon/lib/paths');

const INTERNAL_CHATTER_MARKER = '[JIQICAT_CHATTER_INTERNAL]';

function readStdin(timeoutMs = 500) {
  return new Promise((resolve) => {
    let done = false;
    const chunks = [];
    const finish = () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString('utf-8'));
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref();
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.on('error', () => {
      clearTimeout(timer);
      finish();
    });
    process.stdin.resume();
  });
}

function httpPostJson(urlString, headers, bodyObj, timeoutMs = 260) {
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
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, data: null });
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

async function fetchConversationSummariesFromLs() {
  const lsAddr = (process.env.ANTIGRAVITY_LS_ADDRESS || '').trim();
  const csrf = (process.env.ANTIGRAVITY_CSRF_TOKEN || '').trim();
  if (!lsAddr || !csrf) return null;
  const res = await httpPostJson(
    `http://${lsAddr}/product.v1.ConversationService/ListConversations`,
    {
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrf,
    },
    { pageSize: 18, includeArchived: false },
    220,
  );
  if (!res.ok || !res.data || !Array.isArray(res.data.conversations)) return null;
  return res.data.conversations
    .filter((c) => c && c.id)
    .map((c) => ({
      id: c.id,
      title: (c.annotations && c.annotations.title) || (c.state && c.state.summary) || '',
      projectId: (c.metadata && c.metadata.projectId) || '',
      runState: (c.state && c.state.runState) || 'RUN_STATE_IDLE',
      updateTime: (c.state && c.state.updateTime) || '',
    }));
}

function shortBase(filePath) {
  if (!filePath || typeof filePath !== 'string') return '';
  const b = path.basename(filePath.replace(/[\\/]+$/, ''));
  return b.length > 26 ? `${b.slice(0, 24)}…` : b;
}

function friendlyToolLabel(toolName, args) {
  const n = String(toolName || '').toLowerCase();
  const innerTool = args && typeof args.ToolName === 'string' ? args.ToolName.toLowerCase() : '';
  const target = innerTool || n;

  if (target.includes('word_status')) return '🔍 正在查看 Word 文档与选区状态...';
  if (target.includes('word_read_selection')) return '📖 正在读取 Word 当前选中内容...';
  if (target.includes('word_read_document')) return '📄 正在阅读 Word 文档段落...';
  if (target.includes('word_replace_selection')) return '✍️ 正在实时改写 Word 选中文字...';
  if (target.includes('word_insert_at_cursor')) return '✍️ 正在光标处写入新内容...';
  if (target.includes('word_edit_paragraph')) return '✏️ 正在实时修改指定段落...';
  if (target.includes('word_find_replace')) return '🔁 正在 Word 文档中精准替换...';
  if (target.includes('word_add_comment')) return '💬 正在向 Word 插入批注...';
  if (target.includes('word_list_comments')) return '🗒️ 正在查看 Word 现有批注...';
  if (target.includes('word_toggle_track_changes')) return '🛡️ 正在切换 Word 修订模式...';
  if (target.includes('word_save')) return '💾 正在保存 Word 文档...';

  if (target === 'read_file' || target === 'view_file') {
    const f = shortBase(args && (args.Path || args.AbsolutePath));
    return f ? `📂 正在查阅项目文件「${f}」...` : '📂 正在查阅项目资料文件...';
  }
  if (target === 'edit_file' || target === 'write_file') {
    const f = shortBase(args && (args.Path || args.TargetFile));
    return f ? `📝 正在更新项目文件「${f}」...` : '📝 正在更新项目资料文件...';
  }
  if (target === 'search_web') return '🌐 正在联网查阅参考资料...';
  if (target === 'run_command') return '⚙️ 正在检索或处理项目数据...';
  if (target.includes('mcp')) return `🧩 正在调用工具 (${innerTool || toolName})...`;
  return `🐾 正在执行 ${toolName || '任务'}...`;
}

async function main() {
  try {
    const raw = (await readStdin(450)).trim();
    if (!raw) {
      process.stdout.write('{}\n');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      process.stdout.write('{}\n');
      return;
    }

    if (typeof payload.lastUserInput === 'string' && payload.lastUserInput.includes(INTERNAL_CHATTER_MARKER)) {
      process.stdout.write('{}\n');
      return;
    }

    const files = getDataFiles(resolveSharedDataDir());
    const info = readJsonSafe(files.serverInfoPath, null);
    if (!info || !info.host || !info.port) {
      process.stdout.write('{}\n');
      return;
    }

    const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
    const hookEventName = typeof payload.hookEventName === 'string' ? payload.hookEventName.trim() : '';
    const toolName = (payload.toolCall && payload.toolCall.name) || '';
    const toolArgs = (payload.toolCall && payload.toolCall.args) || {};
    const isWordTool =
      String(toolName).toLowerCase().includes('word_') ||
      String(toolArgs.ServerName || '').toLowerCase().includes('word') ||
      String(toolArgs.ToolName || '').toLowerCase().includes('word_');

    let label = '';
    let phase = 'working';
    if (hookEventName === 'PreInvocation') {
      label = '🧠 极其猫正在思考与统筹项目资料...';
      phase = 'thinking';
    } else if (hookEventName === 'PreToolUse') {
      label = friendlyToolLabel(toolName, toolArgs);
      phase = isWordTool ? 'editing' : 'working';
    } else if (hookEventName === 'PostToolUse') {
      label = payload.error
        ? `⚠️ 工具执行异常: ${String(payload.error).slice(0, 48)}`
        : `✓ 完成 ${toolArgs.ToolName || toolName || '步骤'}`;
      phase = payload.error ? 'error' : 'step_done';
    } else if (hookEventName === 'Stop') {
      label = '✅ 本轮协作已完成！';
      phase = 'done';
    }

    // Pull lightweight conversation catalog on PreInvocation / Stop so the widget always has fresh titles
    let conversations = null;
    if (hookEventName === 'PreInvocation' || hookEventName === 'Stop') {
      conversations = await fetchConversationSummariesFromLs();
    }

    const headers = {};
    if (info.token) headers['x-sidecar-token'] = info.token;
    await httpPostJson(
      `http://${info.host}:${info.port}/api/hook-event`,
      headers,
      {
        conversationId: convId,
        projectId: (process.env.ANTIGRAVITY_PROJECT_ID || '').trim(),
        workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
        cwd: typeof payload.cwd === 'string' ? payload.cwd : '',
        hookEventName,
        toolName: toolArgs.ToolName || toolName,
        label,
        phase,
        isWordTool,
        error: payload.error || '',
        conversations,
        ts: Date.now(),
      },
      260,
    );
  } catch {}
  process.stdout.write('{}\n');
}

main();
