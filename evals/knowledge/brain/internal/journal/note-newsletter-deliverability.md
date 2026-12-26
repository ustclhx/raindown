---
type: note
title: 茶志邮件通讯防进垃圾箱实操笔记
summary: 通过独立发信通道 digest@bozhou-tea.example（专用退信子域、DKIM 与 IP 池）、DMARC p=quarantine、3 期软退信自动暂停与匀速发信维持 98.7% 送达率
workspace: ws/journal
sources:
  - https://mail.postmark-mock.example/reports/bozhou-digest-2026-10
verified_on: 2026-10-19
aliases:
  - 周刊邮件进垃圾箱怎么办
  - 邮件通讯送达率优化
  - newsletter 退信清理规则
---
自 2026-04 把周刊从商店发信通道拆出来独立走 [[internal/journal/res-acct-newsletter-mail]]（独立发信地址、退信子域 `bounce.digest.bozhou-tea.example`、DKIM 选择器与广播 IP 池，取代旧的混发做法 [[internal/journal/note-newsletter-old-sender]]）后，茶志通讯送达率从 89% 回升至 **98.7%**，垃圾邮件投诉率压在 0.04% 以内。

## 必须守住的四条做法

1. **三项域名验证**：SPF、DKIM（`s2026digest` 2048 位）与 DMARC（`p=quarantine; pct=100`）缺一不可，每周一看一次 DMARC 聚合报告确认无冒名发信。
2. **自动洗名单**：收到 `550 User Unknown` 硬退信立即标记 `bounced` 永久停发；连续 **3 期**出现临时软退信（如邮箱已满）自动暂停；连续 12 期（半年）零打开的沉默地址在年底发一封"还要继续收吗"确认信，未点保留即退订。
3. **正文防触发过滤**：图文比例控制文字占 60% 以上（绝不发整张长图邮件），主题行不用全大写与连续感叹号，底部放醒目一键退订链接。
4. **匀速发信**：保持每分钟 1,200 封上限，不要为了赶时间调高并发。
