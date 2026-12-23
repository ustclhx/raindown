# deliverable-spec Specification

## Purpose

规定交付约定（"交什么才算数"）的文件格式、校验、版本与固定方式，以及约定里能引用的检查器，使交付任务的结果单能被机器逐项判定，且约定的修改不影响已经建好的任务。

## Requirements

### Requirement: 约定文件的位置与格式
交付约定 SHALL 存放在数据目录的 `config/deliverables/<名字>.yaml`，名字只能是小写字母开头、由小写字母、数字和 `-` 组成、不超过 48 个字符。只读取该目录下直接存在的普通文件：符号链接（指向文件或目录）、目录与其他类型 MUST 按不存在处理，`config/deliverables` 目录本身是符号链接或解析后不在本数据目录 `config/` 下时整个目录按不存在处理，都不读取链接目标；文件超过 16 KiB 或使用 YAML 别名 MUST 被拒绝。文件 MUST 写明标题、结果单字段（0–20 个）、检查（1–10 条），可选写说明与观察期；未知的键 MUST 被拒绝。字段类型只允许短文本、选项、数值、证据引用四种，所有短文本字段的长度上限之和不超过 20000 字。约定中任何字符串含已登记的密钥值（与账本写入时使用的登记名单相同）或高置信疑似密钥时 MUST 被拒绝，且不回显该值。

#### Scenario: 字段类型不在允许范围内
- **WHEN** 约定文件里某个字段的类型写成 `script`
- **THEN** 用这份约定建任务被拒绝，错误码为 `invalid_deliverable`，问题列表含该字段的路径并指出类型不合法，账本不新增事件

#### Scenario: 约定不存在
- **WHEN** 建交付任务时引用的约定名 `missing` 在 `config/deliverables/` 下没有对应文件
- **THEN** 建任务被拒绝，错误码为 `unknown_deliverable`，账本不新增事件

#### Scenario: 约定是指向别处的链接
- **WHEN** `config/deliverables/general.yaml` 是指向数据目录外某个文件的符号链接，或 `config/deliverables` 目录本身是指向数据目录外的符号链接
- **THEN** 两种情况下用 `general` 建任务都返回 `unknown_deliverable`，不读取链接指向的内容

#### Scenario: 约定里写了密钥
- **WHEN** 约定某个字段的说明里写了一个已登记的密钥值（不匹配任何常见密钥样式）
- **THEN** 建任务返回 `invalid_deliverable`，问题指出该路径含疑似密钥，错误信息中不出现该值

### Requirement: 检查只能引用登记过的检查器
约定中的每条检查 SHALL 只由检查器名与参数组成；检查器名 MUST 是代码中登记过的，参数 MUST 通过该检查器的参数校验。约定 MUST NOT 能写命令、脚本或任意地址。约定 MUST 至少包含一条由人或中枢在结果单入账后执行的验收检查。

#### Scenario: 引用未登记的检查器
- **WHEN** 约定里写了 `checker: run_shell`
- **THEN** 用这份约定建任务被拒绝，错误码为 `invalid_deliverable`，问题指出 `run_shell` 不是登记过的检查器

#### Scenario: 检查器名是对象自带的属性名
- **WHEN** 约定里写了 `checker: constructor`
- **THEN** 同样被拒绝为未登记的检查器

#### Scenario: 必填字段引用不存在的字段
- **WHEN** 约定的必填字段检查列出了约定里没有的字段 `report`
- **THEN** 用这份约定建任务被拒绝，问题指出 `report` 不是约定中的字段

#### Scenario: 没有任何验收检查
- **WHEN** 约定的检查只有必填字段检查
- **THEN** 用这份约定建任务被拒绝，错误码为 `invalid_deliverable`，问题指出缺少验收检查

### Requirement: 本变更登记的检查器
系统 SHALL 登记且只登记三种检查器：必填字段检查（交结果时当场执行，列出的字段缺失、文本去掉首尾空白后为空、证据列表为空即不通过；数值 `0` 是有效值）、人工确认（结果单入账后执行，结果为"需要人看"）与中枢取证（`{ checker: hub_probe, params: { source } }`，参数只有一个数据源标识，每份约定最多一项；结果单入账后在 `task.checked` 里记为"等中枢查"，随后由中枢对该数据源登记的地址探一次，见 delivery-tasks"中枢取证"；"等中枢查"只用于这个检查器）。中枢取证的数据源 MUST 在建任务时存在、与任务同一项目、是内部的、带探测，否则建任务返回 `invalid_deliverable`；建任务时把数据源标识、项目、来源和探测判据的摘要固定进任务。约定里 MUST NOT 出现地址。没有自动签收或自动退回：结果单入账后等使用者签收或退回，例外只有试单主任务（见 role-onboarding）和自动化开的审查任务（见 post-delivery-review），审查规则选的约定不能带中枢取证。人工确认的提示在审查任务里由原任务的负责人参考，不是对审查角色的要求。

