# JanAbliterated

基于 Menlo Research 的 [Jan](https://github.com/janhq/jan) v0.8.8（`a7752d5`）改成的完全离线版，只支持 Windows。Apache-2.0 许可（见 `LICENSE`）。改动由本仓库的作者设计，代码由 Claude 编写。
可以和官方的 Jan 装在同一台电脑上：安装目录、数据（`%APPDATA%\JanAbliterated`）和保存的 API key 都是分开的。
安装包里除了模型权重什么都有；应用本身不下载任何东西，也不上传任何东西。

目标系统：64 位 Windows 10 1809 及以上。

## 安装包

推送到 `main` 后，GitHub Actions（`windows-2022`）会自动编译、安装并试用一遍，然后把安装包放进本仓库的
**草稿 Release**（`JanAbliterated-<版本>-x64-setup`，只有能写这个仓库的人看得见）。

| 内容 | 版本 | 说明 |
| --- | --- | --- |
| JanAbliterated | 0.8.8 | v142（Visual Studio 2019）工具集编译 |
| llama.cpp | b11669 | CPU 全部指令集变体、Vulkan、CUDA 12；上游没有 OpenGL 后端 |
| CUDA 运行库 | 12.9 | Maxwell（GTX 750/9xx）到 Blackwell（RTX 50xx）都是原生代码，驱动 528.33 起可用 |
| VC++ 运行库 | v142 | 放在程序目录里，不改系统 |
| WebView2 运行时 | 96 | 电脑上没有，或比 96 还旧时才安装 |
| Node.js | 12.20.1 | 有 Visual Studio 2019 自带的 Node.js（≥ 12.20.1）时直接用它，否则释放到安装目录 |
| MCP 服务器 | – | filesystem、sequential-thinking、fetch、serper、ssh（[ssh-remote-mcp](https://github.com/wcbup/ssh-remote-mcp)，对方是什么系统都可以；默认只能连用户填好的那一台，模型看不到地址、用户名和密码），已移植到 Node.js 12.20.1 |
| NSudo | 9.0 Preview 1 | Shell 的 TrustedInstaller 模式用它取得权限；个别杀毒软件可能会误报 |
| 测试模型 | all-MiniLM-L6-v2 | 初次启动检测引擎时用，也负责文档检索的嵌入 |
| 帮助 | CHM | 上游全部桌面版文档 |
| bun、uv | 1.5.0、0.14.0 | 供用户自己添加的 `npx`/`uvx` MCP 服务器使用 |

默认为所有用户安装，也可以选“只为我自己安装”。命令行：`/S` 静默，`/CurrentUser` 只装给当前用户，`/D=目录` 指定位置。

## 和上游的区别

- **模型**：没有 Hub，没有下载功能。只能在 设置 → llama.cpp → Models 点 Import 导入。初次启动向导的最后一步会跳到这里并让 Import 按钮闪烁。
- **联网功能**：统计上传、自动更新、Jan Browser 全部删除。只有用户自己配置的远程服务会产生网络请求。
- **Provider**：内置的只有 llama.cpp。点加号新增时可以用预设填表：OpenAI、Azure、Anthropic、OpenRouter、Mistral、Groq、xAI、Gemini、MiniMax、Hugging Face、NVIDIA。图标也是表单里的一栏，自己加的服务器同样可以有。
- **网页搜索**：手动填写网址、请求和结果格式。预设：YaCy、SearXNG、DuckDuckGo、Bing、Yandex、Exa、Tavily、You.com。
- **预设只是填表**：填完照样可以改，后端只有一条自定义代码路径，不知道用的是哪个预设。
- **Shell**：设置 → Shell 里选全局的运行模式：Disabled、AppContainer（默认）、Unrestricted、Administrator、TrustedInstaller。用哪个 shell、怎么启动、每条命令前后加什么、怎么判断命令结束，要不要先把命令写进文件、用什么换行、怎么向模型介绍这个 shell，都在一张表单里填，可以用 `$(RNG)`、`$(CHATDIR)` 等宏，也可以从预设填入。每个 shell 有两个预设：一个把命令逐行送进去，一个先写进文件（with command file），默认是 Windows PowerShell 5.1 with command file。程序本身不认识任何 shell，对所有 shell 一视同仁。shell 由模型自己开：`NewShell` 开一个并返回句柄，`RunCommand` 在指定的 shell 里运行命令，`QueryShells`、`QueryShellStatus` 查看，`InterruptShell` 按 Ctrl+C，`KillShell` 强行终止。命令从标准输入传给它，变量和当前目录会保留，直到它自己退出；还在忙时，后来的命令排队。一个对话最多同时开几个，由“每个对话的 Shell 数量上限”决定（默认 10，0 表示不限）。程序用回车符（CR）反复重写的进度行，默认只把终端里最后显示的样子交给模型，可以用“省略 CR 以节省 token”关掉。AppContainer 里的命令默认能上网，局域网和本机要另外打开开关。
  后三种没有隔离：切换前要确认，每条命令要批准，输入框上方有警告；最后两种在每个对话开第一个 shell 时还会弹 UAC：点“是”只对这个对话有效，关掉它的 Shell、换模式、删除对话或退出程序就收回；点“否”只影响那一个 shell。
  输入框旁的按钮只管当前对话开不开。
- **ssh-bridge**：开关 shell 的小程序，本机和 SSH 用的是同一个，协议是展平成二进制的 Windows API 调用，见帮助里的 The Protocol of ssh-bridge 一页。自带 Windows 2000 以上、Linux 2.4 以上、macOS 10.5–10.14 三个 i386 版本（macOS 的在 10.14.6 上测过，更早的只对照过内核源码），源代码装在 `resources\ssh-bridge`，别的系统自己编译。SSH 用的可以换成自己的，本机的不能换。停止命令时按什么键由 Shell 表单里的 Break event 决定。
- **SSH**：程序不认识任何操作系统，也不去猜。设置页里按地址分派：每一项填适用的地址（可以用 `*` 和 `?`）和一整套参数，包括和本机一样的 Shell 表单、路径怎么写、SFTP 怎么启动、用哪个 ssh-bridge、怎么启动它。预设有 Windows 的各种 shell、Linux 和 macOS。没有匹配的地址时，可以拒绝连接、按顺序依次尝试，或者让模型自己判断。对方电脑上的 shell 也由模型自己开，工具和本机的一样，名字前面加 `ssh_`；每个 shell 单独用一条 SSH 连接，由 ssh-bridge 把连接直接交给它，中间没有别人；另有一个常驻的 ssh-bridge 负责按 Ctrl+C、强制结束和收尾，文件再另走一条。每个对话在那里有自己的文件夹，对话删除时和 shell 一起删掉。文件一律走 SFTP。
- **提示词**：程序自己发给模型的话全部能改，在 设置 → Prompts；MCP 工具的说明在各服务器的设置（齿轮）里改。只保存改过的，其余跟随默认值，旁边有还原按钮。
- **宏**：凡是要由程序填入内容的地方都写 `$(NAME)`，规则同 Visual Studio 2019：提示词、助手指令、工具结果里的附注、网页搜索和 Shell 表单都一样。
- **附件**：任何文件都能选。是不是文本看内容（UTF-8、UTF-16LE），不看后缀名。除了放进对话和建索引，还能复制到对话的工作目录，或者交给 MCP 服务器处理（内置的 ssh 会把它发到对方电脑上，成功后立刻删掉临时副本）。
- **MCP 扩展**：任何 MCP 服务器都能自带设置网页（在能力声明里给出链接，点齿轮直接打开）、声明自己能接收附件、随时报告进度、按对话分别保存状态，写法见帮助里的 Extensions for MCP Servers 一页。自带的服务器用的也是同一套，没有特权。
- **保留**：本地 API 服务器、本地 MCP 服务器。

## 目录

| 路径 | 内容 |
| --- | --- |
| `.github/workflows/build.yml` | 整个编译流程；没有变化的部分从缓存取 |
| `.github/workflows/shell.yml` | 在 Windows 上把 Shell 的每种模式真实运行一遍 |
| `.github/workflows/ssh.yml` | 用 Windows 自带的 OpenSSH（1809 的 7.7 版和 9.8 版）测试 ssh 服务器 |
| `offline/engine` | 用 VS2019 工具集编译 llama.cpp 和 CUDA 后端 |
| `offline/installer` | 安装脚本 `jan.nsi`、内容清单 `stage.ps1`、带校验和的下载清单 `downloads.psd1`、冒烟测试 `smoke/` |
| `offline/icon` | 图标的原图和合成脚本 `make.py`：原版 Jan 的手，左下角加 Windows 7 的网络错误图标 |
| `offline/help` | 从 `docs/` 生成 CHM |
| `offline/mcp` | Node.js 12.20.1 版 MCP 服务器 |
| `web-app/backport` | 把界面的 CSS 和 JS 转换到 Chromium 96 |
| `web-app/src/constants` | Provider 预设 `providers.ts`、搜索预设 `webSearchPresets.json` |
| `src-tauri/vendor/wry` | 声明兼容 WebView2 96 的 wry；改动处标有 “Offline Jan” |

## 本地开发

需要 Rust（版本见 `rust-toolchain.toml`）、Node.js 22 和 corepack：

```bash
yarn install && yarn build:tauri:plugin:api && yarn build:core && yarn build:extensions
yarn test
yarn dev
```
