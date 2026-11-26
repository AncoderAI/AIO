# AIO Codex 终端提交故障复盘

两种故障都表现为文字已经进入 Codex 编辑区，按回车后仍停留在草稿。第一种发生在 Claude Code Bot 向 Codex 工作终端发送任务时，第二种发生在用户直接在 AIO 的 Codex 终端打字并按 Enter 时。

## 1. Claude Code Bot 发给 Codex 的长任务停留在草稿

**原因**

- 旧版把任务正文和回车一起写入 PTY。Codex 会根据输入时序识别快速粘贴，回车可能被解释为粘贴中的换行。把正文和 Enter 拆开并等待 100 ms，可以通过短指令实验，但长中文、多段落任务仍能复现。
- 冷启动时，Codex 启用 bracketed paste 早于编辑器真正就绪。在真实 Codex 上只等待模式启用再写入，模拟接口收到的正文比原文少 13 个字符。
- 实际日志还显示，Claude Code 的 Bash 工具使用了 PowerShell 的多行字符串语法，首尾定界符里的 `@` 被传进正文。这解释了截图中的额外字符。它和提交失败是两个独立问题。

**解决方案**

- 新建 Codex 工作终端时，Bot 优先用 `create codex --stdin`。控制脚本从标准输入读取 UTF-8，AIO 将完整文本作为 Codex 原生的首条提示参数。这样首任务无需等待终端输入焦点。超出 Windows 命令行长度上限时，在启动前明确报错。
- 后续任务用 `send <terminal-id> --stdin`。AIO 等到 CLI 编辑区就绪且启用 bracketed paste，再写入正文、右方向键和 Enter。右方向键结束粘贴识别状态，随后只写一次 Enter。同一终端的提交按顺序处理，未就绪时在写入前超时报错。
- Bot 技能提供分别适用于 Bash 和 PowerShell 的用法，确保 shell 定界符留在任务正文之外。

**验证**

在真实 Codex 0.172.0 上用本地模拟模型接口检查请求正文和请求次数。原生首任务的 581 个字符逐字一致，保留中文、空行、列表、独立的 `@` 和尾随换行，只提交了一次。向已就绪的编辑器发送同一文本也只提交一次，Codex 编辑器裁掉了最后一个换行。

## 2. 用户在 AIO 的 Codex 终端手工打字，按 Enter 未发送

**原因**

键盘事件经 WebView2、xterm 和桌面 IPC 进入 PTY。Codex 的快速粘贴识别依赖字符抵达间隔，快速打字或中文输入法一次提交的字符可能被视为一批粘贴，紧接着的 Enter 可能被解释为换行。AIO 终端原来也在 xterm 处理 Enter 前调用了 `preventDefault()`。两处行为分别修正，未逐项隔离它们在历史版本中的影响。

**解决方案**

- 仅在 AIO 启动交互式 Codex 时传入 `-c disable_paste_burst=true`，让 Codex 直接处理这条键盘路径中的 Enter。
- 由 xterm 处理终端按键，移除 AIO 对 Enter 的提前取消。中文输入法的组字及确认继续走 xterm 自身的输入处理。

**验证**

在隔离的真实 WebView2 工作台中聚焦 Codex 终端，用键盘事件逐键输入英文，提交中文组字，再按一次 Enter。本地模拟接口收到恰好一条请求，正文与输入完全一致。测试使用 WebView2 自动化键盘事件和组字模拟。复验入口见 [verify-codex-terminal-enter.mjs](verify-codex-terminal-enter.mjs)。
