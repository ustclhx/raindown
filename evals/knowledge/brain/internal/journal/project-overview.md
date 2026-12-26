---
type: project
title: 柏舟茶志内容站项目说明
summary: 柏舟茶器旗下产区考察、茶器工艺长文、双周邮件通讯与付费专栏的内容发布平台总览
workspace: ws/journal
sources:
  - https://git.bozhou-tea.example/bozhou/bozhou-journal/blob/main/README.md
  - 用户确认（2026-11-18）
verified_on: 2026-11-18
aliases:
  - 茶志项目说明
  - 内容站架构总览
  - journal 是做什么的
---
柏舟茶志（`journal.bozhou-tea.example`）发布茶器工艺考证、窑口田野笔记、冲泡实验与付费连载专栏，累计 640 余篇长文，月独立访客约 18 万。

## 资源

[域名](res-domain-primary.md)、[代码仓](res-repo-journal.md)、[预览](res-svc-preview-env.md)、[CDN](res-svc-pine-cdn.md)、[媒体桶](res-svc-media-bucket.md)、[Meili检索](res-svc-journal-search.md)、[通讯发信](res-acct-newsletter-mail.md)、[统计](res-acct-analytics.md)、[标签词表](res-other-article-taxonomy.md)、[RSS](res-other-rss-feed-spec.md)。

## 计划与决策

- 计划：[秋茶连载](plan-2026-q4-autumn-tea-series.md)、[Meili迁移](plan-search-meili-rollout.md)、[周刊改版](plan-newsletter-digest-redesign.md)。
- 决策：[专栏退款](dec-paid-column-refund.md)、[AVIF配图](dec-image-format-avif-v2.md)、[边缘缓存](dec-cdn-cache-ttl-v2.md)、[Passkey登录](dec-author-passkey-login.md)、[推广码](dec-column-promo-code.md)、[无评论区](dec-comments-section.md)、[音频伴读](dec-audio-companion.md)。
- 技能：[[skills/journal-issue-publish]]、[[skills/journal-media-optimize]]。
