<p align="center">
  <img src="./assets/logo.png" width="110" alt="极其猫 Word 写作助手" />
</p>

<h1 align="center">极其猫 Word 写作助手 (<code>jiqicat-word-assistant</code>)</h1>

<p align="center">
  专为 <b>Windows + Microsoft Word</b> 打造的 Antigravity 实时协同写作插件<br/>
  免保存 · 免关闭文档 · 修订模式 · 批注审阅 · 桌面悬浮语音输入框 · AI 实时动态播报
</p>

---

## 核心特性

### 1. 免保存、免关闭，实时读写本地 Word
- 通过持久化 **Windows STA Word COM 引擎** 直接连接你当前正在打开的 Microsoft Word 窗口（含 OneDrive 云端同步文档）；
- 无需先保存、无需关闭文件，AI 直接读取你刚刚敲进去的文字、光标位置和当前鼠标选区；
- 默认开启 **修订模式（Track Changes）** 写入修改并在结束后自动恢复你原本的修订开关状态，且整次修改包裹在单个 `UndoRecord` 中，随时一键 **`Ctrl + Z`** 撤回。

### 2. 桌面高颜值「极其猫」悬浮输入框（支持语音输入）
- 始终置顶的深空霓虹毛玻璃悬浮条，支持自由拖动，点猫头或 `−` 可折叠成迷你悬浮猫头球；
- **语音输入**：点击输入框右侧 `🎙️` 按钮一键唤醒 Windows 原生高精度语音听写（`Win + H`），说完按 `Enter` 立即发送；
- **AI 实时动作播报**：顶部状态条实时展示当前连接的 Word 文档、选中字数，以及 AI 正在执行的每一步动作（`📖 读取选区` → `🧠 构思方案` → `✍️ 修订改写` → `💬 添加批注` → `✅ 完成`），点 `▾` 可展开完整执行轨迹与回复摘要；
- **四只极其猫切换**：支持切换 **氖氖猫 / 氢氢猫 / 碳碳猫 / 氩氩猫**，自带一键快捷芯片（`✨ 润色`、`📝 续写`、`💬 批注审阅`、`✂️ 精简`）与修订模式开关。

### 3. 内置 11 个 Word COM MCP 工具
启用插件后，Antigravity 中所有对话均直接获得 `jiqicat_word_com` MCP 工具集：

| 工具名 | 功能说明 |
| :--- | :--- |
| `word_status` | 查看已打开文档、字数/段数、修订模式状态与当前选区摘要 |
| `word_read_selection` | 读取当前选中完整文本及前后各 2 段上下文（免保存） |
| `word_read_document` | 按段落序号分页读取全文，或仅读取标题大纲 |
| `word_replace_selection` | 替换当前选中文字（默认修订模式 + 单次 `Ctrl+Z` 撤销） |
| `word_insert_at_cursor` | 在当前光标/选区前后实时插入文本 |
| `word_edit_paragraph` | 按段落号替换/前插/后插/删除（保留原段落样式） |
| `word_find_replace` | 精准查找替换（突破 Word 255 字符限制，支持长段中文与修订） |
| `word_add_comment` | 在选区、指定段落或匹配文本上插入 Word 批注 |
| `word_list_comments` | 读取文档内全部现有批注 |
| `word_toggle_track_changes` | 切换修订模式（或按用户要求接受/拒绝修订） |
| `word_save` | 保存当前文档（仅在明确要求时调用） |

---

## 快速安装（Windows）

将本仓库克隆到 Antigravity 全局插件目录即可：

```powershell
git clone https://github.com/iris0heartmade/jiqicat-word-assistant.git "$env:USERPROFILE\.gemini\config\plugins\jiqicat-word-assistant"
```

安装完成后，在 Antigravity 客户端中刷新或重启，确认插件已启用，桌面即会自动弹出 **极其猫 Word 悬浮写作条**。

### 运行环境要求
- Windows 10 / 11（语音听写推荐使用 Windows 11 原生 `Win + H`）
- 桌面版 Microsoft Word（支持 COM 自动化接口）
- Node.js 18+（Antigravity Sidecar 内置环境即可）

---

## 目录结构

```text
jiqicat-word-assistant/
├── plugin.json                              # Antigravity 插件清单
├── mcp_config.json                          # Stdio MCP 服务器配置
├── hooks.json                               # 实时工具动作追踪 Hooks
├── assets/logo.png                          # 插件图标
├── hooks/report-activity.js                 # Hook 事件上报脚本
├── mcp/word-mcp-server.js                   # 零依赖 Node.js Word COM MCP 服务器
├── skills/jiqicat-word-assistant/SKILL.md   # Antigravity 技能说明
└── sidecars/word-daemon/
    ├── sidecar.json                         # Sidecar 守护进程与侧边栏面板清单
    ├── server.js                            # 本地 HTTP + SSE 守护进程
    ├── lib/                                 # WordBridge / AssistantEngine / ConfigStore / WidgetManager
    ├── scripts/
    │   ├── word-com-worker.ps1              # 持久化 STA Word COM 工作进程
    │   └── floating-widget.ps1              # Windows WPF 桌面悬浮语音输入框
    └── web/
        ├── control.html                     # Antigravity 侧边栏控制面板
        └── assets/*.png                     # 四只极其猫立绘与头像素材
```
