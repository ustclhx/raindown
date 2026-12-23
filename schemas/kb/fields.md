## 规范（norms/<名>.md）

- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `version`（必填）：版本，从 1 开始；改了正文要加 1
- `effective_on`（必填）：生效日期：这一天（含）以后新建的任务才带它
- `owner`（必填）：负责人，只能是 user（使用者本人）
- `workspace`（可选）：只适用于这个项目；不写表示所有项目
- `deliverables`（可选）：只适用于这些交付约定（1–20 个）；不写表示所有约定
- `enforced_by`（可选）：由谁拦住：{checker: <检查器登记名>} 或 {policy: <策略动作>} 二选一；不写表示需要人核对

正文去掉首尾空白后不超过 1500 字节；整个文件不超过 4096 字节。

## 内部知识（internal/<名>.md 或 internal/<子目录>/<名>.md）

### type: project

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实

### type: plan

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实

### type: resource

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实
- `resource_kind`（必填）：资源的种类：domain、service、repo、account、other

### type: decision

- `type`（必填）：内部知识的种类
- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目
- `sources`（必填）：出处，1–20 项，至少一项不是外部调研
- `verified_on`（必填）：最近一次核实的日期；空表示从未核实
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

决策不接受 verdict（成效结论由 Raindown 到期算出、记在账本里，不能写在文件里）。整个文件不超过 65536 字节。

## 技能（skills/<名>/SKILL.md 及文件夹里的其他文件）

- `name`（必填）：技能名，等于技能文件夹名
- `description`（必填）：这个技能做什么、什么时候用，1–1024 字
- `license`（可选）：许可：名称或技能里许可文件的说明
- `compatibility`（可选）：运行环境要求，1–500 字
- `allowed-tools`（可选）：预先允许的工具，空格分隔（通行格式里的试验字段；Raindown 不读它）
- `metadata`（可选）：附加信息，名字到文字的映射，每个值不超过 200 字；version（正整数，只用于显示）、workspace（属于哪个项目，不写为全局）有特别含义

每个文件不超过 65536 字节、必须是 UTF-8 文本；整个文件夹不超过 50 个文件；其他文件的名字不能以点开头。Raindown 不执行技能里的任何文件。

## 外部调研（research/<项目>/r-<编号>.md，由 Raindown 生成）

- `title`（必填）：标题，1–200 字
- `summary`（必填）：摘要，1–500 字
- `workspace`（必填）：属于哪个项目，与所在目录一致
- `sources`（必填）：出处，1–20 项
- `written_by`（必填）：谁写的：user 或 role:<角色>（中枢填写）
- `written_at`（必填）：写入时间（中枢填写）
- `expires_on`（必填）：保质期：过了这一天就不进任何检索结果（中枢填写）

整个文件不超过 32768 字节。未核实，默认检索查不到。
