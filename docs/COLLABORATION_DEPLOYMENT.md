# 像素工坊多人协作部署、联调与备份恢复指南

本文档配套 [COLLABORATION_ARCHITECTURE.md](COLLABORATION_ARCHITECTURE.md)，说明如何启动同源协作环境、配置 PC Agent MCP、排查常见故障以及执行数据库与对象存储的一致性备份恢复。

## 1. 本地同源快速联调（无 Docker）

适合开发机验收 Web / 手机局域网预览 / PC MCP 全链路：

```powershell
# 终端 1：启动协作服务（SQLite + 本地私有对象目录，开启本地开发登录）
$env:COLLAB_ALLOW_DEV_AUTH="1"
$env:COLLAB_SECURE_COOKIES="0"
$env:COLLAB_DATA_DIR=".collab-local"
$env:COLLAB_ALLOWED_ORIGINS="http://127.0.0.1:8766"
python -m services.collab.app.http_app

# 终端 2：启动同源静态工坊并反向代理 /api/collab/v1
$env:CLASTAR_COLLAB_UPSTREAM="http://127.0.0.1:8780"
python serve.py
```

打开 `http://127.0.0.1:8766/`，在左侧栏「团队协作」登录并创建工作区、在「Agent 授权」页生成令牌。随后在 PC 端配置 MCP 客户端与独立暂存根：

```powershell
python tools/clastar_collab_client.py configure `
  --instance-id <instanceId> `
  --base-url http://127.0.0.1:8766 `
  --token <one_time_token> `
  --allow-insecure-loopback

$env:CLASTAR_COLLAB_STAGE_DIR="D:\clastar-stage"
```

> 生产站点必须使用 HTTPS，不要传 `--allow-insecure-loopback`。`CLASTAR_COLLAB_STAGE_DIR` 必须是独立的已存在目录，严禁指向模组 `src/main/resources` 或资源包目录。

## 2. 团队自托管部署（Docker Compose + HTTPS）

`services/collab/docker-compose.yml` 包含 PostgreSQL 16、MinIO（私有 S3 兼容存储）、FastAPI/Uvicorn 协作服务与 Nginx 同源反向代理（将 `/api/collab/v1/` 转发给协作服务，其余路径提供像素工坊静态前端）。

1. 在 `services/collab/` 下准备环境变量（或在宿主机配置 `.env`）：
   - `POSTGRES_PASSWORD`、`MINIO_ROOT_USER`、`MINIO_ROOT_PASSWORD`
   - `COLLAB_ALLOWED_ORIGINS=https://studio.example.com`
   - `COLLAB_SECURE_COOKIES=1`、`COLLAB_ALLOW_DEV_AUTH=0`
   - `OIDC_ISSUER`、`OIDC_CLIENT_ID`、`OIDC_CLIENT_SECRET`、`OIDC_AUTH_ENDPOINT`、`OIDC_TOKEN_ENDPOINT`、`OIDC_USERINFO_ENDPOINT`、`OIDC_REDIRECT_URI`
2. 启动服务并在外层 Caddy / Nginx / 负载均衡器终止 HTTPS TLS：
   ```bash
   cd services/collab
   docker compose up -d --build
   ```
3. 首次启动在 MinIO 创建私有 Bucket（默认 `clastar-collab`，关闭匿名读取），并在数据库中核对 `instance_meta.instance_id`：
   ```bash
   curl -fsS https://studio.example.com/api/collab/v1/instance
   ```

## 3. 日志与常见故障排查

| 错误码 | 含义与排查方式 |
| --- | --- |
| `409 HEAD_CONFLICT` | 多人基于同一基线提交导致乐观锁冲突。客户端自动保留不可变冲突快照，可在「队列与冲突」选择「以最新基线重提」「另存为新卡片」或「导出备份」。 |
| `409 IDEMPOTENCY_KEY_REUSED` | 同一 `Idempotency-Key` 携带了不同清单参数，检查客户端是否误复用了旧操作键。 |
| `410 UPLOAD_EXPIRED` | 上传租约超过 24 小时。客户端会自动重取上传租约并沿用原 `Idempotency-Key` 重试。 |
| `410 CURSOR_EXPIRED` | 客户端事件游标落后于服务端保留窗口，客户端自动重拉工作区快照并保留本机草稿与队列。 |
| `410 RELEASE_WITHDRAWN` | 固定 `assetRef` 对应的历史发布已被撤回。请从卡片页复制新的有效发布引用。 |
| `ARTIFACT_DIGEST_MISMATCH` | MCP 下载字节与发布清单 SHA-256 不一致，暂存目录保留 `stage_error.json` 且不提交 `receipt.json`，排查代理/存储后重试即可恢复。 |
| `403 CSRF_INVALID` / `ORIGIN_MISMATCH` | 检查反向代理是否正确透传 `Host` 与 `Origin`，以及 `COLLAB_ALLOWED_ORIGINS` 是否包含当前站点 Origin。 |

## 4. 一致性备份与恢复演练

数据库 `instance_meta.instance_id`、`blobs` 元数据与 S3 私有桶对象必须作为同一套备份管理，域名变更或迁移时**必须保留原 `instanceId`**，避免已分发给团队与 Agent 的 `clastar://asset/{instanceId}/...` 引用失效。

### 备份步骤
1. 在备份窗口执行 PostgreSQL 一致性逻辑备份：
   ```bash
   docker compose exec -T postgres pg_dump -U clastar -Fc clastar_collab > backup/collab_db.dump
   ```
2. 紧接着同步私有对象桶（如 `mc mirror minio/clastar-collab backup/blobs/`）。由于已提交版本引用的对象按 SHA-256 不可变，后于数据库快照的对象不会破坏既有引用；清理未引用对象（Blob GC）应错开备份窗口执行。

### 恢复演练步骤
1. 在独立演练环境先恢复对象桶，再恢复 PostgreSQL：
   ```bash
   docker compose exec -T postgres pg_restore -U clastar -d clastar_collab --clean --if-exists < backup/collab_db.dump
   ```
2. 请求 `GET /api/collab/v1/instance` 核对 `instanceId` 与原实例一致。
3. 使用既有 Agent 令牌执行 `clastar_get_shared_asset` 与 `clastar_stage_shared_asset`，确认恢复后的 PNG 与 `.mcmeta` SHA-256 校验通过。

## 5. P1 后续演进规划（已预留接口与扩展点）

当前已完成架构文档第 8 节的 **0（契约与夹具）、1A（协作后端）、1B（独立 IndexedDB 与同步引擎）、1C（协作界面）、1D（PC Agent MCP 客户端）与 2（同源集成与端到端验收）**。后续 **P1（阶段 3）** 可在现有契约不变的前提下增量实施：

1. **Tauri 桌面版原生协作客户端**：在 `desktop/src/` 增加固定操作集合的 Rust HTTPS 命令，保持旧本机 origin 与 `pixelWorkshop_v1` 不变，使用系统浏览器完成 OIDC/设备授权码登录，凭据存系统凭据库，并支持从暂存 `receipt.json` 直接唤起现有模组磁盘指纹预检与人工应用。
2. **已有 Android 壳适配**：验证 WebView / Custom Tabs 登录回调、持久存储配额与后台冻结唤醒后的 `PWCollabSync.flushOutbox()` 推进。
3. **审阅增强与实时提醒**：增加 `GET /workspaces/{w}/stream` SSE 轻量通知（收到提醒仍按游标拉取 `events`）、审阅指派人字段以及服务端冲突分支记录。
