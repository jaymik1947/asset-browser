# 素材浏览器 · Asset Browser

一个 Windows 上的**本地素材浏览器**。给设计师用的：不用等缩略图、不用装臃肿的 DAM，打开就扫，几万个文件也不卡。

Tauri 2 + Rust 后端 + React 前端。**免安装版 15 MB，内存占用约 25 MB**（对比 Electron 同功能约 190 MB / 150 MB）。

[![build](https://github.com/jaymik1947/asset-browser/actions/workflows/build.yml/badge.svg)](https://github.com/jaymik1947/asset-browser/actions/workflows/build.yml)
[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](https://github.com/the-shop/mitnc/blob/v1.1/LICENSE)

<p align="center">
  <img src="docs/screenshots/main.png" width="880" alt="主界面">
</p>

## 它解决什么问题

资源管理器看 PSD、AI、RAW 只有图标；专业素材管理软件动辄几百兆、要导入素材库、要等索引。

这个工具的做法很简单：**直接读文件夹，按需解码缩略图，解完写进本地缓存**。不导入、不改你的文件、不联网。

## 功能

**浏览**
- 文件夹树 + 收藏夹（多根目录并行，可拖文件夹或**快捷方式**进来）
- 虚拟滚动，1.2 万个文件稳定 60fps
- 双击用系统程序打开；空格预览；方向键导航；鼠标侧键前进/后退
- 面包屑每一级可点，后退/前进保留完整层级
- 「含子目录」只对当前文件夹生效，切到别的文件夹自动关闭
- **苹果相册式时间线视图**：支持 `全部 / 月 / 年` 切换，左侧可拖动年份/月份时间轴（按年分隔防重叠、顶部年份快捷跳转），`Ctrl + 滚轮` 8 档基于鼠标位置扩散重排的 60fps FLIP 无缝缩放

**缩略图**
- JPEG 走 IDCT 缩放解码（只解到目标尺寸，不解全图）
- **PSD 双通道**：优先读内嵌缩略图（3ms）；没有就解合成图（RLE / raw，支持 RGB / CMYK / 灰度，30–70ms）
- 支持 jpg / jpeg / png / webp / bmp / gif / tif / tiff / psd / psb
- 内存 LRU + SQLite 磁盘缓存（WAL），缓存命中约 3ms

**筛选与排序**
- 后缀筛选（带数量统计，跟随其它筛选条件联动）
- 搜索：全部 / 只看文件名 / 只看文件夹名
- 按修改时间区间筛选（含今天 / 近 7 天 / 近 30 天 / 今年快捷选项）
- 隐藏不想看到的后缀，支持 `*` `?` 通配符：`c4d@*` 一次隐藏所有带日期后缀的自动备份文件
- 排序：默认按修改时间倒序，可切名称 / 大小 / 类型，升降序

**批量与设置**
- 设置面板：左侧分类导航（浏览 / 缓存 / 系统），右侧分组详情页；所有更改即时生效
- 预生成缓存：勾选收藏夹，1–16 并发，可暂停/继续/停止，实时显示速率与剩余时间；覆盖索引内存跳过已缓存文件、独立线程批量事务写库、PSD 流式定位与 1036 直通、SIMD 缩放及后台低优先级调度（实测 1.2 万个文件约 97 秒，v0.3 冷生成再提速 1.5×、温跳过提速 3.2×）
- 自动更新缓存：定时检查收藏夹，新增或改动过的自动补图
- 字号 70%–160% 可调、缩略图三档大小（面板本身不跟着缩放，避免调字号时滑块跳动）
- 缓存目录、缓存上限都可改（滑条最大 20 GB，勾「自定义」可输入到 1 TB）；超过上限 90% 由后台分批清理最久未看的缩略图，不阻塞浏览
- 关闭窗口最小化到系统托盘
- 单实例：重复双击图标不会开第二个窗口，而是把后台/托盘里的已有窗口叫回前台；拖着文件夹再次启动时直接在该窗口打开这个文件夹
- 右键「在 Photoshop 中打开」，找不到可手动指定 Photoshop.exe

<p align="center">
  <img src="docs/screenshots/settings.png" width="720" alt="设置面板">
</p>

## 下载

到 [Releases](https://github.com/jaymik1947/asset-browser/releases) 下载：

| 文件 | 说明 |
| --- | --- |
| `AssetBrowser_0.3.0_x64-setup.exe` | 安装版，装进系统并创建开始菜单 / 桌面快捷方式（3.7 MB）**← 推荐** |
| `AssetBrowser-0.3.0-portable.exe` | 单文件绿色版，双击即用，不写注册表（15 MB） |

需要 **WebView2 运行时**（Win11 自带；Win10 一般也自带，缺失时系统会提示安装）。

> 介绍页：https://jaymik1947.github.io/asset-browser/

## 从源码构建

环境要求：Windows 10/11、Node 20+、Rust stable（含 MSVC 工具链）、WebView2。

```bat
npm install
npm run tauri build
```

产物在 `src-tauri\target\release\`：

- `asset-browser.exe` —— 免安装版
- `bundle\nsis\*.exe` —— 安装包

开发模式：

```bat
npm run tauri dev
```

> 改完前端必须重新跑 `tauri build`（或 `tauri dev`）才生效——`dist/` 是在编译时**嵌入 exe** 的，不是运行时读取。这条踩过坑，见 [AGENTS.md](AGENTS.md)。

## 技术结构

```
src/                     React 前端
  components/Grid.tsx    虚拟滚动 + 缩略图队列（优先级/剪枝在这里）
  components/Settings.tsx 设置面板
  lib/thumb.ts           前端缩略图缓存与并发调度
src-tauri/src/           Rust 后端
  commands.rs            IPC 命令、路径打开、Photoshop 启动
  thumb.rs               图片/PSD 解码（含合成图 RLE 解压）
  cache.rs               SQLite 缓存 + 内存层 + LRU 淘汰
  prewarm.rs             批量预生成 / 定时刷新
```

关键数据流：前端按可见范围给每个格子发 `get_thumb(path, 400)` → Rust 查缓存（内存 → SQLite）→ 未命中则解码 → 写回缓存 → 返回 JPEG dataURL。前端只保留最近 2500 条。

## 已知限制

- **仅 Windows**（用了 Win32 API 做托盘、快捷方式解析、系统代码页转换）
- `.ai` / `.indd` / `.c4d` / `.max` 这类格式没有解码器，显示为灰色徽标
- 没有内嵌缩略图、且合成图为空白的 PSD，只能显示灰徽标（是文件本身的问题）
- 不做文字识别（OCR），搜索只匹配文件名和文件夹名

## 参与开发

欢迎 PR。改代码前先看 [AGENTS.md](AGENTS.md)：里面有模块职责、常见坑（比如 `PIPELINE_VER` 改了会让所有缓存失效）、以及测试方式。

## License

[MIT + No Capture License (MITNC-1.1)](LICENSE)（源码公开，非 OSI 开源）

个人、公司、商业项目均可免费使用、修改、分发、出售；仅排除用公开数据训练通用 AI 模型、却限制公众研究或对前沿模型做 VIP 门控的 AI 实验室。完整条款以 [LICENSE](LICENSE) 为准，许可证原文见 [the-shop/mitnc](https://github.com/the-shop/mitnc)。
