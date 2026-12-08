# 用户原始输入

日期：2026-12-08

以下按时间顺序保留用户文本。图片消息仅记录其文字与“附图”说明，不嵌入图片内容。

1. 在bot工作区，无头模式下，连续发送2条输入，第一条将被丢弃。为何在终端模式下，claudecode，OMP可以连续输入请求，而不发生这种问题？
2. AIO.worktrees/claude-2109bfbd，这个实现方案，与CLI终端中的行为，有哪些区别？
3. 与D:\Github\Github\HarnessEngineering\oh-my-pi处理这个问题的方案，也进行对比
4. 在Commit: 284ce6b77a1de57f577fcaf0b86b726446a492b8基础上，按照这个方案修改：AIO 保留持久队列作为 source of truth，同时对支持 steer 的 provider（OMP RPC、Claude stream-json、Codex turn/steer）先做 best-effort 原生投递，失败或不可用时再回落到 inbox/next-turn。这样既保留 d86e6137 的恢复能力，又接近 oh-my-pi 的即时语义。
5. 构建几个测试用例，与OMP，claudecode的终端的行为，进行对比，确认是否有差异
6. 详细存入md
7. 推送到git
8. 需要构建几个更复杂和全面的测试用例，与OMP，claudecode的终端的行为，进行对比，分析执行过程的数据，确认是否有差异。