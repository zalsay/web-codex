# Mac Chat

一个借鉴 ChatGPT 手机客户端交互的个人 Web 客户端。你在手机里输入自然语言，Mac 上的 Codex 阅读项目、执行工具并回复；不是把聊天内容直接交给 Shell。

```text
手机浏览器 → Mac Chat Web 服务 ┬→ SSH → Mac 上的 Codex app-server（stdio）
                              └→ 本机 Unix socket → 已运行的 Codex app-server（shared）
```

Web 服务可以运行在另一台可信机器上；也可以直接运行在目标 Mac 上，使用本地传输。模型、登录状态和项目文件都由 Mac 上的 Codex 管理。本项目不会读取或上传 SSH 私钥、复制 Codex 登录凭据，也不需要在浏览器填写 OpenAI API Key。

## 功能

- 手机优先的聊天界面、桌面侧栏、新建会话与历史会话。
- 窄屏会话列表向右滑动显示删除按钮；点击后再次确认，才会永久删除 Codex 会话及其派生子对话。键盘可用右方向键或 Delete 显示操作，Escape 收起；滑动本身不会删除。
- 可收起的右侧“侧边聊天 / 文件”面板：从主对话创建独立分支，或按当前会话工作目录展开文件树、只读预览文本；窄屏使用抽屉，不挤压主聊天。
- 浅色 / 深色主题切换，可跟随系统，并在当前浏览器记住选择。
- 自然语言多轮任务、Markdown / 代码块、实时文字与工具输出。
- 新对话的项目选择栏：搜索和选择本机项目目录，或通过 Web 表单新建项目目录。
- 回复中的图片显示缩略图，点击可在页面内放大，支持手机、键盘操作和深浅色主题。
- Composer 内可选完全授权（默认）或按需授权；按需模式下由你逐项处理 Codex 的审批请求。
- SSH 断开与浏览器网络恢复提示；历史保存在 Mac 的 Codex 中。
- SSE 只负责最新的 32 条待发实时事件；慢连接或大快照造成合并时会有界重同步，历史会话仍通过登录保护的分页列表和按需打开读取，不会删改 Codex 持久历史。
- 访问口令登录，HttpOnly 会话 Cookie；无离线缓存及浏览器端凭据存储。

当前接入 Codex，不包含 Claude Code 适配、非 Desktop 语音会话或 Desktop 全部功能；浏览器支持且处于安全上下文时，可用语音转文字输入。支持图片与普通文件附件；访问的是 Mac 上 Codex 的会话记录，不是镜像或远程操作 Desktop 窗口。local shared 模式接入同一个已运行的 Codex daemon，可以订阅其会话更新；SSH stdio 模式或连接到不同主机 / 不同 daemon 时，其他客户端正在运行的任务未必能由这个独立 app-server 接管。

## 1. 准备 Mac

需要 Node.js 24+、OpenSSH 客户端，以及支持 app-server 的 Codex CLI。开发时核对的本机版本为 `codex-cli 0.163.0`；app-server 协议仍可能变化。

在目标 Mac 的终端完成 Codex 安装，确保已登录或已配置可用的模型提供方，确认：

```sh
codex --version
codex login status
codex app-server --help
command -v codex
```

使用 SSH 时，在 Mac 的“系统设置 → 通用 → 共享 → 远程登录”中由你自行开启 SSH，并限制允许登录的用户。该程序不会修改系统设置。

在运行 Web 服务的机器上配置密钥登录，例如 `~/.ssh/config`：

```sshconfig
Host my-mac
  HostName 192.168.1.20
  User your-name
  IdentityFile ~/.ssh/id_ed25519
  IdentitiesOnly yes
```

先自行运行 `ssh my-mac`，核对 Mac 的主机密钥指纹，建立可信 `known_hosts` 记录。随后确认无需密码或交互提示即可登录：

```sh
ssh -o BatchMode=yes -o StrictHostKeyChecking=yes my-mac 'command -v codex'
```

服务始终校验主机密钥，拒绝未知或变化的密钥。不提供在网页上传私钥、输入 SSH 密码或跳过主机验证的入口。需要密码保护的密钥时，请预先配置系统 Keychain / ssh-agent。

