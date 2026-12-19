# magpie-gemini-app

面向 **Magpie** 与 **OpenCode** 的 Google Gemini 原生 HTTP/2 供应商插件，零外部 npm 依赖，通过本机 OAuth 2.0 loopback 直接使用个人 Google Gemini 订阅额度（**AI Pro**、**AI Ultra**、**Free**）。

> **来源与独立声明**
>
> 本仓库是基于 [`ShawTim/gemini-app2api`](https://github.com/ShawTim/gemini-app2api)（`opencode-gemini-app 0.1.7`，MIT 协议）的个人开源社区定制版，当前版本为 `0.1.7-magpie.19`。感谢 `@ShawTim` 及上游社区贡献者的协议研究与排查工作。本项目独立维护，与 Google LLC 及上游作者均无隶属、合作或背书关系。使用前请先阅读 [DISCLAIMER.md](DISCLAIMER.md) 与 [LICENSE](LICENSE)。

## 目录

- [使用前提与环境限制](#使用前提与环境限制)
- [支持的客户端与功能差异](#支持的客户端与功能差异)
- [安装与升级](#安装与升级)
- [登录账号与支持模型](#登录账号与支持模型)
- [发往 Google 的数据与隐私开关](#发往-google-的数据与隐私开关)
- [实测能力边界与已知限制](#实测能力边界与已知限制)
- [自定义 OAuth 与网络代理](#自定义-oauth-与网络代理)
- [本地测试与打包](#本地测试与打包)
- [English Quick Reference](#english-quick-reference)

## 使用前提与环境限制

- **无需安装 Gemini 桌面端**，无需外部代理网关或 Docker，插件在宿主进程内直接走 Google Gemini 原生 HTTP/2 协议。
- **运行环境**需要 Magpie（内置 Bun 运行时）或 Node.js `>= 22.0.0`。
- **账号与网络**需要使用者本人合法授权的 Google 账号，以及能够访问 Google OAuth 与 Gemini 服务的网络环境（支持标准代理环境变量）。
- **零个人状态打包**，全新安装默认保持空白账号与保守开关，不包含任何分发者的登录凭据、日志、对话记录或配置。

## 支持的客户端与功能差异

| 使用场景 | 核心能力 | 专属能力与差异说明 |
| --- | --- | --- |
| **Magpie + Codex** | 全部基础能力（OAuth 多账号、额度卡片、默认并发 8、手动模型防降级校验、流式思考摘要 `reasoning_content`、生成与上传双 HTTP/2 连接池、工具调用与重放修复、图片上传、长输出保护） | 额外启用 **Codex → Neon / Carbon 本地增量续接**（OAuth 刷新跨轮次保留）、首轮 `<128 KiB` 免冷传 `16 KiB` gRPC gzip 内联压缩、可选的**多轮大上下文原文引用**附件复用，以及「用量 → Gemini App · 本地上下文复用」面板 |
| **Magpie + 其他 Agent**（Claude Code、Pi、OpenAI 兼容客户端等） | 全部基础能力（OAuth 多账号、额度卡片、默认并发 8、手动模型防降级校验、流式思考摘要 `reasoning_content`、生成与上传双 HTTP/2 连接池、工具调用、图片上传、长输出保护） | 按完整上下文无状态发送，仅在本地 Codex 指向 `gemini-neon` 或 `gemini-carbon` 且未经过远程中转时触发本地增量续接和原文附件复用 |
| **OpenCode V2（`>= 2.0.0`）与 V1（`1.x`）** | 保留 `./server`（V2）与 `.`（V1）双入口，直接注册 `gemini-app` 供应商与模型 | Magpie 的插件选项 UI 开关、额度窗口卡片与 `.usage-panel/` 面板仅在 Magpie 宿主生效 |

### 标准版 Magpie 与定制版 Magpie 的显示差异

- **标准版 Magpie** 可直接使用本插件的全部能力，包括供应商注册、额度窗口、默认并发 8、长输出超时保护、工具重放修复以及插件自带的复用统计面板。
- **请求表输入列**中，插件会在返回的 `usage` 内附带私有字段 `magpie_wire_input`（实际 gRPC 生成请求字节数、新增文本附件字节数、尝试次数、增量次数）和 `magpie_cache_unknown: true`。标准版 Magpie 会忽略未识别的扩展字段，请求主表继续展示按字符估算的逻辑上下文 token，支持 `wire_input` 字段的 Magpie 宿主才会将输入列切换为实际发送体积展示。
- **本地上下文复用面板**（`.usage-panel/index.html`）在 macOS 下读取 `~/Library/Logs/magpie/app.log` 的最近 50 条记录并自动刷新。在非 macOS 系统或日志文件不可读时，面板读取失败会被捕获并记录错误日志，正常对话生成不受影响。

## 安装与升级

### 冲突与迁移注意事项

请确保 Magpie 中**只启用一个注册 `gemini-app` 供应商的插件**。如果你之前安装过上游 npm 的 `opencode-gemini-app` 或早期离线压缩包，请先移除旧插件再安装本仓库。

```sh
magpie plugin rm opencode-gemini-app
```

安装本插件仅注册 `gemini-app` 供应商，不会修改你的 Magpie 路由规则、Codex 配置文件或已有账号的手动并发上限。

### 方式一 通过 GitHub 直接安装到 Magpie（推荐）

在 Magpie 界面打开「插件 → 添加」，填入以下地址，或直接在终端运行命令行安装。

```sh
# 跟随 main 分支安装
magpie plugin add github:chenzhiwei199/magpie-gemini-app

# 如需锁定到指定发布标签
magpie plugin add github:chenzhiwei199/magpie-gemini-app#v0.1.7-magpie.19
```

后续升级直接执行以下命令。

```sh
magpie plugin update
```

### 方式二 下载 GitHub Release 离线包安装

1. 在本仓库 [Releases](https://github.com/chenzhiwei199/magpie-gemini-app/releases) 页面下载 `magpie-gemini-app-0.1.7-magpie.19.tgz` 与对应的 `.sha256` 文件并核对校验和。
2. 将压缩包去掉顶层 `package/` 目录后解压到一个**固定目录**（例如 `~/.local/share/magpie-plugins/magpie-gemini-app`），确保目录名保持为 `magpie-gemini-app`。
3. 将该固定目录作为本地插件添加到 Magpie（界面「插件 → 添加」或命令行）。

```sh
shasum -a 256 -c magpie-gemini-app-0.1.7-magpie.19.tgz.sha256
mkdir -p "$HOME/.local/share/magpie-plugins/magpie-gemini-app"
tar -xzf magpie-gemini-app-0.1.7-magpie.19.tgz --strip-components=1 -C "$HOME/.local/share/magpie-plugins/magpie-gemini-app"
magpie plugin add "$HOME/.local/share/magpie-plugins/magpie-gemini-app"
```

### 方式三 克隆源码目录安装

```sh
git clone https://github.com/chenzhiwei199/magpie-gemini-app.git
magpie plugin add /绝对路径/magpie-gemini-app
```

在 macOS 上运行后，插件会自动把最新复用统计写回本地仓库的 `.usage-panel/index.html`。执行 `git pull` 升级前，先还原该文件即可避免合并冲突。

```sh
git checkout -- .usage-panel/index.html && git pull
```

### 在 OpenCode 中使用

将本仓库克隆到固定目录后，通过本地路径加入 OpenCode 插件配置即可。OpenCode V2（`>= 2.0.0`）加载 `./server`，OpenCode V1（`1.x`）加载 `.`，然后执行 `/connect` 选择 `Gemini App (Direct HTTP/2)` 登录。

## 登录账号与支持模型

### 登录方式

在 Magpie 供应商页面点击「添加账号」，或使用命令行登录。支持本地浏览器自动回跳（`localhost`）以及远程/无头环境手动粘贴回调 URL 两种方式，也支持在同一供应商下添加多个 Google 账号。

```sh
magpie plugin login gemini-app
```

### 可用模型

| 模型 ID | 上下文窗口 | 最大输出声明 | 说明 |
| --- | ---: | ---: | --- |
| `gemini-app/gemini-neon` | `512,000` | `16,384` | Gemini 4 Neon（`PRO` 模式 `3`，支持深度推理、工具调用、图片输入，需 AI Pro / AI Ultra 订阅） |
| `gemini-app/gemini-carbon` | `256,000` | `16,384` | Gemini 4 Carbon（`ULTRA` 模式 `8`，支持深度推理、工具调用、图片输入，需具备权限的 AI Pro / AI Ultra 订阅） |
| `gemini-app/gemini-hydrogen` | `512,000` | `16,384` | Gemini 4 Hydrogen（`FAST` 模式 `1`，响应更快、额度消耗更低） |
| `gemini-app/gemini-flash-lite` | `128,000` | `8,192` | 轻量级模型，适合简单快速任务 |
| `gemini-app/gemini-auto` | `128,000` | `8,192` | 动态路由模型（Free 订阅账号会自动切换到该模型） |

在默认开启的临时会话（`temporaryChat: true`）下，手动指定 `gemini-hydrogen`、`gemini-neon` 或 `gemini-carbon` 时会自动写入原生协议 `ClientGenerateRequest.field 26 = 41`，避免上游静默回退到 `Auto`（`mode 6`）；同时严格核验响应帧 `field 30` 与 `field 52` 的模型归属标签（兼容 `4 Neon` / `Neon High`、`4 Carbon` / `Carbon High`、`Hydrogen` / `Helium High`），一旦检测到静默降级或模型身份不符即直接以不可重试的 HTTP `412 MODEL_DOWNGRADE_REJECTED`（`x-should-retry: false`）拒绝返回。

## 发往 Google 的数据与隐私开关

### 发往 Google 的数据范围

本插件直接与 Google OAuth、Gemini 生成接口、文件上传接口以及订阅/额度查询接口通信，不经过任何第三方中转服务器。发送的数据包括以下四类。

- OAuth 登录与 token 刷新请求，以及用于区分账号的基本邮箱身份信息。
- 每次对话中的系统指令、消息历史、工具定义与工具执行结果。
- 请求中包含的多模态图片内容（或在开启附件复用开关后的纯文本上下文分片）。
- 额度卡片刷新时的订阅层级与额度窗口查询请求。

### 两个默认关闭的 Magpie 插件选项

在 Magpie 供应商页面的「插件选项」或通过 `magpie plugin options magpie-gemini-app` 可以控制以下两个高敏开关。全新安装默认全部为 `false`，需要使用者自行评估并开启。

| 选项 Key | 默认值 | 生效行为与风险提示 |
| --- | --- | --- |
| `context-references` | `false` | **大上下文原文引用**。仅在本机 Codex 调用 `gemini-neon` 或 `gemini-carbon` 且存在已完成多轮历史分片（体积达到 48 KiB）或单轮提示词达到 128 KiB 时触发（`<128 KiB` 的全新首轮请求直接走 `16 KiB` gRPC gzip 内联压缩，零附件上传耗时）。触发后会将系统指令、工具定义和已完成历史按 56 KiB 完整消息边界切分为 `text/plain` 文本附件，通过 HTTP/2 长连接池上传到当前对话使用的 Google 账号文件服务，并在后续轮次（含 OAuth token 自动刷新后）按内容哈希跨轮次复用引用。Google 文件服务的留存周期与普通临时对话存在差异，禁止向外上传附件的项目请保持关闭。 |
| `terms-on-login` | `false` | **新账号登录时提交 Gemini 主服务条款**。仅在你主动点击登录并完成 Google OAuth 授权的那一次生效，授权页面会明确提示并给出 [Google 服务条款](https://policies.google.com/terms) 链接。安装插件、后台运行、刷新额度或请求报错时绝不会自动提交条款。 |

#### 已登录账号提示条款未接受的处理方式

当已有账号报错 `Gemini App requires Terms of Service acceptance in the official app.` 时，有两种处理方式。

1. 直接用该 Google 账号在官方 Gemini 网页或客户端完成条款同意。
2. 阅读并同意 [Google 服务条款](https://policies.google.com/terms) 后，在插件选项中开启 `terms-on-login`，再对该账号重新执行一次登录授权。

#### 高级选项 限定单个 Codex 线程启用附件复用

如果希望把 `context-references` 严格限制在某一个 Codex 会话线程，可以在插件选项中传入 `context-reference-thread` 并填写精确的 Codex 线程 UUID（格式为标准 UUID）。填写后仅该主线程允许上传文本附件，其余线程和子 Agent 均保持关闭。

## 实测能力边界与已知限制

### 1. 单账号并发与升级保留机制

- `package.json` 中的 `magpie.maxConcurrency` 默认值为 `8`。在单 Google 账号直连 `gemini-neon` 短请求的阶梯实测中，3、4、6、8 并发波次全部成功返回。
- `8` 是本插件验证过的默认并发值，尚未探测 Google 侧的硬上限，也无法保证超长上下文或多工具会话持续满载不限流。
- 如果从旧版本升级后界面上账号并发仍显示 `2`，请检查 Magpie 供应商或单个账号卡片中是否曾手动配置过上限。本插件遵守已有用户设置，不会强行覆盖。

### 2. 流式思考、连接池加速、跨刷新续接与超时保护

- 单次生成默认**进度空闲超时为 5 分钟**（`300,000 ms`），**单轮总时长上限为 10 分钟**（`600,000 ms`）。只要上游持续返回已验证的新增文本或思考进度，空闲计时器会自动顺延直到总上限。
- 上游连续返回内容完全相同的快照不会刷新进度计时器，防止死等卡死。
- 在收到首个已验证的模型输出之前，流式响应不会提前返回 HTTP 200，从而保证鉴权失败、429 额度不足等前置错误能原样返回真实 HTTP 状态码。
- 工具调用参数在完整闭合并通过校验前绝不会提前下发给客户端，避免半截参数误触发执行。如果模型整轮只生成超长工具参数而未输出普通解释文字，Codex 界面在工具参数闭合前可能暂时没有可见文字，此时后端正在通过 SSE keepalive 保持连接等待闭合。
- 已识别 Gemini 4 Neon / Carbon 的实时思考步骤卡片（`ClientGenerateResponse.field 6`）与模型思考增量（`ModelResponse.field 12.1`），在通过模型与归因校验后即时以 `choices[0].delta.reasoning_content` 流式推送思考进展并刷新进度超时；工具块闭合后的尾部思考帧同样会顺延 `post_tool` 空闲截止时间（受 `maxPostToolThoughtHoldMs` 上限约束），避免长思考或工具后思考被误判超时。
- OAuth access token 自动刷新或轮换以及 Magpie loader 重建时，会按账号 refresh-token 摘要跨轮次保留 `temporaryTurns` 本地续接句柄与 `blobCache` 已上传附件缓存，同时在账号切换或登出时严格隔离淘汰；生成通道（`robinfrontend-pa.googleapis.com`，响应头前失效连接自动无感重连）与上传通道（`push.clients6.google.com`）均复用健康 HTTP/2 连接池并在收到 `GOAWAY` 时自动摘除，gRPC 请求满 `16 KiB` 自动启用 gzip 压缩。
- HTTP/2 keepalive PING 采用入站静默触发机制（默认静默满 45 秒探测一次，单连接无出站数据 PING 上限 16 次），流式思考期间发出 0 次 PING，规避 Google 上游在半关闭 gRPC 连接发送第 23 次 PING 后下发 `GOAWAY(11, too_many_pings)` 强制断连，同时保留静默死连接探测与 `GOAWAY` 状态码诊断透传。
- 全请求共享总截止时间预算，长耗时尝试（默认达到 45 秒）遇传输断连直接快速失败并输出具体错误码与上游帧数，避免多轮长超时叠加。
- 模型输出大型 Markdown 或脚本工具调用时，自动兼容工具 JSON 内的非标准单反斜杠字面转义，并暂存短前置说明（默认 `512 B` 内）以便在 `INVALID_TOOL_JSON`、`TRUNCATED_TOOL_CALL` 或截断前置语空闲停滞时同流自动恢复；纯文本短回复在收到上游回答完成折叠卡片信号（`field 6` 内层 `field 14 != 0`）后无需等待尾部封口帧即可立即流式输出。
- `response_format` 结构化输出请求（如会话标题摘要）支持无状态复用单文本压缩与只读原文附件，在无工具且未显式指定推理强度时默认使用轻量思考等级，并自动剥离上游偶发回显的内部检索引用说明模板。
- 遇到模型静默降级（HTTP `412 MODEL_DOWNGRADE_REJECTED`）、429 额度/限流错误或上游断连仍会正常报错，并返回可读的模型证据、传输、gRPC 或工具协议诊断信息。

### 3. Token 估算、缓存命中率与额度消耗

- 本插件向上游客户端上报的 `prompt_tokens` 与 `completion_tokens` 按 `Math.ceil(chars / 3.5) + imageCount * 258` 估算，并带有 `estimated: true` 标记。`prompt_tokens` 刻意保留完整逻辑上下文估算值，供 Codex 等客户端准确判断上下文窗口占用。
- Google 原生协议既不返回服务端 KV 缓存读写命中率，也不返回单次请求扣减明细，因此插件统一标记 `magpie_cache_unknown: true`。在支持该标记的宿主中缓存列显示未知，该状态属于上游未提供数据，请勿当作 0% 缓存命中率或计费凭据解读。
- 开启本地增量续接或原文附件引用可以大幅降低每次 HTTP/2 请求的实际发送字节数，但在高频工具调用场景下，每一轮工具往返仍会触发一次上游模型生成，因此短时间窗口与周额度依然会随调用轮次持续下降。减少不必要的工具往返轮次、合并独立只读探查动作通常更有助于节省额度。

### 4. MCP 工具拒调重放保护

- 当历史对话中出现 `unsupported call` 类的工具不可用拒调回执时，插件仅暂时隐藏该单个失效工具并保留其余兄弟工具和完整历史，直到后续出现新的匹配 `tool_search` 结果才重新恢复，防止模型在失效工具名上反复死循环。

## 自定义 OAuth 与网络代理

插件默认沿用上游 `ShawTim/gemini-app2api` 公开的桌面端 OAuth loopback 配置（详见 [DISCLAIMER.md](DISCLAIMER.md) 第 2 条）。如需替换为自定义 OAuth 客户端参数，可设置以下环境变量。

```sh
export GEMINI_OAUTH_CLIENT_ID="your-client-id"
export GEMINI_OAUTH_CLIENT_SECRET="your-client-secret"
```

在 OpenCode 环境下如需在登录时主动提交 Gemini 主服务条款，可设置 `GEMINI_OPENCODE_ACCEPT_TERMS=1`。

网络代理自动遵循标准环境变量 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 与 `NO_PROXY`。

## 本地测试与打包

仓库自带 22 组回归测试（96 项用例），覆盖流式思考摘要 `reasoning_content` 与 `512 B` 预留阈值、生成通道 HTTP/2 连接池与失效自动重连、`16 KiB` gRPC gzip 与首轮 `<128 KiB` 内联免冷传、短回复折叠卡片提前释放、Gemini 4 Carbon（`mode 8`）契约与订阅分层、手动模型临时会话 `field 26 = 41`、上游 `Neon High` / `Carbon High` / `Helium High` 及 `field 52` 防降级归属校验、降级回执与本地可选探针、跨 OAuth 刷新的本地续接与附件缓存保留、HTTP/2 上传连接池、`post_tool` 工具后思考帧保护、重叠并发隔离、原文附件分片复用、单线程授权作用域、额度并发刷新、工具拒调重放、登录条款开关、复用面板解析、长输出进度超时保护、工具 JSON 恢复、请求截止时间与结构化输出加速，以及 HTTP/2 静默 PING 与 `GOAWAY` 诊断。所有测试均为离线合成用例，不消耗真实 Google 额度。

```sh
# Node.js >= 22 运行全部单元测试
npm test

# 使用 Magpie 内置 Bun 复测（macOS 示例路径，按实际版本目录选择）
"$HOME/.cache/magpie/bun/1.4.5/magpie-bun" test test/*.test.mjs

# 打包干净的离线发布包
npm pack --ignore-scripts
```

## English Quick Reference

`magpie-gemini-app` is an independent personal community fork of [`ShawTim/gemini-app2api`](https://github.com/ShawTim/gemini-app2api) (`opencode-gemini-app 0.1.7`, MIT License), tailored for **Magpie** and compatible with **OpenCode V2 and V1**. It connects directly to Google Gemini's native HTTP/2 protocol via local OAuth 2.0 loopback with zero npm dependencies and no Gemini desktop app required.

- **Install in Magpie** by running `magpie plugin add github:chenzhiwei199/magpie-gemini-app` (remove any existing `opencode-gemini-app` plugin first so only one `gemini-app` provider is active).
- **Upgrade** with `magpie plugin update`.
- **Supported models** include `gemini-neon` (`512K` context, mode `3`), `gemini-carbon` (`256K` context, mode `8`), `gemini-hydrogen` (`512K` context, mode `1`), `gemini-flash-lite` (`128K` context, mode `6`), and `gemini-auto`. Temporary-chat manual selections send `ClientGenerateRequest.field 26 = 41` (modes `1`/`3`/`8`) and enforce `field 30` + `field 52` attribution checks (`4 Neon` / `Neon High`, `4 Carbon` / `Carbon High`, `Hydrogen` / `Helium High`), rejecting silent downgrades with non-retryable HTTP `412 MODEL_DOWNGRADE_REJECTED`.
- **Defaults** set `magpie.maxConcurrency` to `8` (single-account Neon short-request waves passed 3, 4, 6, and 8 concurrent calls, and existing user caps stay preserved on upgrade) while both privacy options (`context-references` and `terms-on-login`) default to `false`.
- **Streaming reasoning, HTTP/2 session pooling, continuation, and long-turn resilience** stream verified upstream thinking summaries via `choices[0].delta.reasoning_content`, pool HTTP/2 connections for both generation (`robinfrontend-pa.googleapis.com`, with pre-header reconnect on stale sockets and `16 KiB` gRPC gzip) and attachment uploads (`push.clients6.google.com`, `56 KiB` completed history chunks above `48 KiB` while keeping `<128 KiB` single-chunk Turn-1 prompts inline with zero upload round-trips), release `<= 512 B` verified replies immediately on post-answer summary chips, preserve `temporaryTurns` and `blobCache` across OAuth token refreshes, keep a 5-minute progress idle deadline up to a 10-minute shared request ceiling, and send HTTP/2 PINGs only after 45s of inbound silence (capped at 16 per connection).
- **Usage and cache reporting** return logical context estimates (`estimated: true`) with `magpie_cache_unknown: true` because Google omits KV cache hit rates and per-request quota deltas. Optional `magpie_wire_input` telemetry records measured request and newly uploaded text attachment bytes.
- **Change history** lives in [CHANGELOG.md](CHANGELOG.md).
- **Disclaimer and license** affirm that this project is unaffiliated with Google LLC or the upstream author. See [DISCLAIMER.md](DISCLAIMER.md) and [LICENSE](LICENSE).
