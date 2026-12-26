---
type: note
title: 旧版共用商店发信通道群发周刊的踩坑记录（已废止）
summary: 早期复用 orders@bozhou-tea.example 同一发信地址与 IP 池群发茶志周刊，引发退订投诉连累订单确认信进垃圾箱，已严禁混发
workspace: ws/journal
verified_on: 2026-03-10
superseded_by: internal/journal/note-newsletter-deliverability
---
2025 年底为了省一份发信通道配置，茶志周刊直接复用商店的 `orders@bozhou-tea.example` 与同一组发信 IP 群发 1.5 万封邮件，且没有自动清理硬退信地址。

2026-02 一期春节特刊硬退信率飙到 4.1%，直接触发多家邮箱服务商降权，导致随后两天有 60 多位商店顾客收不到订单确认和电子发票邮件。2026-04 起已彻底隔离发信地址、退信子域与 IP 池，现行周刊投递规范见 [[internal/journal/note-newsletter-deliverability]]。
