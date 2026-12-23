# Design

## D1 登记

用 add-bot-archive 的同一份登记文件，加可选的 `progress` 一节；`root` 改为可选（只看进度、不存档也行），两节至少有一节。

```yaml
progress:
  open: [/usr/local/bin/some-platform, items, list, --json]            # 没关的，全部
  open_next: [/usr/local/bin/some-platform, items, list, --json, --cursor, "{cursor}"]   # 可选：下一页
  recent: [/usr/local/bin/some-platform, items, list, --all, --json]   # 最近变化的一页，含关闭的
  items: result.items        # 列表在输出的哪里；空串表示输出本身就是列表
  next: result.nextCursor    # 可选
  fields:
    id: uid                  # 文字或数字
    title: title
    status: status
    updated_at: updatedAt    # ISO 文字、秒或毫秒
    waiting_for: wait.text   # 以下可选
    question: question.text
    note: description
    place: chat.title
    number: number
    links: links[].ref
  status:                    # 平台的状态 → todo / doing / needs_owner / done / cancelled
    needs_you: needs_owner
    in_progress: doing
    planned: todo
    done: done
    canceled: cancelled
  platform: 某平台           # 界面上显示"去某平台处理"
```

对照只支持点路径和 `[]`，没有表达式；对不上的平台由使用者登记一个自己的只读小程序先转好格式。登记只有本人能写。代码里不出现任何平台名。

命令照现有叫醒命令的约束：绝对路径、固定参数、不经过 shell、最小环境、空输入、限时限量、超了清掉整个进程组。`{cursor}` 只能占一个完整的参数，内容限可见 ASCII、200 字以内、不能以 `-` 开头。参数数组不能保证命令只读，这由登记的人负责，文档写明。

## D2 读和收分开

core 的 `readProgress(登记) → 快照` 只负责运行命令、对照、校验；中枢的 `applyProgress(bot, 快照)` 只负责收。这一步两者都在中枢进程里。以后 bot 在别的机器上时，由那台机器已有的节点进程跑 `readProgress`，主动连中枢发快照，中枢这一侧不变；那台机器不用开放端口。

## D3 频率、完整与失败

- 每分钟一轮，最多同时读 3 个 bot；单条命令 30 秒，整轮每个 bot 60 秒、10 页、4 MiB；上一轮没完不叠加。登记改了或移除了，进行中那一轮的结果丢弃。
- `open` 每一页都读成功才算数，任何一步失败整份不收，保留上一份。没关的全部显示，不因关闭的多而挤掉；超过 300 条时等本人的优先，写明还有多少条没显示。
- 上一份里没关、这一轮 `open` 里没有的：在 `recent` 里看到已关闭就记关闭；没看到的先留着，连续两轮都没有才移除。这样翻页时列表变动最多晚一分钟，不要求平台提供稳定的游标。
- 关闭的保留 7 天，从中枢看到它关闭时算起。
- 状态不认识、必填字段缺失、编号重复但内容不同：整份不收并写明。
- 失败只记原因码；写明最后同步时间，从没成功过写"还没有读到过"。连续 30 分钟失败，日报提一次（不写 bot 名字的规则同存档）。

## D4 存放

`state/bot-progress.json`，整份可丢，丢了下一轮重建。不进账本、不加表。标题等文字先过密钥遮蔽，单项 500 字以内。命令的错误输出不进日志与界面。

## D5 去重

从标题、说明、问题和链接里找完整的 Raindown 任务编号（前后有边界，在遮蔽和截短之前找）。恰好对应一张存在的非试单任务就关联；出现多张不同的，不关联，单独显示。同一个平台事项被两个 bot 读到只显示一次。以 Raindown 那张的状态为准，平台状态只作补充。

## D6 看板

不加顶层导航。平台事项按状态进现有分组，取消的归最近完成并标明。每行标出是哪个 bot、去哪个平台处理；没有签收、退回按钮。三种排列、计数和空状态一致。

只有关联的那张卡真的显示出来时才收起独立的一行：卡被筛掉、超出显示条数时，平台事项照常单独显示。关联的平台事项在等本人时，那张卡也进"等你"，写明是平台上在问。没有配置进度时看板与现在相同。

## D7 谁能看

只给使用者本人。角色、助手、任务会话读不到；不进检索、任务说明、收件箱推送。

## 风险

- 使用者同一时刻会从平台收到提问提醒，Raindown 不再推送，免得一件事响两次。
- 命令由本人登记、以中枢的身份运行，与现有的叫醒命令同一套约束。
