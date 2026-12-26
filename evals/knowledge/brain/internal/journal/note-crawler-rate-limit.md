---
type: note
title: 内容站 RSS 与 AI 爬虫限流规则
summary: 在 PineEdge WAF 上限制单 IP 访问文章与 RSS 源每分钟不超过 40 次，屏蔽未遵守 robots.txt 的批量抓取
workspace: ws/journal
sources:
  - https://cdn.pine-edge.example/console/waf/journal-rules
verified_on: 2026-10-14
aliases:
  - 内容站防爬虫规则
  - RSS 抓取限流阈值
  - 茶志 WAF 限频
---
2026 年夏季内容站原创长文和高清微距图被多家未经授权的抓取器按每秒几十次扫站，单周多花掉 1.8TB CDN 流量。目前在 [[internal/journal/res-svc-pine-cdn]] WAF 上维护三档限流规则：

- **常规文章与 RSS 源（`/articles/*`、`/rss.xml`、`/atom.xml`）**：单源 IP 每分钟上限 **40 次**，超限返回 `429 Too Many Requests` 并冷却 5 分钟；主流聚合阅读器（带 `If-None-Match` 且命中 304）不受影响。
- **搜索接口（`/api/search`）**：单 IP 每分钟上限 **20 次**，防批量遍历词库。
- **已知恶意抓取与训练爬虫**：在 `robots.txt` 明确 `Disallow: /` 的同时，WAF 按 UA 与 ASN 特征直接返回 `403`。

*注意：不要误拦 `/.well-known/acme-challenge/` 证书续签路径。本规则仅管内容站，商店结账限流看 [[internal/shop/dec-checkout-rate-limit]]。*
