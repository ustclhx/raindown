---
type: decision
title: 内容站作者与编辑后台采用魔法链接加 Passkey 登录
summary: 投稿与审稿后台不设长期密码，外部约稿作者用 15 分钟一次性邮件魔法链接，内部编辑强制绑定 Passkey
workspace: ws/journal
sources:
  - task:T-2026-256
  - 用户确认（2026-07-24）
verified_on: 2026-10-08
status: approved
decided_on: 2026-07-24
expected_outcome: 消除外部作者弱口令泄漏风险，同时无需为偶尔投稿的茶人开通企业 SSO
aliases:
  - 内容站后台怎么登录
  - 作者投稿登录方式
  - Passkey 魔法链接规则
---
柏舟茶志既有 5 名全职编辑，也有 20 余位散居景德镇、潮州、武夷山的外部约稿作者，不适合给外部作者开客服台那套企业 OIDC（[[internal/desk/res-acct-sso-idp]]），也不采用商店的短信登录（[[internal/shop/dec-sms-login-only]]）。

## 登录口径

- **外部约稿作者**：输入受邀白名单邮箱，系统发送 **15 分钟有效、单次使用** 的魔法链接（Magic Link），点击后签发 7 天会话，权限仅限于草稿上传与查看自己稿件预览。
- **内部全职编辑**：必须在首次登录后绑定 **Passkey**（Touch ID / 硬件安全密钥），拥有发版审批与标签调整权限。
- 整个内容站后台**不提供密码登录**，避免撞库与密码复用。
