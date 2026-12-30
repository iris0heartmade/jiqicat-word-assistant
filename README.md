<p align="center">
  <img src="./assets/logo.png" width="110" alt="极其猫 Word 写作助手" />
</p>

<h1 align="center">极其猫 Word 写作助手 (<code>jiqicat-word-assistant</code>)</h1>

<p align="center">
  <b>Antigravity 桌面拓展交互窗口 × Microsoft Word 实时协同写作插件</b><br/>
  绑定项目会话共享全部设定库 · 免保存 COM 实时编辑 Word · 修订模式 · 批注审阅 · 桌面语音输入 · AI 实时动态播报
</p>

---

## 核心理念：把写作当成代码项目，把悬浮条做成 Antigravity 拓展交互窗

本插件不是一个孤立的改字小工具，而是 **Antigravity 写作项目会话的桌面悬浮拓展窗口**：

1. **直接绑定 Antigravity 项目会话（支持自动跟随 / 手动锁定 / 项目内新建）**
   - 自动识别当前打开的 Word 文档路径（含 **OneDrive 云端同步路径 → 本地路径自动映射**），优先匹配同一写作项目目录（如 `Utopia`）下的 Antigravity 对话；
   - 点击悬浮条顶部的 **`🔗 会话绑定胶囊`**，一键切换绑定你任意一个现有 Antigravity 对话，或在当前写作项目内直接新建对话；
   - 发出的每条文字或语音指令，都会直接进入该 Antigravity 项目会话——**完整继承对话记忆、项目工作区权限与模型选择**，AI 可自主决定查阅/更新项目目录里的设定集、人物表、大纲、时间线、数据库等任意文件，并同步在主聊天窗与桌面悬浮条之间实时互通！

2. **免保存、免关闭，实时协同本地 Microsoft Word**
   - 基于持久化 **Windows STA Word COM 引擎**，直接读取你刚敲进去的未保存内容、选区及前后各 3 段完整上下文；
   - 默认开启 **修订模式（Track Changes）** 写入改动并在结束后自动恢复你原本的修订开关状态，整次编辑包裹在单个 `UndoRecord` 中，随时一次 **`Ctrl + Z`** 撤回；
   - 支持直接插入 **Word 批注（Comment）**、按段落号保样式修改、突破 255 字限制的长段查找替换。

3. **桌面高颜值「极其猫」悬浮语音输入框 + AI 实时进度播报**
   - 始终置顶的深空霓虹毛玻璃悬浮条，支持自由拖动、折叠成迷你悬浮猫头球、切换四只极其猫（氖氖猫默认跟随原对话模型）；
   - **语音输入**：点右侧 `🎙️` 一键唤醒 Windows 原生高精度语音听写（`Win + H`），说完按 `Enter` 即刻发送；
   - **全局实时播报 AI 正在干什么**：无论消息是从悬浮条还是从 Antigravity 主窗口发出的，悬浮条都会实时播报 AI 当前步骤（`📂 正在查阅项目文件「人物设定.md」...` → `✍️ 正在实时改写 Word 选中文字...` → `✅ 完成`）。

---

## 内置 11 个 Word COM MCP 工具

启用插件后，Antigravity 中所有对话均自动拥有 `jiqicat_word_com` MCP 工具集：

| 工具名 | 功能说明 |
| :--- | :--- |
| `word_status` | 查看已打开文档、字数/段数、本地路径、修订模式状态与当前选区摘要 |
| `word_read_selection` | 读取当前选中完整文本及前后各 3 段上下文（免保存） |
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

```powershell
git clone https://github.com/iris0heartmade/jiqicat-word-assistant.git "$env:USERPROFILE\.gemini\config\plugins\jiqicat-word-assistant"
```

安装完成后刷新或重启 Antigravity 客户端，桌面即会自动弹出 **极其猫桌面拓展写作条**。
