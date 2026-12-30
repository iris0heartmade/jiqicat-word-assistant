'use strict';

const http = require('node:http');
const path = require('node:path');
const { getDataFiles, readJsonSafe, resolveSharedDataDir } = require('../sidecars/word-daemon/lib/paths');
const { WordBridge } = require('../sidecars/word-daemon/lib/word-bridge');

const SERVER_INFO = {
  name: 'jiqicat-word-com',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'word_status',
    description:
      '查看当前桌面版 Microsoft Word 的实时状态：已打开的文档列表、当前活动文档名称/段落数/字数/修订模式状态，以及当前鼠标选区摘要与所在段落号（无需保存文档）。',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'word_read_selection',
    description:
      '读取用户在 Microsoft Word 中当前选中的完整文本，以及选区前后各 2 段上下文（无需保存文档）。',
    inputSchema: {
      type: 'object',
      properties: {
        docName: { type: 'string', description: '可选：指定文档名，留空默认使用当前活动文档。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'word_read_document',
    description:
      '实时读取当前打开的 Microsoft Word 文档内容（包括尚未保存的修改）。支持按段落序号分页读取，或仅读取标题大纲。',
    inputSchema: {
      type: 'object',
      properties: {
        docName: { type: 'string', description: '可选：指定文档名，留空默认当前活动文档。' },
        startPara: { type: 'integer', description: '起始段落号（从 1 开始），默认 1。' },
        endPara: { type: 'integer', description: '结束段落号（单次最多读取 120 段）。' },
        outlineOnly: { type: 'boolean', description: '为 true 时只返回文档标题大纲及对应段落序号。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'word_replace_selection',
    description:
      '直接替换 Microsoft Word 中当前选中的文本，改动实时呈现在用户眼前的 Word 窗口中，且支持一次 Ctrl+Z 撤销。默认开启修订模式（Track Changes）便于用户审阅。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '替换后的新文本。' },
        trackChanges: {
          type: 'boolean',
          description: '是否使用修订模式记录本次修改（默认 true，推荐开启以便用户接受或拒绝）。',
        },
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'word_insert_at_cursor',
    description:
      '在 Microsoft Word 当前光标处（或选区前/后）实时插入文本，默认支持修订模式与一键 Ctrl+Z 撤销。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要插入的文本内容。' },
        position: {
          type: 'string',
          enum: ['after', 'before', 'replace'],
          description: '插入位置：after（选区末尾/光标后，默认）、before（选区前）、replace（覆盖当前选区）。',
        },
        trackChanges: { type: 'boolean', description: '是否以修订模式插入（默认 true）。' },
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'word_edit_paragraph',
    description:
      '按段落序号（从 1 开始）实时修改、前插、后插或删除指定段落。替换模式会自动保留原有段落样式与标题级别，并支持修订模式与一键撤销。',
    inputSchema: {
      type: 'object',
      properties: {
        index: { type: 'integer', description: '目标段落序号（从 1 开始，可通过 word_read_document 获取）。' },
        mode: {
          type: 'string',
          enum: ['replace', 'insert_before', 'insert_after', 'delete'],
          description: '操作类型：replace（替换段内文字）、insert_before（在前面插入新段）、insert_after（在后面插入新段）、delete（删除该段）。',
        },
        text: { type: 'string', description: '写入的新文本（delete 模式可省略）。' },
        trackChanges: { type: 'boolean', description: '是否以修订模式记录本次修改（默认 true）。' },
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      required: ['index', 'mode'],
      additionalProperties: false,
    },
  },
  {
    name: 'word_find_replace',
    description:
      '在当前打开的 Microsoft Word 文档中查找指定文本并实时替换（突破 Word 255 字符限制，支持长段落中文替换与修订模式）。',
    inputSchema: {
      type: 'object',
      properties: {
        findText: { type: 'string', description: '要查找的原文片段。' },
        replaceText: { type: 'string', description: '替换后的文本。' },
        matchAll: { type: 'boolean', description: '是否替换全部匹配项（默认 false，仅替换第一处）。' },
        matchCase: { type: 'boolean', description: '是否区分大小写（默认 false）。' },
        trackChanges: { type: 'boolean', description: '是否以修订模式记录替换（默认 true）。' },
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      required: ['findText', 'replaceText'],
      additionalProperties: false,
    },
  },
  {
    name: 'word_add_comment',
    description:
      '在 Microsoft Word 文档中添加批注（Comment），可锚定在当前选区、指定段落号或查找到的文本片段上，非常适合审稿、纠错与修改建议。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '批注正文内容。' },
        target: {
          type: 'string',
          enum: ['selection', 'paragraph', 'find'],
          description: '批注锚定方式：selection（当前选区/光标段，默认）、paragraph（指定段落号）、find（查找文本片段）。',
        },
        paragraphIndex: { type: 'integer', description: '当 target="paragraph" 时填写段落序号（从 1 开始）。' },
        findText: { type: 'string', description: '当 target="find" 时填写要定位的文本片段。' },
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'word_list_comments',
    description: '读取当前 Microsoft Word 文档中的全部批注，方便了解用户留下的审阅要求并逐条处理。',
    inputSchema: {
      type: 'object',
      properties: {
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'word_toggle_track_changes',
    description: '开启或关闭当前 Word 文档的修订模式（Track Changes）；仅在用户明确要求时才可接受或拒绝全部修订。',
    inputSchema: {
      type: 'object',
      properties: {
        enabled: { type: 'boolean', description: 'true 开启修订模式，false 关闭修订模式。' },
        acceptAll: { type: 'boolean', description: '仅在用户明确要求时设为 true 以接受所有修订。' },
        rejectAll: { type: 'boolean', description: '仅在用户明确要求时设为 true 以拒绝所有修订。' },
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'word_save',
    description: '保存当前打开的 Microsoft Word 文档（仅在用户明确要求保存时调用）。',
    inputSchema: {
      type: 'object',
      properties: {
        docName: { type: 'string', description: '可选：指定文档名。' },
      },
      additionalProperties: false,
    },
  },
];

const TOOL_TO_ACTION = {
  word_status: 'status',
  word_read_selection: 'read_selection',
  word_read_document: 'read_document',
  word_replace_selection: 'replace_selection',
  word_insert_at_cursor: 'insert_at_cursor',
  word_edit_paragraph: 'edit_paragraph',
  word_find_replace: 'find_replace',
  word_add_comment: 'add_comment',
  word_list_comments: 'list_comments',
  word_toggle_track_changes: 'toggle_track_changes',
  word_save: 'save_document',
};

const TOOL_LABELS = {
  word_status: '🔍 正在检测 Word 文档与选区状态...',
  word_read_selection: '📖 正在读取 Word 当前选中内容...',
  word_read_document: '📄 正在阅读 Word 文档段落...',
  word_replace_selection: '✍️ 正在实时改写 Word 选中文字...',
  word_insert_at_cursor: '✍️ 正在 Word 光标处写入新内容...',
  word_edit_paragraph: '✏️ 正在实时修改指定段落...',
  word_find_replace: '🔁 正在文档中执行精准替换...',
  word_add_comment: '💬 正在向 Word 插入批注...',
  word_list_comments: '🗒️ 正在查看 Word 现有批注...',
  word_toggle_track_changes: '🛡️ 正在调整 Word 修订模式...',
  word_save: '💾 正在保存 Word 文档...',
};

let fallbackBridge = null;

function getFallbackBridge() {
  if (!fallbackBridge) {
    fallbackBridge = new WordBridge({
      workerScript: path.join(__dirname, '..', 'sidecars', 'word-daemon', 'scripts', 'word-com-worker.ps1'),
    });
  }
  return fallbackBridge;
}

function httpPostJson(urlString, headers, bodyObj, timeoutMs = 18000) {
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
              resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, data: JSON.parse(text) });
            } catch {
              resolve({ ok: false, status: res.statusCode, data: null });
            }
          });
        },
      );
      req.on('error', () => resolve({ ok: false, status: 0, data: null }));
      req.on('timeout', () => {
        req.destroy();
        resolve({ ok: false, status: 0, data: null });
      });
      req.write(payload);
      req.end();
    } catch {
      resolve({ ok: false, status: 0, data: null });
    }
  });
}

