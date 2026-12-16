## ai-agent-config

个人使用的 OpenCode 配置仓库，用来集中维护全局 agent 规则、OpenCode 配置、MCP 工具、插件和常用 skills 安装脚本。

这个仓库的目标不是做成通用发行版，而是把我自己的 AI 编程环境配置沉淀成可复用、可审计、可快速同步的版本化配置。其他人可以参考结构或 fork 后按自己的模型、密钥和工具链调整。

## 包含内容

```text
.
├── AGENTS.md                    # 全局 agent 行为约束，使用高密度 pipe-index 格式
├── AGENTS-compression-guide.md  # AGENTS.md 压缩格式与维护指南
├── mise.toml                    # 基础工具链：Go、LSP、Biome、ripgrep、jq、yq、gh、ast-grep 等
├── mise.sh                      # 将 mise.toml 链接到 mise 全局配置的脚本
├── herdr.toml                   # Herdr 主题、通知和界面配置
├── herdr.sh                     # 将 herdr.toml 链接到 Herdr 配置的脚本
├── opencode.sh                  # 将配置链接到 OpenCode 配置目录的脚本
├── codex.sh                     # 安装 Codex 规则并同步共享 MCP
├── codex/                       # 共享 MCP、命令规则及安装说明
├── opencode/
│   ├── opencode.jsonc           # OpenCode 主配置：providers、MCP、plugins、permissions、formatters
│   ├── dcp.jsonc                # Dynamic Context Pruning 配置
│   └── plugins/                 # 本地 OpenCode 插件
├── support-files/
│   ├── agentmemory/docker-compose/ # agentmemory Docker Compose 运行模板
│   └── contextforge/docker-compose/ # MCP 网关、Web UI 和会话存储模板
└── scripts/
    └── skills.sh                # 全局安装常用 OpenCode skills
```

## 快速开始

安装 `mise`：

```bash
curl https://mise.run | sh
```

安装本仓库声明的基础工具：

```bash
./mise.sh link
mise install
```

把配置链接到默认 OpenCode 配置目录 `~/.config/opencode`：

```bash
./opencode.sh link
```

检查目标目录中的配置是否与仓库一致：

```bash
./opencode.sh diff
```

|Codex:先运行 `./codex.sh link`，再运行 `./codex.sh sync`；用 `./codex.sh diff` 检查状态
|Codex文档:[多机器配置说明](codex/README.md)

安装常用 skills：

```bash
./scripts/skills.sh
```

## 安装脚本

`mise.sh` 默认把仓库根目录的 `mise.toml` 链接到 `~/.config/mise/config.toml`：

```bash
./mise.sh link
```

可通过环境变量调整目标目录：

```bash
TARGET_DIR=/path/to/mise-config ./mise.sh link
```

检查目标配置是否与仓库一致：

```bash
./mise.sh diff
```

`herdr.sh` 按 `mise.sh` 的单文件方式，把仓库根目录的 `herdr.toml` 链接到
`~/.config/herdr/config.toml`。请在仓库根目录运行；`link` 会替换已有配置文件，
不会自动备份，首次执行前请按需手动备份：

```bash
./herdr.sh diff
./herdr.sh link
./herdr.sh diff
```

`herdr.toml` 使用 Vesper 主题、终端通知、关闭声音，并配置 reviewr 切换快捷键。
展开侧边栏时，OpenCode 条目分三行显示 Agent 与状态文字、去前缀的终端标题，以及机器、工作区、标签页和窗格位置；
终端标题是否包含会话标题取决于 OpenCode 的上报。其他 Agent 和其余选项沿用 Herdr 默认值。
脚本只链接 `config.toml`，不替换整个目录，也不管理日志和会话状态。
可用 `TARGET_DIR=/path/to/herdr-config ./herdr.sh link` 更改链接目标目录；
如果 Herdr 使用了 `XDG_CONFIG_HOME` 或 `HERDR_CONFIG_PATH`，需将目标目录设为对应配置文件的父目录
（本脚本的目标文件名固定为 `config.toml`）。配置路径可通过 `herdr --help` 确认。
已运行的 Herdr 可用 `herdr server reload-config` 应用配置修改。

Spaces 的两行布局由本地插件 `herdr/plugins/space-titles` 提供会话标题：第一行是状态图标与
OpenCode 会话名（移除 `OC | ` 前缀），第二行保留 Workspace 名称、Git 分支与变更状态。
插件取每个 Workspace 当前活动 Tab 中所选 Pane 的终端标题；没有有效 OpenCode 标题时回退到
Workspace 名称，不修改 Workspace、Tab、Pane 的实际名称或 Agent 状态。标题依赖终端上报，
可能已被 OpenCode 截短；Herdr metadata 最多保留 80 个字符。该布局只作用于展开的 Spaces 侧边栏。

