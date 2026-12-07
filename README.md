<p align="center">
  <img src="icon-192.png" width="96" height="96" alt="像素工坊图标">
</p>

<h1 align="center">像素工坊 · PIXEL WORKSHOP</h1>

<p align="center">把 Minecraft 纹理的创作、整理、预览与资源包交付，收进一个本地工作台。</p>

<p align="center">
  <a href="https://github.com/lyingice/ClastarStudio/releases"><img alt="Version" src="https://img.shields.io/github/v/release/lyingice/ClastarStudio?display_name=tag&sort=semver"></a>
  <a href="https://github.com/lyingice/ClastarStudio/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/lyingice/ClastarStudio/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-4c9a2a"></a>
</p>

**像素工坊**是面向 Minecraft Java 版模组和资源包的本地美术工作站。你可以绘制像素纹理、编辑动画、预览方块模型，也可以打开开发中的模组，管理并应用工程纹理。

- 默认无需账号或云服务，网页可直接使用。
- 工作区与作品保存在本机，可导出备份或打包成资源包。
- 支持本地运行，适合个人创作和局域网调试。

当前版本 **v1.1.5**<br>
本地启动用 `python serve.py`，然后打开 <http://127.0.0.1:8766/>。

## 开始使用

- **Windows**：从 [GitHub Releases](https://github.com/lyingice/ClastarStudio/releases) 下载 x64 安装包。便携 ZIP 也可使用，完整解压后运行 `clastar-studio.exe`，保留同目录的 `dist`。
- **浏览器与手机**：打开 [在线工作台](https://lyingice.github.io/ClastarStudio/)。安卓也可使用发行页的 WebView 调试版 APK，它加载同一个在线工作台。
- **本地网页**：在源码目录或解压后的网页发行包中运行 `python serve.py`，然后打开 <http://127.0.0.1:8766/>。需要 Python 3.9 或更新版本，前端无需构建。

## 可以做什么

- **绘制纹理和动画**：同一套画布支持像素画笔、选区、图层、色卡和参考图。多帧文档显示时间轴，可调整顺序与逐帧时长，导入或导出 PNG、`.png.mcmeta` 和动画 ZIP。亮度、对比度及色相调整提供实时前后预览。
- **整理和复用作品**：使用工作区、分类、搜索和素材库管理纹理。可导入资源包 ZIP，保留纹理路径和动画元数据，也可选中作品批量导出资源包。
- **预览和换色**：在方块、实体与复合纹理编辑器中检查材质，使用画布内的「置换」做当前图层 / 选区换色，变种工坊负责批量配色。模型库可以配合 Blockbench 桥接扩展使用。
- **按需安装扩展**：在「设置 → 扩展中心」安装 MC 方块素材库、机械动力方块扩展或 GIF 导出。方块库可以直接读取客户端 JAR 或资源包。机械动力扩展支持检查模型分支、拼接摆放、编辑分支纹理及导出结构。

## 给封面物品加白边

在 **设置 → 扩展中心** 安装 **封面描边**，再从左侧「工具」打开。导入一张透明物品 PNG，调节白边粗细和边角，点 **导出透明贴纸** 后可放进 PS 或画世界 Pro。也可以导入 PNG / JPEG 底图、调整居中物品的大小，再点 **导出完整封面**，输出尺寸沿用底图。图片在本机处理。

## 打开正在开发的模组

1. 点左侧 **模组工作区 → 关联模组**，选择直接包含 `assets` 的资源根，例如 `src/main/resources` 或多加载器工程的 `shared/resources`，不是 Git 仓库根目录。
2. 搜索纹理 ID 或相对路径，选中已有 PNG 后打开画布。也可为选中的纹理从创作工作区选一张稿；原稿不移动，图层会随可编辑稿件保留。
3. **保存草稿**（`Ctrl+S`）只更新像素工坊本地数据。Windows 桌面版可再选 **应用到模组**，比较磁盘原图、草稿和 PNG / `.png.mcmeta` 目标文件，确认后写回。如果磁盘有外部变化，先比较并确认新的磁盘基线，再重新应用。
4. 回游戏验证效果。有些开发配置从构建副本加载资源，需先重新处理资源或重启开发客户端，再用 `F3+T` 重载；像素工坊不会代跑 Gradle。

首页的 **继续编辑** 会记住每个模组最后打开的纹理，**待处理** 可直达草稿或对比。首页不主动扫描目录；只有实际核对过基线才显示磁盘变化或路径丢失。

首版只关联已存在的纹理，不自动改名、删除文件、重写模型引用或扫描依赖。生成或构建目录只读。支持本地目录选择的浏览器可以只读扫描、编辑并保存草稿，不提供工程写回。

## 让外部 Agent 生成纹理配色候选

适用于同一台电脑上的 MCP 客户端（如 ZCode）和像素工坊桌面版或本地网页。MCP 客户端需要运行源码中的 Python 脚本，工坊不需要另配模型或 API Key。

1. 在工坊右侧快捷栏或设置打开 **外部 Agent / MCP**，点击 **复制配对配置**。将配置添加到 MCP 客户端；把 `args` 中的 `tools/clastar_mcp.py` 换成源码中该脚本的绝对路径，再启动或重启 MCP 服务。如果端口被占用，换一个空闲端口，并让配置与工坊填写的端口一致。
2. 在同一个工坊窗口点 **配对当前窗口**，然后打开要改色的纹理画布并保持它处于活动状态。也可以从模组工作区打开原图或草稿画布。密钥只应保存在本机客户端配置中；工坊不保存，刷新后需重新配对。
3. 对 Agent 说：「读取像素工坊当前纹理，给它做两套配色，保留透明度、帧布局和播放节奏。」工具 `clastar_get_texture_context` 提供尺寸、帧和代表色，不返回 PNG；`clastar_preview_texture_variants` 用颜色映射在本地产生候选。
4. 从右侧快捷栏或画布右下角打开 **配色候选**，并排对照原稿和候选。满意后打开临时画布，检查完整动画。结果是合成后的独立纹理，不改原图、不覆盖当前图层、不写回模组。只有手动 **保存为新卡片** 才会入库，未保存候选不会跨重启恢复。可随时从标题栏的 **纹理共享中** 断开配对。

DSH 资产索引仍可用。旧素材复制工具只在明确配置 `CLASTAR_EXPORT_DIR` 后才能复制到专用导出目录，不能覆盖已有文件，也不能用作模组工程写回。内置聊天仍可在 **设置 → 工具与扩展** 启用；已配置的用户保留其入口和设置。

## 本地数据和素材

工作区保存在当前浏览器或桌面应用的站点存储中。换设备、浏览器或启动地址前，建议在设置中导出创作工作区备份。资源包 ZIP 适合交付作品，JSON 备份适合迁移创作工作区。模组绑定和图层草稿另存在本机 IndexedDB，暂不包含在该 JSON 备份中；清除站点数据前请在画布中导出需要保留的作品。

在普通素材库中可直接导入 JAR / ZIP。转换会保留符合导入规则的 PNG 原尺寸及配套的 `.png.mcmeta`。可以保留多个包，并在确认后移除指定包。MC 方块素材库和机械动力方块扩展重新打开时，会恢复各自最近一次成功载入且已保存的本地包。

桌面版把转换后的包保存在应用数据目录的 `local/imports/`，单包上限 128 MiB，总量上限 2 GiB。网页版使用 IndexedDB，总量上限 512 MiB，按站点和浏览器配置档隔离。转换全程在本地进行，不上传素材，不保存或运行 Java 类，也不修改原 JAR 或工程。首页的资源包 ZIP 导入和模型集沿用各自现有的持久化方式。

旧版仓库素材工具仍可使用。在源码版中，可把 Minecraft 客户端 JAR 或 Create 模组 JAR 放进 `local/inbox/`，运行 `python tools/prepare_local_assets.py` 生成本地素材目录。游戏素材由使用者自行提供。AI 助手是可选功能，配置后才会调用所选服务。

## 开发与贡献

```bash
python tools/check_repo.py
node tools/test_smoke.mjs
```

参见 [桌面构建](desktop/README.md)、[项目架构](docs/ARCHITECTURE.md) 和 [贡献指南](CONTRIBUTING.md)。反馈渲染问题时请附 Minecraft 或模组版本、资源包和复现步骤。

项目代码采用 [MIT License](LICENSE)。Minecraft 与 Create 的相关权利归各自权利人所有。详见 [第三方声明](THIRD_PARTY_NOTICES.md)。