async function execWordTool(toolName, args) {
  const action = TOOL_TO_ACTION[toolName];
  if (!action) {
    return { ok: false, error: `Unknown tool: ${toolName}` };
  }

  const label = TOOL_LABELS[toolName] || `🐾 正在执行 ${toolName}...`;

  // Prefer routing through running word-daemon sidecar so COM stays serialized
  // and the desktop floating widget shows live progress immediately.
  const files = getDataFiles(resolveSharedDataDir());
  const info = readJsonSafe(files.serverInfoPath, null);
  if (info && info.host && info.port) {
    const headers = {};
    if (info.token) headers['x-sidecar-token'] = info.token;
    const res = await httpPostJson(
      `http://${info.host}:${info.port}/api/word/exec`,
      headers,
      {
        action,
        params: args || {},
        toolName,
        activityLabel: label,
      },
      20000,
    );
    if (res.ok && res.data) {
      return res.data;
    }
  }

  // Fallback: direct local Word COM bridge if sidecar is not running
  try {
    const bridge = getFallbackBridge();
    return await bridge.request(action, args || {}, 18000);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function sendJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

async function handleRequest(req) {
  if (!req || typeof req !== 'object') return;
  const { id, method, params } = req;

  // Notifications have no id
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: (params && params.protocolVersion) || '2024-11-05',
          capabilities: {
            tools: {},
          },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }

    if (method === 'ping') {
      sendJsonRpc({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: { tools: TOOLS },
      });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params && params.name;
      const toolArgs = (params && params.arguments) || {};
      const result = await execWordTool(toolName, toolArgs);
      sendJsonRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [
            {
              type: 'text',
              text: JSON.stringify(result, null, 2),
            },
          ],
          isError: !result || result.ok === false,
        },
      });
      return;
    }

    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32601,
        message: `Method not found: ${method}`,
      },
    });
  } catch (err) {
    sendJsonRpc({
      jsonrpc: '2.0',
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    });
  }
}

let inputBuf = '';
process.stdin.setEncoding('utf-8');
process.stdin.on('data', (chunk) => {
  inputBuf += chunk;
  let nlIdx;
  while ((nlIdx = inputBuf.indexOf('\n')) >= 0) {
    const line = inputBuf.slice(0, nlIdx).trim();
    inputBuf = inputBuf.slice(nlIdx + 1);
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      handleRequest(msg);
    } catch {}
  }
});

process.stdin.on('end', () => {
  if (fallbackBridge) {
    fallbackBridge.close().finally(() => process.exit(0));
  } else {
    process.exit(0);
  }
});
