# 茶志稿件 Frontmatter 必填核对

- `slug`：小写英文与连字符，上线后不要改，改了必须加 301 重定向
- `title`：不超过 36 字，避免标题党符号
- `published_at`：格式 `YYYY-MM-DD`，定时发文不要填未来日期（CI 会直接构建出来）
- `column`：`kiln-notes` / `brewing-lab` / `teaware-craft` / `paid-monograph` 四选一
- `tags`：2–5 个，必须出自受控词表（`internal/journal/res-other-article-taxonomy`）
- `cover`：相对媒体桶路径，16:9 比例，尺寸 1600×900，AVIF ≤ 220KB
- `paywall`：`true` 或 `false`，付费章节必须填 `preview_paragraphs: 3`
