# agentmemory Docker Compose

这个目录维护本机 agent 使用的 `agentmemory` Docker Compose 运行环境，例如 OpenCode 和 Codex。

## 文件

- `docker-compose.yml`: 使用 [AgentMemory 官方镜像](https://agent-memory.dev/docs/recipes/docker) `ghumarerohit/agentmemory:0.9.40`，固定镜像摘要。镜像提供入口脚本、iii 和 Worker 启动声明。
- `worker-compose.yaml`: 只读挂载到 `/opt/agentmemory/worker-compose.yaml`，完整替换镜像内的同名文件。保留启动前的 `state::get` 探测、应用堆限制和环境变量白名单。升级镜像时对照[上游配置](https://github.com/rohitg00/agentmemory/blob/v0.9.40/deploy/runtime/worker-compose.yaml)检查差异。
- `.env.example`: 环境变量模板。复制为 `.env` 后填写本机值，不要提交 `.env`。

## 端口

- `3111`: REST/MCP API，映射到容器端口 `3111`，并在宿主机绑定到 `0.0.0.0`，供其他机器或 agent 访问。
- `3113`: agentmemory viewer，映射到容器端口 `3113`，并在宿主机绑定到 `127.0.0.1`。

Compose 文件把容器内 viewer 的监听地址固定为 `0.0.0.0`，这样 Docker 才能发布 viewer 端口。不要把 `AGENTMEMORY_VIEWER_HOST` 当成运维侧配置项；外部访问范围应通过 `ports` 映射和 `VIEWER_ALLOWED_HOSTS` 控制。

如果通过其他主机名、IP 或反向代理暴露 viewer，需要把实际进入的 Host header 精确加入 `.env` 中的 `VIEWER_ALLOWED_HOSTS`。

## 快速开始

模板默认使用 OpenAI 兼容的 embedding 服务。启动前在 `.env` 中填写容器可访问的 `OPENAI_BASE_URL` 和 `OPENAI_API_KEY`，否则默认配置会因缺少密钥而启动失败。

```bash
cd support-files/agentmemory/docker-compose
cp .env.example .env
$EDITOR .env
docker compose up -d
```

服务启动成功后读取生成的 bearer secret（不要分享或写入日志）：

```bash
docker compose exec agentmemory cat /data/secret
```

secret 保存在数据卷内，新版不再将它打印到启动日志。首次启动需要联网下载固定版本的 state/http worker，下载缓存保存在数据卷内。

验证 API：

```bash
curl -fsS http://127.0.0.1:3111/agentmemory/livez
```

在同一台宿主机打开 dashboard：

```text
http://127.0.0.1:3113
```

## 内存配置

`AGENTMEMORY_WORKER_HEAP_MIB` 是应用 Worker 的 Node.js 老生代上限，默认 `2048` MiB。静态 Worker Compose 通过 `NODE_OPTIONS` 将其应用到该进程。`AGENTMEMORY_MEMORY_LIMIT` 是本模板的容器总内存上限，默认 `8g`，还要容纳 state、http、iii 和堆外内存。需要更大堆时，在部署目录的 `.env` 中同时调整，例如：

```dotenv
AGENTMEMORY_WORKER_HEAP_MIB=8192
AGENTMEMORY_MEMORY_LIMIT=16g
```

## 历史向量补全

默认不扫描全库补全向量。设置 `AGENTMEMORY_VECTOR_BACKFILL=all` 后，`0.9.40` 每次启动 Worker 都会将缺少向量的历史内容发送给配置的 embedding 服务，可能产生费用。`AGENTMEMORY_VECTOR_BACKFILL_MAX` 限制每次全库补全的文档数，默认 `500`。

试跑后检查 `/agentmemory/status` 的 `index.vectorBackfillState`、`index.vectorBackfillReason` 和 `index.pendingVectorBackfill`。如果达到本次上限，状态可能为 `paused`。结束补全时移除 `all` 并重新创建容器；仅修改 `.env` 或重启原容器不会清除已注入的环境变量。

## 从 0.9.33 自构建镜像升级

在原部署目录操作。先另存旧配置（包括 `.env` 和构建文件），保留旧镜像，再同步新版 `docker-compose.yml` 和 `worker-compose.yaml`。沿用原 Compose project 名称、`agentmemory-data` 卷及凭据，不要用 `.env.example` 覆盖 `.env`。

预拉镜像，暂停客户端写入，停机后备份完整数据卷。备份含凭据和全部记忆，应私密保存。以下任一步失败都应停止升级：

```bash
(
  set -eu
  umask 077
  docker compose pull agentmemory
  mkdir -p backups
  backup="backups/agentmemory-$(date +%Y%m%d-%H%M%S).tar.gz"
  docker compose stop agentmemory
  docker compose run --rm -T --no-deps --entrypoint tar agentmemory -C /data -czf - . > "$backup"
  tar -tzf "$backup" > /dev/null
  tar -tzf "$backup" ./state_store.db ./secret > /dev/null
)
```

确认备份成功后，再启动新版并检查服务：

```bash
docker compose up -d agentmemory
docker compose ps
curl -fsS http://127.0.0.1:3111/agentmemory/livez
```

不要执行 `docker compose down -v`，不要让两个实例同时访问同一数据卷。用原凭据请求 `/agentmemory/status`，核对 `service.version`、`health.memory.heapLimit`（字节）、`provider.embeddings`、`index.vectorDocuments` 与 Capture 状态，确认应用 Worker 持续运行。若保留 `AGENTMEMORY_DROP_STALE_INDEX=true`，维度不匹配时可能丢弃原向量，启动前务必核对模型和维度。旧图索引若已暂停，不会自动迁移；按[图索引迁移说明](https://github.com/rohitg00/agentmemory/blob/v0.9.40/docs/reliability/graph-index-migration.md)另约维护窗口。

- `/data/state_store.db` 原位保留，索引、快照等目录也留在原卷中。
- 若 `/data/secret` 尚不存在，入口会把旧 `/data/.hmac` 复制为 `/data/secret` 并设置 `0600` 权限；保留旧文件及原 secret，现有客户端无需换密钥。
- 数据目录权限仅在首次迁移时递归调整，后续启动使用迁移标记避免重复遍历。
- 新版运行日志及 Worker Compose 缓存也在 `/data`；首次启动可能需要等待 worker 下载完成。
- 如需回滚，先停止新版，用旧版配置和镜像恢复**升级前完整备份**。不要直接让旧 runtime 写入已被新版使用的数据卷。

自定义环境变量需要同时出现在 `docker-compose.yml` 和 `worker-compose.yaml` 的 agentmemory `environment` 中；Worker Compose 不会自动继承所有父进程变量。当前 worker 配置与官方部署一样固定使用 `/data`，不要单独把 `AGENTMEMORY_DATA_DIR` 改成其他路径。

## Agent 环境变量

需要接入这个服务的 agent 启动前设置：

```bash
export AGENTMEMORY_URL=http://127.0.0.1:3111
export AGENTMEMORY_SECRET='<value from /data/secret>'
```

如果 agent 运行在另一台机器上，通过 HTTPS 反向代理连接此服务，或使用 SSH 隧道；不要在不可信网络中通过明文 HTTP 发送 bearer secret。

将客户端的 stdio 命令与服务端版本对齐为 `npx -y @agentmemory/mcp@0.9.40`，重新连接后用 `memory_sessions` 和已知历史记忆验证。仅看到工具列表不代表连到了原服务。本地降级文件 `~/.agentmemory/standalone.json` 不会自动合并到服务端。

这些变量属于本机 CLI/MCP shim 或 agent 进程，不属于服务容器配置，所以不放进 `.env.example`。需要诊断 agent 侧连接时，可在 agent 进程环境中临时设置 `AGENTMEMORY_DEBUG=1`、`AGENTMEMORY_FORCE_PROXY=1` 或 `AGENTMEMORY_PROBE_TIMEOUT_MS=2000`。

## Embedding、Rerank 和图抽取

使用 OpenAI-compatible embedding endpoint 时，在 `.env` 中显式设置模型和维度。以下是 `docker-compose.yml` 的默认值：

```text
EMBEDDING_PROVIDER=openai
OPENAI_EMBEDDING_MODEL=Qwen3-Embedding-8B
OPENAI_EMBEDDING_DIMENSIONS=4096
```

这些 `OPENAI_EMBEDDING_*` 变量只在 `EMBEDDING_PROVIDER=openai` 时生效；如果改用 Voyage 这类非 OpenAI embedding provider，应改 `EMBEDDING_PROVIDER` 并填写对应 provider token。

只有在 LLM-compatible provider 已配置可用后，才在 `.env` 中启用 compression、context injection 和 graph extraction。从 0.9.32 起，仅设置 API key 不会启用 LLM 功能；使用已有 OpenAI-compatible 接口时，还需显式设置 `AGENTMEMORY_LLM_PROVIDER=openai`。这不会更改 embedding provider、模型或维度。

agentmemory 当前只通过 `RERANK_ENABLED=true` 暴露一个可选的本地 rerank 步骤。这个 Compose stack 没有外部 reranker 模型配置点，所以不要把 `Qwen3-Reranker-8B` 加到这里；除非上游 agentmemory 增加明确支持的模型或配置变量。

## 高级配置

`.env.example` 同时作为本 Compose stack 的配置索引：常用项保持未注释，高级调优项默认注释，需要时再取消注释并填写。`docker-compose.yml` 直接使用官方变量名，并通过 `${VAR:-default}` 保留本地默认值能力；复制 `.env.example` 为 `.env` 后，Compose 会自动读取 `.env` 并覆盖这些默认值。

搜索和上下文注入相关变量包括 `BM25_WEIGHT`、`VECTOR_WEIGHT`、`AGENTMEMORY_GRAPH_WEIGHT`、`TOKEN_BUDGET`、`MAX_OBS_PER_SESSION`、`SUMMARIZE_CHUNK_SIZE` 和 `SUMMARIZE_CHUNK_CONCURRENCY`。这些变量会直接影响 recall 排名、context 注入大小、单会话观测上限和 summarize 分块行为，除非有明确问题，否则优先使用上游默认值。

行为开关包括 `AGENTMEMORY_AUTO_COMPRESS`、`AGENTMEMORY_INJECT_CONTEXT`、`CONSOLIDATION_ENABLED`、`CONSOLIDATION_DECAY_DAYS`、`GRAPH_EXTRACTION_ENABLED`、`GRAPH_EXTRACTION_BATCH_SIZE`、`AGENTMEMORY_LLM_NOTHINK`、`AGENTMEMORY_REFLECT`、`AGENTMEMORY_DROP_STALE_INDEX` 和 `AGENTMEMORY_IMAGE_EMBEDDINGS`。

命令行和运行时变量要区分服务容器和 agent 进程：`AGENTMEMORY_DATA_DIR`、`AGENTMEMORY_EXPORT_ROOT`、`SNAPSHOT_ENABLED`、`SNAPSHOT_DIR`、`SNAPSHOT_INTERVAL`、`TEAM_MODE`、`TEAM_ID`、`USER_ID` 属于服务容器运行配置；`AGENTMEMORY_URL`、`AGENTMEMORY_DEBUG`、`AGENTMEMORY_FORCE_PROXY`、`AGENTMEMORY_PROBE_TIMEOUT_MS`、`STANDALONE_MCP`、`STANDALONE_PERSIST_PATH` 主要给本机 CLI/MCP shim 或 agent 进程使用，只在本 README 说明，不放进服务容器的 `.env.example`。
