---
type: resource
resource_kind: other
title: 内容站 RSS 与 Atom 订阅源输出规范
summary: /rss.xml 与 /atom.xml 输出最近 30 篇公开长文全文与付费专栏试读段，图片自动回退为 JPEG
workspace: ws/journal
sources:
  - https://journal.bozhou-tea.example/rss.xml
  - 用户确认（2026-03-29）
verified_on: 2026-03-29
aliases:
  - 茶志 RSS 地址和规则
  - RSS 为什么不用 AVIF 图
---
柏舟茶志保持对 RSS 阅读器友好，提供 `https://journal.bozhou-tea.example/rss.xml` 与 `/atom.xml` 两个订阅源：

1. **输出范围**：包含最近 **30 篇**文章；免费长文给完整正文，付费专栏只输出前 3 段试读并附带"前往网页阅读全文"链接。
2. **图片回退**：不少老牌桌面 RSS 阅读器不支持 AVIF，构建脚本在生成 Feed XML 时自动把正文 `<picture>` 替换为 1200px 的 `.jpg` 地址（这就是 [[skills/journal-media-optimize]] 额外留一张 JPEG 的原因）。
3. **缓存与抓取**：Feed 响应带 `ETag` 与 `Cache-Control: public, max-age=1800`，高频抓源限流见 [[internal/journal/note-crawler-rate-limit]]。
