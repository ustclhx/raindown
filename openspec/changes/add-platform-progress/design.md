# Design

## D1 登记

```yaml
progress:
  list: [some-platform, items, list, --json]   # 只读命令，按参数数组直接运行，不经过 shell
  items: result.items                          # 列表在输出的哪里
  next: result.nextCursor                      # 可选：下一页游标；配合 list_next 里的 {cursor}
  list_next: [some-platform, items, list, --json, --cursor, "{cursor}"]
  fields:
    id: uid
    title: title
    status: status
    updated_at: updatedAt
    waiting_for: wait.text        # 可选
    question: question.text       # 可选
    place: chat.title             # 可选：去哪里处理
    links: links[].ref            # 可选
  status:                         # 平台的状态 → 四种
    needs_you: needs_owner
    in_progress: doing
    planned: todo
    done: done
    canceled: cancelled
```

对照只支持点路径和 `[]`，没有表达式。登记只有本人能写。代码里不出现任何平台名。

## D2 读和收分开

core 的 `readProgress(登记) → 快照` 只负责运行命令、对照、校验；中枢的 `applyProgress(bot, 快照)` 只负责收。这一步两者都在中枢进程里。以后 bot 在别的机器上时，由那台机器已有的节点进程跑 `readProgress`，主动连中枢发快照，中枢这一侧不变；那台机器不用开放端口。

## D3 频率与失败

每分钟一轮，最多同时读 3 个，单条命令 30 秒超时，输出上限 4 MiB；上一轮没完不叠加。只取没关闭的和 7 天内关闭的，每个 bot 最多 200 条，超了写明。命令失败、输出不是预期格式、必填字段缺失或状态不认识：整份不收，保留上一份，写明原因与最后同步时间；连续 30 分钟失败，日报提一次。

## D4 存放

`state/bot-progress.json`，整份可丢，丢了下一轮重建。不进账本、不加表。标题等文字先过密钥遮蔽，单项 500 字以内。命令的错误输出不进日志与界面。

## D5 去重

标题、说明字段或链接里出现完整的 Raindown 任务编号，且那张任务存在：并到该任务卡片下显示一行，不另起。多个编号取第一个存在的。以 Raindown 那张的状态为准，平台状态只作补充。

## D6 看板

不加顶层导航。平台事项按四种状态进现有分组："等你"（`needs_owner`）、进行中、待办、最近完成。每行标出是哪个 bot、在哪个平台处理；没有签收、退回按钮。可以按 bot 筛选。没有配置进度时看板与现在相同。顶部只在有 bot 读不到时写一句。

## D7 谁能看

只给使用者本人。角色、助手、任务会话读不到；不进检索、任务说明、收件箱推送。

## 风险

- 使用者同一时刻会从平台收到提问提醒，Raindown 不再推送，免得一件事响两次。
- 命令由本人登记、以中枢的身份运行，与现有的叫醒命令同一套约束。
