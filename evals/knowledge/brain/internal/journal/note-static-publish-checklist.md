---
type: note
title: 专题长文静态构建发布前自查清单
summary: 编辑开 PR 合稿前需逐项核对站内死链、OG 社交分享封面图、长表格移动端横向滚动与目录锚点
workspace: ws/journal
verified_on: 2026-09-15
---
自动化脚本能拦下大部分硬错误，但编辑在 `preview-journal.bozhou-tea.example` 审稿时仍需肉眼过一遍以下五件事，避免发出去才返工：

1. **社交分享卡片（OG Image）**：社交平台转发时抓取 `og:image`，必须确认封面已单独产出 1200×630 的封面 JPEG（与正文 AVIF/WebP 独立）且裁切没把器物壶嘴切掉。
2. **冲泡盲测表格**：超过 4 列的数据表必须包在 `<ScrollTable>` 组件里，否则 375px 手机屏会被撑出整页横向滚动条。
3. **跨站商品卡片链接**：文末引流到 `shop.bozhou-tea.example` 的 SKU 链接要核对对应商品已在售，不能链到已下架或预发域名。
4. **付费墙切分点**：`paid-monograph` 稿件确认 `preview_paragraphs: 3` 恰好停在抛出核心实验结论之前，且试读段不含付费结论表。
5. **目录锚点**：标题里含括弧或斜杠时检查右侧 TOC 点击跳转是否平滑。
