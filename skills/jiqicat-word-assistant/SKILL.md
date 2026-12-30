---
name: jiqicat-word-assistant
description: 控制「极其猫 Word 写作助手」Antigravity 插件并与用户本地正在打开的 Microsoft Word 文档实时协同编辑（免保存、免关闭，支持修订模式、批注、桌面悬浮语音输入框与 AI 实时进度显示）。
---

# 极其猫 Word 写作助手使用指南

当用户希望实时读取或修改当前正在打开的本地 Microsoft Word 文档，或控制桌面上的「极其猫 Word 写作助手」悬浮输入框时，使用本技能。

## 1. 实时编辑本地 Word 文档（MCP 服务器：`jiqicat-word-assistant_jiqicat_word_com`）

本插件内置 `jiqicat-word-assistant_jiqicat_word_com` MCP 服务器，直接通过 Windows COM 接口与用户桌面正打开的 Microsoft Word 实时联动——**用户无需保存或关闭文档**，修改会实时出现在 Word 窗口中，且默认记录为修订（Track Changes）并支持一次 `Ctrl+Z` 撤销。

常用工具：
- `word_status`：查看已打开的 Word 文档、当前选区摘要、光标段落号和修订模式状态。
- `word_read_selection`：读取当前选中的完整文本及前后各 2 段上下文。
- `word_read_document`：按段落范围分页读取文档，或设置 `outlineOnly: true` 读取标题大纲。
- `word_replace_selection`：替换当前选中的文字（默认 `trackChanges: true`）。
- `word_insert_at_cursor`：在当前光标处（`after` / `before` / `replace`）插入新文本。
- `word_edit_paragraph`：按段落号 `replace` / `insert_before` / `insert_after` / `delete`（保留段落原有样式）。
- `word_find_replace`：在文档中精准查找替换（支持长段中文，无 255 字符限制）。
- `word_add_comment`：在当前选区、指定段落或匹配文本上插入 Word 批注。
- `word_list_comments`：列出当前文档中的全部批注。
- `word_toggle_track_changes`：切换修订模式（仅在用户明确要求时才可接受/拒绝修订）。
- `word_save`：仅在用户明确要求保存时调用。

### 协同写作规范
- 修改原文前，优先保留 `trackChanges: true`（除非用户明确要求直接修改不留修订痕迹）。
- 审稿、挑错、给建议时，优先使用 `word_add_comment` 插入批注，不直接覆盖用户原文。
- 完成后用简短清晰的中文告诉用户改了哪里，方便在悬浮条里一眼看懂。

## 2. 侧边栏控制面板快捷入口

若插件 Sidecar 正在运行，可向用户提供侧边栏一键入口：

`[极其猫 Word 写作助手](sidecar://jiqicat-word-assistant/word-daemon/control.html)`

## 3. Sidecar HTTP API（控制桌面悬浮条与配置）

运行信息位于：
`%USERPROFILE%\.gemini\antigravity\sidecar_data\jiqicat-word-assistant\word-daemon\data\server_info.json`（含 `host`、`port`、`token`）。

常用端点（若 `token` 非空，请带请求头 `x-sidecar-token: <token>`）：
- `GET /api/state`：查询当前 Word 状态、AI 实时动作与时间线、悬浮条状态及配置。
- `POST /api/widget/open` / `POST /api/widget/close`：打开或关闭桌面悬浮输入框。
- `POST /api/config`：更新配置（`widgetEnabled`、`activeCat`、`aiModel`、`trackChangesDefault`、`autoAttachWordContext`、`writingStylePrompt`）。
- `POST /api/chat`：提交写作指令（`{"prompt": "...", "trackChanges": true}`）。
- `POST /api/chat/reset`：开启全新 Word 写作对话。