## 2. 配置与启动

```sh
npm install
cp .env.example .env
openssl rand -hex 24
```

编辑 `.env`，将生成的随机字符串填入 `WEB_AUTH_TOKEN`，并填写真实 Mac / 项目配置：

```dotenv
TRANSPORT=ssh
SSH_HOST=my-mac
SSH_PORT=22
CODEX_BIN=/absolute/path/from/command-v-codex
CODEX_CWD=/Users/your-name/Projects/your-project
MAC_LABEL=My Mac
HOST=127.0.0.1
PORT=8787
WEB_AUTH_TOKEN=replace-with-your-random-secret-at-least-24-characters
ALLOW_SHORT_AUTH_TOKEN=0
COOKIE_SECURE=0
```

`ALLOW_SHORT_AUTH_TOKEN` 默认为 `0`，要求至少 24 个字符的长随机口令。仅在可信局域网临时使用时设为 `1`，允许至少 4 个字符的短口令；安全性会明显降低。空口令及不足 4 个字符的口令始终拒绝，短口令不适合公网或不可信网络。

`SSH_USER` 和 `SSH_IDENTITY_FILE` 可以留空，复用服务运行用户的 SSH 配置。非交互 SSH 的 PATH 可能与终端不同，因此建议把 `CODEX_BIN` 设为目标 Mac 上 `command -v codex` 返回的绝对路径。路径可以有空格，口令不得放入 URL。

SSH 模式默认使用 stdio 启动目标 Mac 上的独立 app-server，且不允许配置 `CODEX_CONNECTION=shared`。本机模式默认连接当前用户已经运行的 Codex shared daemon；不会替你启动 daemon，daemon 不可用时连接会失败，也不会自动回退为新建进程。`CODEX_APP_SERVER_URL` 默认是 `unix://`，即读取 `$CODEX_HOME/app-server-control/app-server-control.sock`（未设置 `CODEX_HOME` 时使用 `~/.codex`）。这个默认 socket 布局是当前已安装 Codex CLI 版本的实测内部控制端点，不是公共协议保证，未来版本可能变化；如版本使用不同布局，可通过 `CODEX_APP_SERVER_URL=unix:///absolute/path/to/socket` 显式指定受当前用户拥有且权限私有的 Unix socket。要共享会话，终端中的 Codex 必须实际使用同一个 daemon；`--no-daemon` 或独立的 stdio app-server 不会共享其会话。

```sh
chmod 600 .env
npm run build
npm start
```

默认打开 <http://127.0.0.1:8787>，用 `.env` 中的访问口令登录，然后在连接设置里点击连接 Mac。首次发送消息时才会创建实际会话。

### 通过反向代理子路径访问

前端构建使用相对资源路径，因此同一份 `dist` 可由本机根路径 `/` 使用，也可挂载到 HTTPS 站点的 `/codex/`。API、SSE、附件和输出图片 URL 会跟随应用所在目录。Nginx 将原始路径与 query 转交给 SSO 网关；网关剥离一次 `/codex` 后转发到 Mac 的 8787 端口。

当前入口为 <https://i.meetlife.com.cn:3000/codex/>，完整配置维护在 `/Users/sisu/.config/nginx-savings/nas-container/nginx.conf`，NAS 副本位于 `/volume1/docker/nginx-savings/nginx.conf`。保留包含公开端口的 Host，不伪造 Origin。只压缩静态页面、JS/CSS 等资源，API/SSE 关闭压缩与缓冲；HTTP 固定跳转到 HTTPS。不要用丢失端口的 `$host` 或根路径 API 别名替代该配置。

家庭门户的 `/codex/` 入口由 SSO 网关代为建立 Mac Chat 会话，不在浏览器中输入 Mac Chat 访问令牌。门户会话失效时回到 `/portal/login/`；如果暂时无法建立会话，可在页面重试连接。直连根路径仍使用访问令牌。

需要在后台运行时，先完成依赖安装、`.env` 配置和前端构建，再运行仓库根目录的 `start.sh`（也可从任意工作目录调用它的绝对路径）：

