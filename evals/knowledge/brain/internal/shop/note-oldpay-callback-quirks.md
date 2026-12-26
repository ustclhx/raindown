---
type: note
title: OldPay v1 回调字段排序与 MD5 验签备忘（已废止）
summary: 旧版支付通道要求按 ASCII 键名拼接查询串再加盐算 MD5，现 OldPay 已下线，不再使用
workspace: ws/shop
sources:
  - https://oldpay.legacy-gateway.example/docs/v1/notify
verified_on: 2026-02-18
superseded_by: internal/shop/note-payment-webhook-signature
aliases:
  - OldPay 回调 MD5 签名
  - 老支付回调验签方法
---
OldPay v1 的异步通知采用 `application/x-www-form-urlencoded`，验签时需去掉 `sign` 字段、过滤空值、按参数名 ASCII 升序拼成 `k1=v1&k2=v2&key=<merchant_md5_key>` 后取大写 MD5，且收到通知必须返回纯文本 `SUCCESS` 否则每隔 5 分钟重发一次。

由于 OldPay v1 已于 2026-09 全面下线，请勿再使用 MD5 表单验签；现行 KestrelPay v2 的 HMAC-SHA256 原始包体验签规则见 [[internal/shop/note-payment-webhook-signature]]。
