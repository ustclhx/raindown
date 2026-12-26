---
type: note
title: 商店结账成功率与交易链路告警阈值
summary: 结账接口 5 分钟 5xx 占比超 3%、连续 3 分钟有 5xx，或支付回调验签 401 与发货单延迟越线即触发值班告警
workspace: ws/shop
sources:
  - https://infra.bozhou-tea.example/alerts/shop-checkout
verified_on: 2026-11-03
aliases:
  - 商店告警阈值是多少
  - 下单失败率多少报 P1
  - 结账 5xx 告警线
---
商店核心交易链路的监控告警挂在监控面板 `shop-checkout-slo`，升级路径遵循 [[internal/oncall-escalation-guide]]：

| 指标 | P2 告警线 | P1 告警线（电话升级） |
|---|---|---|
| `/api/checkout` 5 分钟 5xx 占比 | > 1%（且请求数 ≥ 20） | > 3%（或连续 3 分钟有 5xx） |
| `/api/checkout` 耗时 P95 | > 450ms 持续 5 分钟 | > 1200ms 持续 3 分钟 |
| KestrelPay 支付回调验签 401 数 | 10 分钟内 ≥ 3 次 | 10 分钟内 ≥ 10 次 |
| 订单支付成功到生成 WMS 发货单延迟 | > 5 分钟 | > 15 分钟 |

注意：用户触发的 `429 checkout_rate_limited` 和 `409 OUT_OF_STOCK` 属于正常业务拦截，不计入 5xx 失败率，但 `429` 单分钟超过 200 次会发一条单独的风控提示。
