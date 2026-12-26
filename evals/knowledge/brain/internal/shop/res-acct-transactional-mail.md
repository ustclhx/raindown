---
type: resource
resource_kind: account
title: 商店交易邮件发信账号 orders@bozhou-tea.example
summary: 专发订单确认、电子发票与退款回执的交易邮件独立域账号，与茶志周刊发信彻底隔离
workspace: ws/shop
sources:
  - https://mail.postmark-mock.example/streams/bozhou-orders
  - 用户确认（2026-10-02）
verified_on: 2026-10-02
sender: orders@bozhou-tea.example
return_path: bounce.orders.bozhou-tea.example
aliases:
  - 商店订单发信邮箱
  - 交易邮件 SMTP 账号
  - orders 发信配置
---
商店交易类邮件使用独立发信通道 `orders@bozhou-tea.example`（DKIM 选择器 `s2026shop`，独立发信 IP 池），只发送订单确认、发货单号、电子发票和退款完成回执。

**与内容站周刊严格隔离**：2026 年初曾把茶志周刊和订单确认共用同一发信域，导致退订投诉拉低信誉、订单确认信掉进垃圾箱（事故见 [[internal/journal/note-newsletter-deliverability]]）。现已严禁任何营销或通讯邮件走 `orders@bozhou-tea.example`。发信令牌见 `secret://shop/postmark-orders-token`。
