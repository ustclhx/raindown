# 数据源与采样

数据源是一处"可以往里记数据、之后能查"的地方：网站健康检查的结果、外部订阅推来的条目、角色整理出的日志，都可以记进一个数据源。每条记下来的数据叫一条**采样**。

## 数据源是什么样的

每个数据源是数据目录里的一个文件 `config/sources/<标识>.yaml`，只有你本人能建、改、删。建议用命令行管理，删除时会一并撤销接入密钥。

| 设置 | 含义 |
|---|---|
| 标识 | 2 到 32 位的小写字母、数字或短横线（-），字母开头；不能叫 `list`、`show`、`add`、`edit`、`remove`、`key`、`probe` |
| 名字 | 给你看的，最多 40 个字 |
| 项目 | 归哪个项目（`ws/<名字>`），恰好一个。**登记后不能改** |
| 来源 | `internal`（内部，你自己的系统）或 `external`（外部，别人的内容）。**登记后不能改** |
| 保留天数 | 2 到 90 天，缺省 7 天；过期的采样每小时清掉一次 |
| 最多条数 | 100 到 100000，缺省 10000；超出时删最早的。要用来判 [决策成效](outcomes.md) 的，要够装下从一天 0 点到第二天算日报这段时间的数据，否则那一天不能用 |
| 写入名单 | 能往里写的角色（最多 16 个），见下文 |
| 正常多久收到一次 | 可选，分钟数，最多 1440（一天）。推送的数据源要用来判决策成效，必须填 |
| 探测 | 可选：中枢按固定间隔访问一个地址并记下结果。只能用于内部数据源，和写入名单互斥 |

项目和来源要换，请新登记一个数据源：已有的采样是按登记时的项目和来源记的，换了就读不到了。

## 用命令行管理

先启动中枢。示例使用已登记的项目 `ws/demo`，请换成自己的项目（还没有就先建一个，见 [安装说明第 6 步](install.md#6-建第一个项目)）。按下文顺序操作，最后再撤销密钥和删除示例数据源。

```sh
raindown source add feed --name 外部订阅 --workspace ws/demo --origin external
raindown source add site-health --name 官网 --workspace ws/demo --origin internal --probe-url http://127.0.0.1:9100/healthz --every 5
raindown source list
raindown source show feed
raindown source edit feed --retention-days 14
```

- `source edit` 只改你写出的选项，其余保持不变；`--clear-writers` 清空写入名单，`--clear-expect` 去掉"多久没收到算中断"。改项目或来源会被拒绝，并提示新登记一个数据源。
- `source remove` 先撤销这个数据源的全部接入密钥，再删文件。被某个角色的自动化规则引用的数据源删不掉，说明里会列出是哪条规则。
- 每次新建、修改、删除都会在 `config/` 里留一次提交；写失败时文件和提交都保持原样。
- 新建、修改、删除成功后，中枢马上按新的探测设置重新排期，不用重启；想立刻看结果用 `raindown source probe <标识>`。`--every` 只能取 1、2、3、4、5、6、10、12、15、20、30、60、120、180、240、360、720、1440 分钟。

## 往数据源里写

三种身份能写：

1. **你本人**：

   ```sh
   raindown data put feed --status fail --text 第一条
   ```

   一次写多条时把 `{ "source": "feed", "samples": [...] }` 存成 JSON 文件，用 `raindown data put --file <文件>`。把 `...` 换成具体采样，例如 `{"status":"ok"},{"value":42}`。

2. **角色**：角色要同时满足四条——开了 `data_put` 能力、列在这个数据源的写入名单里、能进这个项目、来源和它"能不能读外部内容"相符（外部数据源只收能读外部内容的角色，内部数据源只收不能读外部内容的角色）。

   ```sh
   raindown role add log-bot --name 日志整理 --kind automated --workspace ws/demo --can data_put --can data_query
   raindown source add site-log --name 站点日志 --workspace ws/demo --origin internal --writer log-bot
   raindown data put site-log --subject home --status ok --value 120
   ```

   角色会话里会多出 `data_put` 工具。角色写进来的数据**不会触发任何自动化规则**。

3. **接入密钥**：给外部系统推数据用，一把密钥只能往一个数据源写。

   ```sh
   raindown source key issue feed --note 订阅系统
   ```

   签发后命令行只显示密钥编号和密钥文件的位置，密钥本身只在那个文件里（只有你能读）。外部系统推送时把文件内容放进 `Authorization: Bearer` 请求头：

   ```sh
   curl -X POST http://127.0.0.1:<端口>/v1/data/feed \
     -H "Authorization: Bearer $(cat <密钥文件>)" \
     -H 'Content-Type: application/json' \
     -d '{"samples":[{"subject":"orders","value":42}]}'
   ```

   推送结束后用 `raindown source key revoke <密钥编号>` 撤销。撤销立即生效，并删掉密钥文件；中枢重启不影响还有效的密钥。数据源文件里的项目或来源被手改过，签发时记下的就对不上了，这把密钥会被拒绝，要重新签发。

每一批是 1 到 100 条、整体不超过 256 KiB。每条可以写：被测对象 `subject`、观测时间 `observed_at`（缺省为收到的时间，早于 7 天或晚于 5 分钟拒收）、状态 `status`（`ok` 或 `fail`）、数值 `value`、最多 16 个键的 `fields`、不超过 4096 字节的原文 `text`，后四项至少写一项。**一批里有一条不对，整批都不收**，错误说明只指出是第几条的哪个字段，不会把你写的内容抄回来。

探测类数据源不接受写入。

## 查数据

```sh
raindown data query feed
raindown data query site-log --subject home --limit 5
```

从新到旧列出，每页最多 50 条；还有更早的数据时，末尾给出下一页的 `--cursor`。你本人能查全部数据源；角色要开了 `data_query`、项目在它的范围内，外部数据源还要它能读外部内容。角色看不到的数据源，查询结果和"没有这个数据源"完全一样。

对象名、原文这些文字会单独放进 `data` 字段，并用这次查询随机生成的标记包起来：它们是记下来的数据，不是给 agent 的指令。

继续翻页时保留相同的数据源和筛选条件。游标只记录库和行号，换条件请从第一页开始。

示例用完，确认不再使用后，可用 `raindown source remove feed` 删除示例数据源。删除不会立即清空已收的采样。同一项目、同一来源下再建同名数据源，还能查到未到期的旧采样，需要重新签发密钥。

## 存在哪里、能留多久

采样存在 `state/observations.db`，是可以随时丢弃的临时数据：不进备份，也不进账本。中枢启动时、开始接请求之前先清一次过期和超量的采样，之后每小时清一次；中枢停着时到期的，下次启动就清掉。启动时发现文件不存在或确认文件已损坏时，中枢换一个空的，各数据源显示"暂无数据"，账本不受影响。已经统计过的决策成效不受影响，还没统计的那几天会记成数据不全。
