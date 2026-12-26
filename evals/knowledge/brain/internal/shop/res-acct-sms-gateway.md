---
type: resource
resource_kind: account
title: 商店短信登录与发货通知通道账号
summary: 承接商店手机号登录验证码与出库物流提醒的短信通道，含已报备签名、频控与余额告警
workspace: ws/shop
sources:
  - https://sms.cloud-carrier.example/console/bozhou-shop
  - 用户确认（2026-06-18）
verified_on: 2026-06-18
provider: cloud-carrier.example
signature: "【柏舟茶器】"
---
商店短信通道仅用于两类触发消息：登录验证码（模板 `SMS_LOGIN_01`）和出库发货通知（模板 `SMS_SHIP_02`），禁止用于群发营销推广（避免主通道被运营商限流）。

- **发送频控**：同一手机号 60 秒内最多发 1 条验证码，每日上限 8 条；超过上限返回 `429 sms_daily_limit`。
- **余额与通道监控**：余额低于 5,000 条自动给运维组发邮件提醒充值，当前单价 0.042 元/条。
- **凭据**：AccessKey 存在 `secret://shop/sms-carrier-cred`，每半年随轮换计划更新（见 [[internal/secret-rotation-schedule]]）。
