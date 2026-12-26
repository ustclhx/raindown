---
type: decision
title: 商店前台仅保留手机号短信登录与微信授权
summary: 取消邮箱密码注册登录，统一使用手机号短信验证码与微信一键登录，降低撞库和忘记密码工单
workspace: ws/shop
sources:
  - task:T-2026-211
  - 用户确认（2026-06-10）
verified_on: 2026-09-12
status: approved
decided_on: 2026-06-10
expected_outcome: 账号登录类客服工单下降 60%，消除弱密码撞库风险
---
商店面向国内零售顾客，原邮箱密码登录使用率不足 3%，却贡献了 40% 的撞库告警和"找回密码收不到信"工单。决定统一前台身份认证方式：

- 仅保留 **手机号 + 6 位短信验证码**（5 分钟有效，走 [[internal/shop/res-acct-sms-gateway]]）与 **微信 OAuth 授权登录**（首次微信授权仍需绑定手机号以便物流签收通知）。
- 历史通过邮箱注册的老账号，首次登录时引导绑定手机号后自动合并订单记录。
- 登录态 Token 有效期 14 天，滑动续期；修改收货手机号需原手机号或客服人工核验。

*注：这是商店前台顾客登录方式；内容站作者后台用魔法链接 + Passkey（[[internal/journal/dec-author-passkey-login]]），客服坐席用企业 OIDC 单点登录（[[internal/desk/res-acct-sso-idp]]）。*
