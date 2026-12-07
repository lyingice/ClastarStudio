# Clastar Studio DSH 资产插件 (@local/dsh-clastar-assets)

为 DSH（DeepSeek Harness）提供 **像素工坊（Clastar Studio）** 资产索引侧边栏面板与 AI 工具，避免 AI 编写模组时幻觉资产路径或擅自重画贴图。

## 安装到 DSH

在命令行将本目录添加进目标 profile（例如 `desktop`），并在启动 DSH 前设置复制导出根：

```bash
export CLASTAR_EXPORT_DIR="D:/clastar-exports"
dsh plugin --profile desktop add "D:/0CreaterMods/Github/CLAstarStudio/integrations/dsh-plugin"
```

`CLASTAR_EXPORT_DIR` 必须是已存在的绝对目录（Windows PowerShell 可用 `$env:CLASTAR_EXPORT_DIR = "D:/clastar-exports"`）。也可在安装/启动时通过宿主配置 `exportDir` 提供（环境变量优先）；工具调用参数不能设置或修改导出根。安装后重启 DSH 即可生效。

## 复制授权与安全边界

`clastar_copy_asset_to_mod_dir` 采用“安装/启动时授权、调用时只能落在授权根内”的模型：

- 唯一授权来源是启动 DSH 时的 `CLASTAR_EXPORT_DIR`（或宿主配置 `exportDir`，仅启动时读取）；`target_dir` 只是根内目标，不能用于授权新目录。
- 未配置导出根、根不是绝对路径、根不存在/不是目录、根路径（含祖先目录）包含链接或重解析点时，复制一律拒绝。
- `target_dir` 必须是绝对路径，且真实路径位于导出根内（根本身或子目录）；路径中的符号链接、junction 和其他重解析点会被拒绝。
- 拒绝典型模组资源根路径，如 `src/main/resources`、`src/main/java`、`src/client/resources`、`src/client/java`、`src/test/resources`。
- 已存在文件永不覆盖：即使调用方传 `overwrite: true` 也会跳过，并在结果中返回 `overwriteIgnored: true` 与 `skipped: true, reason: "exists"`。
- 源文件只从快照 `files/` 下的相对路径重新解析，不信任索引中的 `absPath`；源链接/重解析点和越界路径会被拒绝。
- 旧版行为（任意 `target_dir`、默认覆盖）已不再可用；这是有意的兼容性变更。

## 使用流程

1. 在像素工坊中打开右侧快捷栏 **「DSH 资产索引」 -> 「同步到 DSH 索引」**（默认写入 `~/.clastar-studio/dsh-bridge/`，可用环境变量 `CLASTAR_DSH_BRIDGE_DIR` 覆盖）。
2. 在 DSH 右侧栏打开 **「像素工坊」** 标签页：
   - 浏览像素缩略图，按 `方块 / 物品 / 动画 / 盔甲 / 模型 / 机械动力` 筛选或按关键字搜索；
   - 机械动力扩展导入的方块族会归入「方块」，并带 `CREATE` 标记与 `create` 元数据（blockId / family / 槽位路径）；旧卡片缺少 family / blockId 时会从 blockstates 或首个纹理路径反推稳定 slug；
   - 共用同一组 Create `packPath` 的多个变体会额外写入 `cards/<refSlug>/...` 暂存，索引提供 `stagingDir` / `stagingPaths`，读取/复制时不会互相覆盖；
   - 侧栏缩略图优先使用像素工坊里的 3D / 自适应缩略图（索引中的 `thumbnail`），与工作区卡片保持一致；
   - 点击 **「插入」** 可把 `[clastar:<kind>:<namespace>:<slug>]` 句柄直接写入当前对话输入框；
   - 点击 **「复制」** 可复制完整引用句柄。
3. AI 对话中会自动拥有工具：
   - `clastar_list_assets`：列出已定稿资产与模型；
   - `clastar_get_asset`：读取精确磁盘路径、`mcmeta` / `bbmodel` 元数据与贴图预览；
   - `clastar_copy_asset_to_mod_dir`：只写入 `CLASTAR_EXPORT_DIR` 授权根内的绝对目录；已存在文件永不覆盖，失败时返回稳定错误码。
4. 聊天快捷命令：输入 `/clastar-assets` 可快速查看当前索引同步状态。