```sh
./start.sh
```

脚本通过 Node.js 24+ 的 detached 子进程和本地 `tsx` 启动 `server/index.ts`，让服务脱离启动终端；等待 `/api/session` 返回 HTTP 200 后才报告成功。PID 保存在 `.run/server.pid`，追加日志保存在 `logs/server.log`；这两个目录具有仅当前用户可访问的权限。脚本不会自动安装依赖或构建，也不会输出 `.env` 内容；它只负责启动，不负责故障重启或 macOS 登录时自动启动。查看运行日志：

```sh
tail -f logs/server.log
```

需要从后台重启时，在项目目录执行：

```sh
umask 077
nohup sh ./restart.sh > restart.log 2>&1 &
```

也可以从任意工作目录调用 `sh "/带空格的路径/web-ssh/restart.sh"`。`restart.log` 是这次重启命令的输出；服务自身日志仍写入 `logs/server.log`。重启脚本会先检查 Node.js 24+、本地依赖和 `tsx`、构建产物、`.env` 配置及项目启动脚本，再确认 PID 命令行和工作目录、发送 `TERM` 并等待旧进程及端口退出，最后复用 `start.sh`；只有健康检查通过才返回成功。超时会明确失败，不会升级为强制杀进程。重启不会自动安装依赖或执行构建；前置条件缺失时请先手动完成对应操作。它不会连接或重启 Codex daemon。

安全停止时，先查看 `cat .run/server.pid` 得到的 PID，并用 `ps -p <PID> -o command=` 确认命令行确实是本项目的 `server/index.ts`；确认无误后再执行 `kill -TERM <PID>`。进程退出后可删除 `.run/server.pid`；若 PID 已过期，下次运行 `start.sh` 会自动清理记录。不要对未经核实的 PID 发信号。

只在同一台 Mac 本地运行时，可改为：

```dotenv
TRANSPORT=local
CODEX_BIN=codex
CODEX_CWD=/Users/your-name/Projects/your-project
# Defaults to shared. Set CODEX_CONNECTION=stdio to launch a separate local app-server.
# CODEX_APP_SERVER_URL=unix://
```

本地模式省略 SSH，通过 Unix socket 接入已运行的 shared daemon；如需旧式的独立子进程，可显式设置 `CODEX_CONNECTION=stdio`。断开连接、登出或服务关闭只会关闭本客户端的 Unix/WebSocket 连接，不会停止或重启 shared daemon。其他会话和授权逻辑相同，访问口令仍然必需。

## 3. 从手机访问

推荐保留 loopback 监听，通过你自己配置的 VPN / HTTPS 反向代理访问，例如 Tailscale Serve 指向 `http://127.0.0.1:8787`。HTTPS 访问时设置 `COOKIE_SECURE=1` 并重启。代理需要保留 Host，允许 SSE 长连接并关闭响应缓冲。

仅在可信局域网临时调试时，可将 `HOST=0.0.0.0`，手机访问 `http://<服务机器的局域网 IP>:8787`。HTTP 无法加密浏览器到服务之间的口令和会话；不要在公共 Wi-Fi 或公网使用，不要把此端口直接暴露到互联网。SSH 只加密服务到 Mac 的链路。

如果仅在隔离且可信的局域网内临时调试，可在 `.env` 中显式设置 `ALLOW_SHORT_AUTH_TOKEN=1` 并使用至少 4 个字符的口令。默认仍要求至少 24 个字符；即使在局域网，也优先使用长随机口令，并在调试结束后关闭短口令模式。

本项目是单用户的个人远程控制入口：同一口令的访问者拥有同一个 Mac / Codex 账户下的控制能力，不是多用户隔离平台。请把访问口令视为 Mac 的敏感凭据。

## 开发与验证

```sh
npm run dev    # Web 5173，API 8787，/api 由 Vite 代理
npm test
npm run build
```

开发服务默认只监听 loopback；手机实际使用请运行构建后的同源服务。

