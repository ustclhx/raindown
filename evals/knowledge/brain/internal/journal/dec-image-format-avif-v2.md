---
type: decision
title: 内容站文章配图采用 AVIF + WebP 双格式并压至 180KB 内
summary: 网页配图默认下发 AVIF、旧浏览器回退 WebP，单张正文图上限由 450KB 降至 180KB，JPEG 仅保留给 RSS
workspace: ws/journal
sources:
  - task:T-2026-288
  - 用户确认（2026-08-18）
verified_on: 2026-10-28
status: approved
decided_on: 2026-08-18
expected_outcome: 器物长文平均单页图片流量下降 55%，移动网络 LCP 稳定在 1.8 秒以内
aliases:
  - 内容站图片用什么格式
  - 文章配图大小限制
  - 茶志 AVIF 转码标准
---
柏舟茶志每篇窑口长文平均带 14–22 张高清釉面微距图，原 WebP + JPEG 方案（[[internal/journal/dec-image-format-webp-v1]]）在弱网手机端单页加载流量常超 6MB。2026-08 起切换为新标准：

- **网页输出**：`<picture>` 优先提供 **AVIF**（质量参数 62），其次回退 **WebP**（质量 78）；不再向常规网页浏览器输出 JPEG。
- **体积上限**：正文插图单张 AVIF 不超过 **180KB**（宽 ≤ 1600px），文章首屏封面不超过 **220KB**（已同步写成规范 [[norms/journal-image-size-cap]]）。
- **RSS 例外**：仅 `/rss.xml` 与 `/atom.xml` 额外保留 1200px JPEG，避免旧阅读器裂图。

批处理脚本操作见 [[skills/journal-media-optimize]]。
