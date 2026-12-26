---
type: project
title: 柏舟茶器商店项目说明
summary: 线上自营茶具电商系统总览，覆盖建盏、紫砂壶与白瓷品茗杯的展示、库存锁单、支付结算与履约对接
workspace: ws/shop
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-shop/blob/main/README.md
  - 用户确认（2026-11-20）
verified_on: 2026-11-20
aliases:
  - 商店项目总览
  - 柏舟电商架构
  - shop 系统是干嘛的
---
线上茶具零售与窑口上新平台，日均 260 单，峰值 300 QPS。

## 资源

[域名](res-domain-primary.md)、[源码](res-repo-storefront.md)、[预发](res-svc-shop-staging.md)、[SKU](res-other-sku-coding-table.md)、[库](res-svc-postgres-orders.md)、[Redis](res-svc-redis-inventory.md)、[搜索](res-svc-shop-search.md)、[支付](res-svc-kestrel-pay.md)、[物流](res-svc-creek-express.md)、[仓储](res-svc-cedar-wms.md)、[短信](res-acct-sms-gateway.md)、[邮件](res-acct-transactional-mail.md)。

## 计划与决策

- 计划：[冬窑](plan-2026-q4-kiln-drop.md)、[支付迁移](plan-payment-v2-migration.md)、[归档](plan-cold-archive-orders.md)。
- 决策：[退货](dec-refund-window-v2.md)、[锁库存](dec-inventory-reserve-ttl-v2.md)、[包邮](dec-free-shipping-threshold-v2.md)、[叠加](dec-coupon-stacking-rule.md)、[限流](dec-checkout-rate-limit.md)、[登录](dec-sms-login-only.md)、[不分期](dec-buy-now-pay-later.md)、[直邮](dec-overseas-dhl-shipping.md)。
- 技能：[[skills/shop-reconcile-daily]]、[[skills/shop-flash-sale-prep]]。
