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

**像素工坊**是面向 Minecraft Java 版资源包的本地纹理工作台。你可以绘制像素纹理、编辑动画、预览方块模型，并把作品整理成资源包。

- 默认无需账号或云服务，网页可直接使用。
- 工作区与作品保存在本机，可导出备份或打包成资源包。
- 支持本地运行，适合个人创作和局域网调试。

当前版本 **v1.1.2**<br>
本地启动用 `python serve.py`，然后打开 <http://127.0.0.1:8766/>。

## 开始使用

- **Windows**：从 [GitHub Releases](https://github.com/lyingice/ClastarStudio/releases) 下载 x64 安装包。便携 ZIP 也可使用，完整解压后运行 `clastar-studio.exe`，保留同目录的 `dist`。
- **浏览器与手机**：打开 [在线工作台](https://lyingice.github.io/ClastarStudio/)。安卓也可使用发行页的 WebView 调试版 APK，它加载同一个在线工作台。
- **本地网页**：在源码目录或解压后的网页发行包中运行 `python serve.py`，然后打开 <http://127.0.0.1:8766/>。需要 Python 3.9 或更新版本，前端无需构建。

## 可以做什么

- **绘制纹理和动画**：同一套画布支持像素画笔、选区、图层、色卡和参考图。多帧文档显示时间轴，可调整顺序与逐帧时长，导入或导出 PNG、`.png.mcmeta` 和动画 ZIP。亮度、对比度及色相调整提供实时前后预览。
- **整理和复用作品**：使用工作区、分类、搜索和素材库管理纹理。可导入资源包 ZIP，保留纹理路径和动画元数据，也可选中作品批量导出资源包。
- **预览和换色**：在方块、实体与复合纹理编辑器中检查材质，使用一键换色与变种工坊批量生成配色。模型库可以配合 Blockbench 桥接扩展使用。
- **按需安装扩展**：在「设置 → 扩展中心」安装 MC 方块素材库、机械动力方块扩展或 GIF 导出。方块库可以直接读取客户端 JAR 或资源包。机械动力扩展支持检查模型分支、拼接摆放、编辑分支纹理及导出结构。

## 本地数据和素材

工作区保存在当前浏览器或桌面应用的站点存储中。换设备、浏览器或启动地址前，建议在设置中导出备份。资源包 ZIP 适合交付作品，JSON 备份适合迁移工作区。

在源码版中，可把 Minecraft 客户端 JAR 或 Create 模组 JAR 放进 `local/inbox/`，运行 `python tools/prepare_local_assets.py` 生成本地素材目录。游戏素材由使用者自行提供。AI 助手是可选功能，配置后才会调用所选服务。

## 开发与贡献

```bash
python tools/check_repo.py
node tools/test_smoke.mjs
```

参见 [桌面构建](desktop/README.md)、[项目架构](docs/ARCHITECTURE.md) 和 [贡献指南](CONTRIBUTING.md)。反馈渲染问题时请附 Minecraft 或模组版本、资源包和复现步骤。

项目代码采用 [MIT License](LICENSE)。Minecraft 与 Create 的相关权利归各自权利人所有。详见 [第三方声明](THIRD_PARTY_NOTICES.md)。
