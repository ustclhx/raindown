---
type: decision
title: 旧版内容站 WebP + JPEG 配图规范（已被取代）
summary: 早期文章插图只生成 WebP 与 JPEG 双版本，单张上限 450KB，导致图文长文移动端加载偏慢
workspace: ws/journal
sources:
  - task:T-2025-378
  - 用户确认（2025-11-02）
verified_on: 2025-11-02
status: superseded
decided_on: 2025-11-02
expected_outcome: 兼顾老旧浏览器与清晰度，减少手工修图步骤
superseded_by: internal/journal/dec-image-format-avif-v2
---
2025 年内容站上线初期尚未引入 AVIF 编码，规定每张插图生成 WebP 和 JPEG，单张不超过 450KB、宽度 2000px。

随着 2026 年单篇长文插图数量翻倍，移动端 LCP 多次突破 4.2 秒且 CDN 流量费月增 40%。2026-08 已切换为 AVIF + WebP 且单张压至 180KB 以内，请按 [[internal/journal/dec-image-format-avif-v2]] 执行。
