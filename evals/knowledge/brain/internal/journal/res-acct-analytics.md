---
type: resource
resource_kind: account
title: 内容站无 Cookie 访问统计账号 analytics.bozhou-tea.example
summary: 自托管轻量化访问统计服务，记录文章阅读量、滚动完成率、搜索词与商店引流转化
workspace: ws/journal
sources:
  - https://analytics.bozhou-tea.example/sites/journal
  - 用户确认（2026-06-21）
verified_on: 2026-06-21
url: https://analytics.bozhou-tea.example
---
柏舟茶志不挂第三方广告追踪脚本，使用自托管的无 Cookie 统计服务 `analytics.bozhou-tea.example`（前端脚本 gzip 后 2.1KB）。

- **追踪事件**：除 PV/UV 和来源 Referer 外，额外上报 4 个自定义事件：`scroll_50`、`scroll_90`（判断长文完读率）、`shop_outbound_click`（文末跳转商店商品卡点击）和 `paywall_cta_click`。
- **数据留存**：原始聚合明细保留 24 个月；每月 2 号自动拉取数据生成月报（见 [[internal/journal/note-monthly-readership-export]]）。
- **接口凭据**：只读导出 Token 放在 `secret://journal/analytics-ro-token`。
