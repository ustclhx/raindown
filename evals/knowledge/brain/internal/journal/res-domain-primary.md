---
type: resource
resource_kind: domain
title: 内容站主域名 journal.bozhou-tea.example
summary: 柏舟茶志线上域名，经 PineEdge CDN 分发静态 HTML 与媒体文件，含 HSTS 与防盗链配置
workspace: ws/journal
sources:
  - https://dns.registrar-mock.example/zones/bozhou-tea.example
  - 用户确认（2026-11-15）
verified_on: 2026-11-15
domain: journal.bozhou-tea.example
cdn: PineEdge
aliases:
  - 茶志域名配置
  - journal 域名怎么解析的
---
`journal.bozhou-tea.example` CNAME 指向 [[internal/journal/res-svc-pine-cdn]] 分配的边缘加速域，媒体子域 `media.bozhou-tea.example` 同样走该 CDN 加速读取 `bozhou-journal-media` 存储桶。

- **路径规划**：`/articles/*`、`/columns/*` 为静态生成页面；`/api/search` 代理到 Meili 检索；`/api/paywall/check` 由边缘 worker 校验付费专栏凭证。
- **TLS 证书**：边缘由 PineEdge 自动托管续签，回源源站由 certbot 自动续签；两段均纳入 [[skills/tls-cert-renewal-check]] 每月巡检。
- **旧链接重定向**：早期 `/blog/*` 路径统一在边缘 301 跳转到 `/articles/*`，切勿删掉该条规则以免损坏外部书签和搜索引擎收录。
