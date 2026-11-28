# AIO 只读代码查看器原型

在 Windows Tauri 工作台打开项目，通过左侧竖栏的 Explorer 按钮展开文件区。文件树靠近项目侧栏，源码预览位于文件树右侧。每个打开的文件有独立标签。文件树和预览之间、文件区和对话区之间都能拖动调宽。

文件名可以没有扩展名，也可以是点文件或带有陌生扩展名的文件。查看器支持源代码、构建脚本、配置、锁文件、许可证、补丁、Markdown 和文本数据。例如 `.gitignore`、`Dockerfile`、`Cargo.lock`、`go.mod`、`pom.xml`、`pnpm-lock.yaml`、JSONC 和 JSONL 都可打开。图片、归档、数据库和可执行文件保留系统打开入口。后端会检查其他文件的内容是否为文本。

文本支持 UTF-8（可带 BOM），以及带 BOM 的 UTF-16 LE 和 BE。其他编码可先转为 UTF-8。查看器对大文件使用有界读取缓冲区和稀疏行索引。

早期对照实验使用同一套项目授权和读取接口比较以下方案。日常查看使用分块文本方案。

| 方案 | 操作 | 验证重点 |
| --- | --- | --- |
| 分块文本 | 按行读取磁盘片段，界面只挂载视口附近的行 | 大文件滚动时的增量内存与跳转正确性 |
| 整文件文本 | 将有大小上限的小文件一次性读入，界面仍按可见行渲染 | 对比小文件一次读取和分块读取的开销 |
| 文档预览 | 对有大小上限的 Markdown 或 JSON 按需渲染或格式化 | 对比结构化预览的开销以及源文本回退 |

文件访问由 Tauri 后端按当前项目授权校验，查看器沿用主 WebView。在文件树中右键可复制文件或目录的完整路径。

## 内存验收

一个关键词同时查询文件名、相对路径和内容。结果列表出现在文件树上方，点击内容命中会打开文件并定位到行列。可在搜索框输入文件路径和行号定位。语法高亮使用 VS Code 的 Dark+ 和 Light+ 配色，随 AIO 主题切换。词法识别针对显示窗口，超出预算的内容继续显示为文本。[Dark+](https://github.com/microsoft/vscode/blob/main/extensions/theme-defaults/themes/dark_plus.json) · [Light+](https://github.com/microsoft/vscode/blob/main/extensions/theme-defaults/themes/light_plus.json)

50 MB 指打开查看器前后整个 AIO 进程树的私有内存增量上限，按 50,000,000 字节计算。实验用隔离配置和 UTF-8 文件，覆盖 64 MiB 源代码、256 KiB 小源文件、Markdown 和 JSON。同时记录工作集增量用于诊断。工作集含共享页，应按测量口径解读。

先按 [Tauri 构建说明](README.md) 准备调试版，再从仓库根目录运行。

```powershell
node research/tauri-spike/verify-code-viewer-memory.mjs <AIO 调试程序绝对路径>
```

## 早期 Windows WebView2 对照结果

使用隔离项目和新的应用进程。文件列表加载完成后采集基线，打开查看器并滚动到文件尾后复核标记。四个场景各运行两轮，八次均通过。下表取最终一轮矩阵中的最大私有内存增量。

| 场景 | 样本 | 最高增量 |
| --- | --- | --- |
| 分块文本 | 64 MiB UTF-8 源码 | 6.01 MB |
| 整文件虚拟文本 | 256 KiB 源码 | 10.27 MB |
| Markdown 渲染 | 16 KiB | 20.93 MB |
| JSON 格式化 | 约 32 KiB | 9.02 MB |

整读上限为 512 KiB。Markdown 渲染上限为 16 KiB，另限制解析工作量。JSON 格式化上限为 32 KiB。超过预览上限可以回到分块文本。超长行最多显示 4096 列，并提示省略部分。实测为 Windows 隔离配置和合成文件的观测值，实际项目仍会受系统、文档结构和 WebView 状态影响。

仓库格式扩展另在真实 Windows WebView2 中验证了 64 MiB UTF-8 源码（5.21 MB）、无扩展名的 `.gitignore`（5.52 MB）和带 BOM 的 UTF-16 解决方案文件（8.53 MB）。三个用例都打开并滚动到文件尾，数字为 AIO 进程树私有内存增量。

搜索与高亮实测使用 `navigation.ts` 用例。两轮均通过文件树并排显示、文件路径与行号跳转、仓库全文搜索、含 emoji 的行列定位，以及 Dark+ 和 Light+ 的关键字与字符串着色检查。私有内存增量分别为 18.49 MB 和 29.53 MB。
