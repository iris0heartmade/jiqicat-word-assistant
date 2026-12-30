'use strict';

const http = require('node:http');
const {
  ASSISTANT_CONV_MARKER,
  resolveSharedDataDir,
  readJsonSafe,
  getDataFiles,
} = require('../sidecars/word-daemon/lib/paths');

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

function httpPostJson(urlString, headers, bodyObj, timeoutMs = 280) {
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
          res.resume();
          res.on('end', () => resolve(true));
        },
      );
      req.on('error', () => resolve(false));
      req.on('timeout', () => {
        req.destroy();
        resolve(false);
      });
      req.write(payload);
      req.end();
    } catch {
      resolve(false);
    }
  });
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
  if (target.includes('word_find_replace')) return '🔁 正在文档中执行精准替换...';
  if (target.includes('word_add_comment')) return '💬 正在向 Word 插入批注...';
  if (target.includes('word_list_comments')) return '🗒️ 正在查看 Word 现有批注...';
  if (target.includes('word_toggle_track_changes')) return '🛡️ 正在切换 Word 修订模式...';
  if (target.includes('word_save')) return '💾 正在保存 Word 文档...';
  if (target.includes('search_web')) return '🌐 正在联网查阅参考资料...';
  if (target.includes('read_file')) return '📂 正在读取本地参考文件...';
  if (target.includes('run_command')) return '⚙️ 正在执行辅助工具命令...';
  if (target.includes('mcp')) return `🧩 正在调用写作工具 (${innerTool || toolName})...`;
  return `🐾 正在执行 ${toolName || '思考'}...`;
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

    const files = getDataFiles(resolveSharedDataDir());
    const info = readJsonSafe(files.serverInfoPath, null);
    if (!info || !info.host || !info.port) {
      process.stdout.write('{}\n');
      return;
    }

    const session = readJsonSafe(files.sessionPath, {}) || {};
    const convId = typeof payload.conversationId === 'string' ? payload.conversationId.trim() : '';
    const hookEventName = typeof payload.hookEventName === 'string' ? payload.hookEventName.trim() : '';
    const toolName = (payload.toolCall && payload.toolCall.name) || '';
    const toolArgs = (payload.toolCall && payload.toolCall.args) || {};

    const isWordAssistantConv =
      (session.conversationId && session.conversationId === convId) ||
      (typeof payload.lastUserInput === 'string' && payload.lastUserInput.includes(ASSISTANT_CONV_MARKER));
    const isWordTool =
      String(toolName).toLowerCase().includes('word_') ||
      String(toolArgs.ServerName || '').toLowerCase().includes('word') ||
      String(toolArgs.ToolName || '').toLowerCase().includes('word_');

    // Only report events relevant to the Word Assistant conversation OR any direct Word MCP tool call!
    if (isWordAssistantConv || isWordTool) {
      let label = '';
      let phase = 'working';
      if (hookEventName === 'PreInvocation') {
        label = '🧠 极其猫正在构思修改方案...';
        phase = 'thinking';
      } else if (hookEventName === 'PreToolUse') {
        label = friendlyToolLabel(toolName, toolArgs);
        phase = isWordTool ? 'editing' : 'working';
      } else if (hookEventName === 'PostToolUse') {
        label = payload.error ? `⚠️ 工具执行异常: ${String(payload.error).slice(0, 48)}` : `✓ 完成 ${toolArgs.ToolName || toolName || '步骤'}`;
        phase = payload.error ? 'error' : 'step_done';
      } else if (hookEventName === 'Stop') {
        label = '✅ 本轮 Word 协同任务已完成！';
        phase = 'done';
      }

      const headers = {};
      if (info.token) headers['x-sidecar-token'] = info.token;
      await httpPostJson(
        `http://${info.host}:${info.port}/api/hook-event`,
        headers,
        {
          conversationId: convId,
          hookEventName,
          toolName: toolArgs.ToolName || toolName,
          label,
          phase,
          error: payload.error || '',
          ts: Date.now(),
        },
        260,
      );
    }
  } catch {}
  process.stdout.write('{}\n');
}

main();
