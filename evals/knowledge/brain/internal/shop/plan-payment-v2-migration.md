---
type: plan
title: 支付网关迁至 KestrelPay v2 实施与收尾计划
summary: 2026 年 7–9 月按品类切流至 KestrelPay v2，完成 OldPay 历史退款窗口收口与回调下线
workspace: ws/shop
sources:
  - task:T-2026-289
  - https://pay.kestrel-pay.example/docs/v2-migration
  - 用户确认（2026-10-28）
verified_on: 2026-10-28
---
因为 OldPay v1 结算周期长达 T+3 且多次出现异步通知延迟超过 20 分钟，商店在 2026 Q3 全面迁往 [[internal/shop/res-svc-kestrel-pay]]，取代原计划的 30 天双通道各 50% 分流方案。

## 已完成阶段

- **2026-07-20**：先切茶叶配饰与低价品茗杯（约占日单量 25%），跑满 7 天对账无长短款。
- **2026-08-15**：切入全部主营茶器 SKU（含建盏、紫砂壶与礼盒），新建订单 100% 走 KestrelPay v2。
- **2026-09-25**：OldPay 历史 90 天内订单的原路退款窗口全部结束，关闭 OldPay 生产下单密钥，保留只读对账归档表 `legacy_oldpay_txns` 供年底审计。

## 遗留收尾项

- 2026-12-31 前完成财务全年 OldPay 手续费发票归档；
- 商店代码里残留的 `OLDPAY_WEBHOOK_PATH` 路由已在 10 月移除，后续排查支付回调一律按 [[internal/shop/note-payment-webhook-signature]] 执行。
