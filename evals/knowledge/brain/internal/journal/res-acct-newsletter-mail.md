---
type: resource
resource_kind: account
title: 茶志邮件通讯发信账号 digest@bozhou-tea.example
summary: 专发双周茶志周刊与专题合辑的独立发信通道，配置 SPF/DKIM/DMARC 与分批限速投递
workspace: ws/journal
sources:
  - https://mail.postmark-mock.example/streams/bozhou-digest
  - 用户确认（2026-10-19）
verified_on: 2026-10-19
sender: digest@bozhou-tea.example
return_path: bounce.digest.bozhou-tea.example
aliases:
  - 茶志周刊发信邮箱
  - digest 邮件账号
  - newsletter 发信配置
---
双周茶志通讯统一通过 `digest@bozhou-tea.example`（独立广播 IP 池与 DKIM 选择器 `s2026digest`）发出，彻底与商店交易邮件 `orders@bozhou-tea.example`（[[internal/shop/res-acct-transactional-mail]]）隔离。

- **投递限速**：每期约 2.6 万订户，按每分钟 1,200 封匀速发出（约 22 分钟发完），避免对单一免费邮箱服务商瞬间打满连接被临时退信。
- **退订与洗名单**：硬退信立即移出活跃名单，连续 3 期软退信自动暂停投递（详见 [[internal/journal/note-newsletter-deliverability]]）。
- **发信密钥**：存放于 `secret://journal/postmark-digest-token`。