Composer 的授权选项作用于下次发送，默认是“完全授权”：Codex 可执行命令、修改 Mac 文件及联网，且不再逐项请求确认。若希望保留受限工作目录沙箱和逐项审批，请选择“按需授权”。选择保存在当前浏览器；缺失或无效的旧值会回退到完全授权。任务运行期间仍可为下一条排队消息切换权限，不会影响当前任务；正在提交消息、载入会话或等待审批时选项会锁定。无论当前模式如何，服务端都不会自动接受意外到达的审批请求；它们仍须由用户单次接受或拒绝。点击停止只是发起中断，界面以 Codex 返回的最终状态为准。

新对话的输入框上方可选择项目；默认沿用当前工作目录。选项目只改变下一条新会话的 `cwd`，不会切换已有会话，也不会自动发送草稿。项目列表按打开时加载，仅包含项目根目录自身及其第一层安全目录，不递归扫描整台 Mac。项目根目录由服务端 `PROJECTS_ROOT` 设置，未配置时为 `CODEX_CWD` 的上一级目录。新建项目仅在此根目录下创建一个新目录，不覆盖已有目录、不初始化 Git，也不会立即创建 Codex 会话。目录名称支持中文和空格；隐藏目录、敏感名称、路径分隔符及越界路径会被拒绝。目录浏览与创建目前只支持 `TRANSPORT=local`；SSH 模式仍可在设置中填写目标 Mac 的工作目录，不会回退浏览 Web 主机。新增接口需要重启 Web 服务后生效。

项目接口要求登录，创建操作还需通过同源校验。目录路径和符号链接会被检查，并限制扫描数量与并发；这些检查不是 OS 沙箱，仍应仅用于你信任的本机文件系统，不能保证抵御恶意本地进程并发替换目录。

右侧面板的“侧边聊天”在第一次发送时，从主对话最近一次已完成的轮次创建 Codex 分支，并将继承的历史标记为参考。没有已完成轮次时，在当前项目中新建独立会话。侧边消息只发送给侧边会话。切换主对话会切换对应的侧边聊天；“+”可从当前主对话重新分支。“在主窗口继续”可打开分支。“文件”页签按当前主会话的工作目录按需展开，点击文本文件可只读预览，不提供编辑、下载执行或命令入口。文件查看目前仅支持本机传输；SSH 传输不会回退读取 Web 服务所在机器的文件。

侧面板的终端以 Web 后端服务账户的身份启动，初始目录为当前主会话的工作目录。关闭终端标签页会结束会话，关闭浏览器或连接中断后，终端会在短暂等待重连后结束。终端仅支持本机传输。

回复中的 Markdown 图片和图片文件链接可显示缩略图，点击后在网页内放大；关闭按钮、Esc 和点击遮罩均可退出。本机图片通过带登录校验的只读接口加载，必须由对应会话的助手消息明确引用，并位于该会话的工作区或本机临时目录；不会开放整个目录，也不会从 SSH 会话回退读取 Web 主机图片。支持 PNG、JPEG、GIF、WebP；图片已被系统清理、路径受保护或格式不受支持时显示不可用提示。HTTPS 图片由浏览器直接读取（不发送本站访问口令、不附带来源页地址），不经过服务端 URL 代理。新增本机图片接口需要重启 Web 服务后生效。

删除使用 Codex 的 `thread/delete`，不是本地隐藏或归档；删除不可撤销。服务会先检查目标会话的实时状态，有活动任务、排队消息、待审批、正在载入或提交以及状态未知时拒绝删除；失败时保留会话与草稿，不自动重试。删除前请注意确认提示中的派生子对话范围。Codex 版本不支持该接口时会明确报错，不回退为其他操作；启用此功能需同时更新前后端并重启 Web 服务。

文件预览仅接收工作区相对路径，拒绝符号链接、敏感点目录、环境文件及常见凭据/密钥文件；每个目录最多显示 500 项，扫描最多 1,000 项，每个文本文件上限 256 KiB，仅接受 UTF-8，文件浏览全局最多 4 个并发请求。这些检查不是操作系统沙箱，不能完全防御本地恶意进程反复并发替换目录或文件；仅用于你信任的本机工作区。新增接口或修改服务端代码后需要重启 Web 服务，单独替换前端资源不会启用后端接口。

