---
type: resource
resource_kind: service
title: 商店预发环境 staging-shop.bozhou-tea.example
summary: 与生产同构的预发测试环境，内置 KestrelPay 沙箱、模拟仓库与每周刷新的脱敏订单库
workspace: ws/shop
sources:
  - https://infra.bozhou-tea.example/envs/staging-shop
  - 用户确认（2026-09-25）
verified_on: 2026-09-25
url: https://staging-shop.bozhou-tea.example
---
`staging-shop.bozhou-tea.example` 仅对公司 VPN 开放，用于灰度前的功能验证、大促压测和运营改价模拟结算（见 [[norms/shop-price-change-audit]]）。

- **测试数据**：每周一凌晨 02:00 从生产脱敏快照刷新，所有手机号替换为 `1390000xxxx`，邮箱替换为 `@sink.bozhou-tea.example`，绝不向真实客户发短信或邮件。
- **假支付与模拟发货**：接入 KestrelPay 沙箱模式，金额尾数为 `.99` 的测试单会模拟支付失败，`.88` 模拟回调延迟 12 秒，方便回归超时重试逻辑。
- **注意**：预发库配置较小（2C4G），跑 300 QPS 压测前需先通知运维临时扩容 2 小时，压测完记得缩回节省成本。