需要 Herdr ≥ 0.9.5 和 Python ≥ 3.9（仅标准库，支持 Linux/macOS）。每台机器需单独链接插件；
`herdr.sh link` 仍只管理配置文件。在仓库根目录执行：

```bash
herdr plugin link "$PWD/herdr/plugins/space-titles"
herdr plugin action invoke local.space-titles.start
herdr server reload-config
```

插件随 Herdr 服务启动自动运行；首次链接或重新启用后需手动调用 `start`，重复调用不会启动多个同步进程。
标题通过事件订阅更新，只在显示内容变化时写入 metadata；每 5 秒检查插件是否仍启用。
禁用或取消链接后，同步进程会在检查时退出并清除自有 metadata；未运行插件时项目名仍保留在第二行。
若使用 SSH 连接，插件需链接在会话所在服务器，Spaces 布局则配置在客户端。

```bash
herdr plugin disable local.space-titles
herdr plugin enable local.space-titles
herdr plugin action invoke local.space-titles.start
```

[herdr-reviewr](https://github.com/persiyanov/herdr-reviewr) 提供 diff 审查和向 Agent 发送行评论的面板，
要求 Herdr ≥ 0.9.3。每台机器需单独安装插件，`herdr.sh link` 不负责安装：

```bash
herdr plugin install persiyanov/herdr-reviewr
```

配置生效后，按 `Ctrl+B` 再按 `f`（`prefix+f`）切换 reviewr 面板；
如果修改了 Herdr 的 prefix，则使用对应前缀键。插件默认也会在创建或打开 worktree 工作区时自动打开面板。

`opencode.sh` 默认把这些文件以文件级符号链接链接到
`${XDG_CONFIG_HOME:-$HOME/.config}/opencode`：

- `AGENTS.md`
- `AGENTS-compression-guide.md`
- `opencode/*.jsonc`
- `opencode/*.json`

脚本不会把整个 `${XDG_CONFIG_HOME:-$HOME/.config}/opencode` 目录替换成仓库目录，因此会保留 OpenCode 的
`logs/`、`node_modules/` 等本机运行时状态。`link` 会在替换已有本地文件前保存备份，
备份位于目标目录下的 `backups/opencode.*`。脚本可从任意工作目录调用，源文件始终按
`opencode.sh` 所在的仓库目录解析；`diff` 要求目标是指向本仓库的 managed symlink。

可通过环境变量调整目标目录：

```bash
TARGET_DIR=/path/to/opencode-config ./opencode.sh link
```

也可以追加额外文件：

```bash
EXTRA_FILES="extra.md another.jsonc" ./opencode.sh link
```

当前支持的命令：

```text
link    创建或更新符号链接；替换冲突文件前自动备份
diff    检查仓库配置对应的 managed symlink
backup  占位命令，尚未实现
```

## OpenCode 配置重点

`opencode/opencode.jsonc` 是主配置文件，使用官方 schema：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
}
```

当前配置重点包括：

- providers：配置 Anthropic 与 OpenAI 兼容 provider，并通过环境变量读取 base URL 和 token。
- models：维护主力模型、轻量模型、上下文窗口、输出限制和 reasoning / thinking variants。
- MCP：启用 `codegraph`、`sequential-thinking`、`exa`、`context7`、`deepwiki`、`gh_grep`、`mise`、`agentmemory` 等工具；`serena` 配置暂时保留但禁用，便于回滚。
- CodeGraph 负责当前代码结构、符号、调用边、路由和影响面查询；AgentMemory 负责历史会话、决策、偏好和 post-mortem 检索。处理历史 bug 时先查 AgentMemory，再用 CodeGraph 检查当前代码。
- CodeGraph CLI 由 `mise.toml` 安装；每个需要索引的项目仍需执行一次 `codegraph init` 建立本地 `.codegraph/` 索引。
- plugins：启用 tracing、AgentMemory、权限审计和 ACP 等插件。
- permissions：对常用只读命令放行，对破坏性 Git、Docker、Kubernetes、文件删除、密钥文件读写等操作设置 ask / deny。
- formatters：为 Go、Shell、Markdown / YAML 配置格式化命令。

OpenCode 权限审计插件仅记录弹出的权限申请及用户回复，包括原始 `pattern` 和项目根目录路径，不会自动修改权限白名单。记录按小时写入用户级 JSONL 文件，默认存放在 `~/.local/state/opencode/permission-audit/`（可通过 `XDG_STATE_HOME` 更改位置），文件权限为 `0600`。插件不会自动清理记录，旧文件需手动删除；写入失败时会记录错误，并在 TUI 可用时提示，不阻断审批。

### MCP 网关与凭证托管

ContextForge 作为 MCP 转发网关保管上游凭证，OpenCode 只持有权限受限的网关调用 Token。仓库提供 [ContextForge 部署与接入说明](support-files/contextforge/docker-compose/README.md)，包含 Gateway、Web UI 和 Redis 三容器模板、首次密钥生成、virtual server 配置及备份要求。

ContextForge 是项目级可选能力，不加入 `opencode/opencode.jsonc` 全局配置。有敏感 MCP 需求的项目，在自己的 `opencode.jsonc` 中配置 `mcp.servers.contextforge`，连接网关中对应的 virtual server，并通过文件引用加载该项目的受限调用 Token。真实 Token、运行目录 `.env` 和上游凭证不提交仓库；具体配置见上述接入说明。

原有直连 MCP 保留，不自动迁移；`opencode.sh` 只链接配置，不启动网关。默认本机监听和关闭网关限流仅面向个人自用。如果 Agent 有权读取网关配置、数据卷或操作 Docker，本机部署不能保证上游秘密对它不可见；需要硬隔离时应部署到独立权限域。

### OpenCode 宿主 Trace（OTLP）

OpenCode 原生支持通过 OTLP/HTTP 导出宿主运行时的 trace。它不需要额外插件；使用已有的 OpenTelemetry Collector、Tempo 或其他兼容 OTLP/HTTP 的接收端即可。

设置 OTLP/HTTP 基础地址：

```bash
opencode service set env OTEL_EXPORTER_OTLP_ENDPOINT "<OTLP_HTTP_ENDPOINT>"
```

`<OTLP_HTTP_ENDPOINT>` 应填写接收端的基础 URL，不要附加 `/v1/traces`。OpenCode 会自动发送到：

- `<OTLP_HTTP_ENDPOINT>/v1/traces`
- `<OTLP_HTTP_ENDPOINT>/v1/logs`

如果接收端需要认证 header，可使用占位符配置，真实凭据不要写入仓库：

```bash
opencode service set env OTEL_EXPORTER_OTLP_HEADERS "<HEADER_NAME>=<HEADER_VALUE>"
```

设置 service 环境变量后，必须重启后台 server，确保新进程继承配置：

```bash
opencode service restart
```

验证配置和服务状态：

```bash
opencode service get env OTEL_EXPORTER_OTLP_ENDPOINT
opencode service status
```

然后在 trace 后端按 `service.name = "opencode"` 查询。只看到配置值并不代表已经导出成功，必须以接收端实际收到的 trace 为准。

设置该 endpoint 会同时启用 OTLP trace 和 OTLP logs；如果只需要宿主 trace，应在 Collector 或后端配置日志过滤、脱敏和保留策略。具体能看到哪些组件 span 取决于 OpenCode 版本和实际执行路径，接入成功不等于所有内部组件都已自动覆盖。

`opencode/dcp.jsonc` 维护 Dynamic Context Pruning 策略，用于控制上下文裁剪、压缩提醒、保护工具输出和错误清理。

## Support Files

- [`support-files/agentmemory/docker-compose/`](support-files/agentmemory/docker-compose/README.md)：agentmemory 运行模板，可供 OpenCode、Codex 或其他 agent 共用同一个 memory server。
- [`support-files/contextforge/docker-compose/`](support-files/contextforge/docker-compose/README.md)：MCP 网关及凭证托管模板，默认仅本机访问。

真实 `.env` 不进入仓库。按各子目录 README 初始化；ContextForge 的密钥由初始化命令随机生成，不要使用空密钥启动。

## 常用维护流程

更新工具链后：

```bash
mise install
```

修改配置后：

```bash
./mise.sh diff
./mise.sh link
./herdr.sh diff
./herdr.sh link
./opencode.sh diff
./opencode.sh link
```

更新全局 skills：

```bash
./scripts/skills.sh
```

## 注意事项

- 这是个人配置仓库，不保证直接适配其他人的模型供应商、API 网关、MCP 环境或权限偏好。
- `opencode.jsonc` 中的 provider 使用环境变量读取凭据，不应把真实 token 写入仓库。
- `backup` 命令目前只是占位；需要备份时请先手动复制目标目录。
- OpenCode 配置支持 JSON / JSONC，并会合并 global、project、custom config 等多层配置；本仓库主要面向 global config 使用。
- OpenCode 默认从 `XDG_CONFIG_HOME/opencode`（未设置时为 `~/.config/opencode`）加载全局配置；除非明确设置 `OPENCODE_CONFIG_DIR`、`OPENCODE_CONFIG` 或 `OPENCODE_CONFIG_CONTENT`，否则不要用这些变量绕过本脚本管理的目录。
- MCP server 会增加上下文占用，启用过多工具时需要关注上下文窗口和响应成本。
