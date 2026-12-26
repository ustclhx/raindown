---
name: journal-issue-publish
description: 柏舟茶志专题稿件排版核对、图片检查、PR 预览验收、上线构建与 CDN 精准刷新的发布步骤
metadata:
  version: "2"
  workspace: ws/journal
  aliases: 内容站怎么发文章、专题上线步骤、茶志发稿流程
---
# 柏舟茶志稿件发布流程

所有专题长文与付费专栏章节均通过 `bozhou-journal` 仓库的 PR 合并触发 CI 自动发布，禁止再使用早期本地 rsync 手传静态文件的做法。

## 1. 稿件入库与头部核对

- 按 `frontmatter-guide.md` 填好标题、摘要、产区/器型受控标签、作者署名与出处清单。
- 所有正文图须先过转码脚本，符合 [[norms/journal-image-size-cap]] 的体积上限；引用外部图须完成授权核对（见 [[norms/journal-source-citation]]）。

## 2. 预发检查

推送分支开 PR 后，CI 会自动生成 `preview-journal.bozhou-tea.example` 预览地址并跑死链检查（`pnpm check:links`）与排版检查（`pnpm check:typography`）。编辑在手机与桌面端各核一遍首屏加载、表格换行和目录锚点。

## 3. 合并与验证

合并到 `main` 后约 3 分钟完成静态构建、对象存储同步、Meili 索引更新以及按文章 tag 刷新 PineEdge CDN 缓存。发布完成后随机抽查线上文章页响应头 `X-Cache` 与 `ETag`，确认已是新版本，再通知邮件通讯组把链接排进下期周刊。
