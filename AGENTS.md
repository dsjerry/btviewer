# AGENTS.md

BTViewer：Electron + React 多协议下载器（aria2c 负责 BT/直链，yt-dlp 负责视频站点）。

## 验证命令

```bash
npm run typecheck  # tsc 类型检查
npm run lint       # eslint
npm test           # vitest（纯函数单测）
```

提交前根据改动范围选择验证：逻辑/类型改动至少跑 `npm run typecheck` 与 `npm test`；仅 CSS/样式调整通常不需要 typecheck 或单元测试，优先在应用/浏览器中检查实际效果，只有涉及构建管线或需验证 CSS 兼容性时再跑 build。改到 `electron/` 或 `src/services/ipc.ts` 的 IPC 时，需同步更新 `electron/preload.ts` 与 `src/services/ipc.ts` 的类型。

## 结构约定

- `electron/`：主进程；`src/`：renderer，仅通过 preload 暴露的 IPC 通信。入口 `electron/main.ts` 与 `electron/preload.ts` 留在根，其余按域分目录：
  - `engine/`：aria2 任务编排与协议分流（torrent-engine 及其配套：分片优先、tracker 合并、文件选择、状态映射等）
  - `stream/`：流服务与媒体处理（stream-server、Range、兼容转码、3D 探测、封面、HLS 清单重写、进度条雪碧图）
  - `browse/`：内嵌浏览与媒体嗅探（browse-view、media-sniffer、bookmarks）
  - `ytdlp/`：yt-dlp 外挂（探测/下载纯函数、安装器）
  - `stores/`：持久化域（settings、progress、thumbnails、本地媒体库、合集、评分、任务历史、人物等）
  - `subtitles/`：在线字幕 provider（OpenSubtitles）、搜索词清洗/排序、磁盘缓存与下载编排
  - `infra/`：应用支撑（logger、diagnostics、update-check、clipboard-watch、post-action、launch-inputs、ai-models）
- `electron/ytdlp/ytdlp-engine.ts`：yt-dlp 探测/下载的纯函数（进度与元信息解析、二进制/JS 运行时探测、格式选择）——可单测的部分尽量放这里。
- `electron/engine/torrent-engine.ts`：任务编排、协议分流与降级序列（BT / 直链 / 视频站点）。

## 图标资源

- `resources/霓虹绿媒体下载播放器图标.png` 是图标唯一母版，保留原图不直接修改；运行 `node scripts/generate-icons.mjs` 同步生成 PNG、ICO、ICNS 及 `logo.svg`。`logo.svg` 是嵌入原始 PNG 的封装，不是矢量重绘。
- 生成流程使用已有 `@resvg/resvg-js`，根据 alpha > 8 的主体边界规整透明留白，图案最长边占画布约 95%（留白过大会在 Finder/DMG 里像一圈白边）；界面通过 `src/components/AppIcon.tsx` 引用生成的 `resources/icon.png`。
- DMG 安装窗口背景由 `scripts/generate-dmg-background.mjs` 生成到 `resources/dmg/background.png`（Retina `@2x` 同目录自动取用；中文用系统 PingFang，品牌字用仓库内置字体）；窗口尺寸与图标落点在 `electron-builder.yml` 的 `dmg` 段。
- `tests/icons.test.ts` 校验原图嵌入、各平台资源一致性、macOS 1024px 及透明边距；无需加载系统字体。

## YouTube 解析要点（易踩坑）

- yt-dlp 2025+ 解 YouTube `n` 签名挑战需要外部 JS 运行时，通过 `--js-runtimes` 传入；版本门槛 deno≥2.3、node≥22（bun 已废弃）；缺失时带 Cookies 会报 `n challenge solving failed`（Video unavailable / 只能 360p）。
- **Electron 内嵌的 Node 不可用**：它不是独立的 `node` 可执行文件（需 `ELECTRON_RUN_AS_NODE=1`，而 yt-dlp 自行 spawn 不会设），且 Electron 33 内嵌 Node 20 低于门槛，yt-dlp 会判为 `node-20.18.3 (unsupported)`。必须用外部 deno/node/bun。
- 带 Cookies 时用 `--extractor-args youtube:player_client=web_embedded,web_safari`：web_embedded 可给到 4K（vp9/av01），不可用时自动回退 web_safari（最高 1080p HLS）。默认客户端在登录会话下只返回 360p。
- Chrome/Edge 127+ 的 cookies 因 app-bound 加密常报 `Failed to decrypt with DPAPI`；推荐 Firefox。
- 下载格式优选「同容器」组合（`bv*[ext=mp4]+ba[ext=m4a]/bv*[ext=webm]+ba[ext=webm]/bv*+ba/b`）。**不要强制 avc1**：h264 在 YouTube 最高只有 1080p，会丢掉 4K；也不强制 `--merge-output-format`，让同容器自然产出 mp4/webm（Chromium 均可播）。
