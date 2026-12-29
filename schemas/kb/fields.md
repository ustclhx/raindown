## 规范（norms/<名>.md）

- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `version`（必填）：版本，从 1 开始；改了正文要加 1
- `effective_on`（必填）：生效日期：这一天（含）以后新建的任务才带它
- `owner`（必填）：负责人，只能是 user（使用者本人）
- `workspace`（可选）：只适用于这个项目；不写表示所有项目
- `aliases`（可选）：常见问法与别名（1–12 项，每项 1–60 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容
- `deliverables`（可选）：只适用于这些交付约定（1–20 个）；不写表示所有约定
- `check`（新写、改动时必填；以前写的没有也读得了，只作提醒）：怎么核：remind 提醒，不拦；{checker: required_fields, fields: [字段名]} 由程序核；{reviewer: <角色标识>} 交结果后由这个角色核
- `enforced_by`（新写的不能写）：旧文件才有，不起作用，只作提醒；要拦的改写 check

正文去掉首尾空白后不超过 1500 字节；整个文件不超过 4096 字节。

## 内部知识（internal/<名>.md 或 internal/<子目录>/<名>.md）

### type: project

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实
- `aliases`（可选）：常见问法与别名（1–12 项，每项 1–60 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容
- `superseded_by`（可选）：被哪一条取代：写同一个项目里（全局的写全局的）内部知识、规范或技能的标识；写了之后检索和目录里不再出现这一条，按标识仍能读到

### type: plan

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实
- `aliases`（可选）：常见问法与别名（1–12 项，每项 1–60 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容
- `superseded_by`（可选）：被哪一条取代：写同一个项目里（全局的写全局的）内部知识、规范或技能的标识；写了之后检索和目录里不再出现这一条，按标识仍能读到

### type: resource

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实
- `aliases`（可选）：常见问法与别名（1–12 项，每项 1–60 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容
- `superseded_by`（可选）：被哪一条取代：写同一个项目里（全局的写全局的）内部知识、规范或技能的标识；写了之后检索和目录里不再出现这一条，按标识仍能读到
- `resource_kind`（必填）：资源的种类：domain、service、repo、account、dataset、other

资料库页写 `resource_kind: dataset`，头部再加：

- `updates`（必填）：资料库多久更新一次，1–200 字；resource_kind 是 dataset 时必填
- `read_with`（必填）：用什么工具或入口去读，1–500 字，不写密码；resource_kind 是 dataset 时必填

正文要有这几个标题，每个下面都写上内容：`## 里面有什么`、`## 字段`、`## 口径`、`## 谁能写`、`## 常用查询`。Raindown 不连接、不执行里面的查询。

### type: decision

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实
- `aliases`（可选）：常见问法与别名（1–12 项，每项 1–60 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容
- `superseded_by`（可选）：被哪一条取代：写同一个项目里（全局的写全局的）内部知识、规范或技能的标识；写了之后检索和目录里不再出现这一条，按标识仍能读到
- `status`（必填）：决策的状态：proposed、approved、rejected、superseded
- `expected_outcome`（必填）：预期结果
- `decided_on`（可选）：决定的日期；proposed 以外必填
- `measure`（可选）：决策的成效目标：到期由 Raindown 按它算异常的比例，判达标、未达标或证据不足
- `judge_on`（可选）：判定日：这一天早上按成效目标判成效；要晚于 decided_on，与 measure 一起写

### type: note

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（可选）：属于哪个项目；不写按全局
- `sources`（可选）：出处，最多 20 项；笔记可以不写
- `verified_on`（可选）：最近一次核实的日期；空表示从未核实
- `aliases`（可选）：常见问法与别名（1–12 项，每项 1–60 字）：别人会怎么问、怎么叫，例如中英文名、旧称、常见问句；检索靠它找到换了说法的内容
- `superseded_by`（可选）：被哪一条取代：写同一个项目里（全局的写全局的）内部知识、规范或技能的标识；写了之后检索和目录里不再出现这一条，按标识仍能读到

决策不接受 verdict（成效结论由 Raindown 到期算出、记在账本里，不能写在文件里）。整个文件不超过 65536 字节。

## 技能（skills/<名>/SKILL.md 及文件夹里的其他文件）

- `name`（必填）：技能名，等于技能文件夹名
- `description`（必填）：这个技能做什么、什么时候用，1–1024 字
- `license`（可选）：许可：名称或技能里许可文件的说明
- `compatibility`（可选）：运行环境要求，1–500 字
- `allowed-tools`（可选）：预先允许的工具，空格分隔（通行格式里的试验字段；Raindown 不读它）
- `metadata`（可选）：附加信息，名字到文字的映射，每个值不超过 200 字；workspace（属于哪个项目，不写为全局）、aliases（常见问法与别名，空格或顿号隔开）有特别含义

每个文件不超过 65536 字节、必须是 UTF-8 文本；整个文件夹不超过 50 个文件；其他文件的名字不能以点开头。Raindown 不执行技能里的任何文件。

### 做法页

正文里多写一段 `yaml raindown-run` 代码块的技能是做法页，本人能按它建任务，交结果时就按它核。一页只能有一段：

~~~~markdown
---
name: weekly-report
description: 写一份周报
metadata: { workspace: ws/demo }
---
先写做成了什么，再写没做到的和下周先做什么。

```yaml raindown-run
kind: weekly-report
gives:
  - { name: report, label: 周报正文, type: doc, required: true }
  - { name: links, label: 相关链接, type: evidence }
reads: [internal/report-terms]
```
~~~~

- `kind`（必填）：这类活的名字，规范的 `deliverables` 按它认
- `gives`（必填）：要交什么；类型有 text、choice、number、evidence、doc，`text` 要写 `max_length`；必须交的加 `required: true`
- `reads`（可选）：必读哪几页，最多 5 页，写内部知识或技能的标识，要先存好
- `checks`（可选）：只能写 `[human_confirm]`，每张都要本人签收
- `acts`（可选）：会做哪几种重要的事

至少有一项必须交，或者写上 `checks: [human_confirm]`，不然存不进去。

## 外部调研（research/<项目>/r-<编号>.md，由 Raindown 生成）

- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目，与所在目录一致
- `sources`（必填）：出处，1–20 项
- `written_by`（必填）：谁写的：user 或 role:<角色>（中枢填写）
- `written_at`（必填）：写入时间（中枢填写）
- `expires_on`（必填）：保质期：过了这一天就不进任何检索结果（中枢填写）

整个文件不超过 32768 字节。未核实，默认检索查不到。
