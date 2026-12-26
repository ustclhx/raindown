---
type: resource
resource_kind: service
title: OldPay v1 支付网关（已下线）
summary: 商店早期使用的旧版支付网关，结算周期 T+3、费率 0.8%，已于 2026-09 全面停用
workspace: ws/shop
sources:
  - https://oldpay.legacy-gateway.example/docs/v1
  - 用户确认（2026-03-15）
verified_on: 2026-03-15
superseded_by: internal/shop/res-svc-kestrel-pay
endpoint: https://api.oldpay.legacy-gateway.example/v1
settlement: T+3
aliases:
  - 老支付渠道
  - OldPay 网关配置
---
OldPay v1 是商店上线初期接入的支付接口，手续费 0.8%，资金 T+3 清算，只支持 MD5 签名且不支持幂等键，多次在高峰期出现回调延迟超 20 分钟导致客户误以为没付成功。

该网关已于 2026-09-25 彻底关闭新单与退款接口，所有收单、退款与每日对账均已迁至 [[internal/shop/res-svc-kestrel-pay]]。如查 2026-08 之前的历史账单，请查只读归档表 `legacy_oldpay_txns`。