HTTP 接口只接受 `mode: "full-access" | "on-request"`。新建线程省略 `mode` 时默认为 `full-access`；消息每次由浏览器显式发送当前模式，其他调用省略时沿用该线程最近一次明确选择，未知值会在触发 Codex RPC 前以 400 拒绝。完全授权映射到 `danger-full-access` / `never`；按需授权映射到 `workspace-write` / `on-request`，审批由当前用户逐项处理。任务运行期间仍可为下一条消息选择权限、模型或推理强度，变更不会影响正在运行的任务。

连接后，Composer 可从 Codex app-server 的模型目录选择模型和该模型支持的推理强度；目录会过滤隐藏或无效条目，选择在创建线程或发送下一条消息时生效。旧版 app-server 未提供目录能力时，未显式选模的普通消息仍按 Codex 默认值运行；显式模型/推理强度则必须通过目录校验，不会静默切换。

支持 Fast 的模型可以在同一个选择器中切换生成速度。Fast 独立于推理强度，仅作用于由该消息开启的新回合，可能增加用量；已开始的回合不会因切换速度或发送引导消息而改变。排队消息保留提交到队列时选定的速度。

忙碌线程可把后续消息放入 FIFO 队列（每线程最多 10 条、文本总量最多 80,000 字符）。队列只保存在当前服务进程内，不会写入 Codex 历史或跨服务重启恢复；登出或会话过期会取消该会话尚未提交的队列项。当前任务正常完成后才自动发送下一条；任务中断/失败或 app-server 断开时队列暂停，需由用户明确重试。若提交结果不确定，界面会提示先检查 Codex 线程，避免自动重复发送。活动任务期间可引导当前回合的队列消息，但不能借此更改其权限、模型或推理强度。

附件只通过同源、带登录会话的 HTTP 上传，不会由浏览器直传第三方。单个文件最多 10 MiB，每条消息最多 5 个附件且合计不超过 25 MiB；每个登录会话最多暂存 10 个文件 / 50 MiB，整个服务最多 512 MiB，并限制并发上传。PNG、JPEG、GIF、WebP 会校验文件签名并作为图片交给 Codex；其他类型作为文件路径引用，SVG / HTML 等不会在聊天界面内联渲染。服务端暂存文件位于仅当前用户可访问的本机临时目录，正常登出、会话过期或服务正常关闭时清理，上传 1 小时后也会回收；异常断电或强制终止可能留下临时目录。

发送附件时，服务使用 Codex app-server 的 `fs/createDirectory`、`fs/writeFile` 和 `fs/remove` API，把附件复制到目标 Mac 的随机 `/tmp/mac-chat-attachments-*` 目录，再把图片作为本地图片、普通文件作为路径引用交给 Codex。已成功发送的目标 Mac 文件会保留，以便 Codex 在后续追问中继续读取；应用不会在 turn 完成或断开时删除它们。它们不受服务端会话登出清理，通常由 Mac 的系统临时文件清理回收，也可由你在 Mac 上手动删除。目标 Mac 上目录和文件的权限由 app-server 进程的 umask / 默认权限决定，协议没有提供显式权限设置；不要在不受信任的多用户 Mac 上使用附件功能。若 Codex 版本不支持这些文件 API，附件发送会失败且不会回退到 Shell。

Web 只维护有界显示窗口：单条文字最多约 12 万字符，每条会话保留最近最多 200 个消息项，序列化快照不超过 900 KB。超长文字会附上截断提示，较早消息省略时会显示“较早内容已省略”；这些限制不会删除 Mac 中的完整记录或改变模型上下文。审批操作不会静默截短后让你确认：内容过长、无法完整核对或不支持的授权会直接拒绝，请回到 Mac 处理。

## 结构

```text
src/             React 手机 / 桌面聊天界面
server/          HTTP 登录与 SSE、SSH 传输、Codex JSON-RPC 桥接
shared/          前后端共享的状态与事件类型
test/            协议、访问控制与界面回归测试
```

协议参考：[Codex App Server 官方文档](https://learn.chatgpt.com/docs/app-server)。本项目不是 OpenAI 官方客户端，不声称复刻 Desktop 的全部能力。