#### Scenario: 必填字段为空白
- **WHEN** 约定要求字段 `output` 必填，结果单中 `output` 只有空格
- **THEN** 必填字段检查不通过，并指出 `output` 缺失

#### Scenario: 数值字段填 0
- **WHEN** 约定要求数值字段 `count` 必填，结果单中 `count` 为 `0`
- **THEN** 必填字段检查通过

#### Scenario: 人工确认
- **WHEN** 结果单通过了必填字段检查并入账
- **THEN** 同一批事件里的 `task.checked` 中，人工确认检查的结果为"需要人看"，并带上约定里写的提示，任务停在 `verifying`

#### Scenario: 中枢取证指向外部数据源
- **WHEN** 约定的中枢取证写的是外部数据源 demo-feed，用它建任务
- **THEN** 返回 `invalid_deliverable`，问题指出取证的数据源必须是同一项目里内部的、带探测的

#### Scenario: 约定里写地址
- **WHEN** 约定的中枢取证除数据源标识外多写了 `url`
- **THEN** 约定不合法，问题指出 `url` 不是这个检查器的参数

### Requirement: 约定的版本与固定
系统 SHALL 以约定内容（补齐缺省值后）计算版本，内容相同则版本相同。建交付任务时，中枢 MUST 把约定的名字、版本与全文固定进任务；调用方 MUST NOT 能提供或修改这份副本。之后对这张任务的结果单校验、表单生成与检查 MUST 只依据这份副本。

#### Scenario: 建任务后修改约定
- **WHEN** 任务 A 建好后，使用者在约定里新增一个必填字段，再建任务 B
- **THEN** 任务 A 交结果时不要求新字段，任务 B 要求；两张任务显示的约定版本不同

#### Scenario: 重放后副本不变
- **WHEN** 约定文件被移出数据目录后重建投影
- **THEN** 已建任务的约定副本与版本和移走前一致，领取人仍能按副本交结果

### Requirement: 观察期只保存
约定 SHALL 可以写观察期天数（1–90）。观察期 MUST 只被保存和显示，不影响签收：签收后任务立即完成。任务页与 `task show` 在观察期旁 SHALL 写明"只作记录，签收后不会自动检查。要到期检查效果，请在决策里写成效目标。"（见 decision-outcomes）。

#### Scenario: 带观察期的约定
- **WHEN** 任务的约定写了观察期 7 天，使用者签收结果单
- **THEN** 任务立即变为 `done`，任务页与 `task show` 在观察期旁写明只作记录、签收后不会自动检查，要到期检查效果请在决策里写成效目标

### Requirement: 默认约定
`raindown init` SHALL 写入一份通用约定 `general`：一个必填的短文本字段"产出在哪"、一个可选的证据字段，检查为必填字段检查与人工确认。已存在的同名文件 MUST NOT 被覆盖。建交付任务不指定约定时 SHALL 使用 `general`。

#### Scenario: 首次初始化后直接建任务
- **WHEN** 新数据目录执行 `raindown init` 后，不指定约定建一张交付任务
- **THEN** 任务固定了 `general` 约定，交结果表单有"产出在哪"（标为必填）和"证据线索"两项

### Requirement: 约定的体检
`raindown doctor` SHALL 逐个加载 `config/deliverables/` 下的约定，报告不合法的文件及原因；文件在但写坏时 MUST NOT 说它不存在，也 MUST NOT 建议用 `raindown init` 补齐（`init` 不改已有文件）。写坏的细节只给使用者本人；角色用写坏的约定建任务时，得到的回答与约定不存在相同。

#### Scenario: 一份约定写错
- **WHEN** 某份约定的检查参数不合法，另一份约定合法
- **THEN** `raindown doctor` 报告坏文件的文件名与原因，同时把合法的那份显示为合法
