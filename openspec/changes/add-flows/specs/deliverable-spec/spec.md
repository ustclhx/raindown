# deliverable-spec

## ADDED Requirements

### Requirement: 约定里能写什么
文件 SHALL 写明标题、结果单字段（0–20 个）、检查（1–10 条），可选写说明与观察期；未知的键 MUST 被拒绝。字段类型只允许短文本、长文、选项、数值、证据引用五种，所有短文本字段的长度上限之和不超过 20000 字。约定中任何字符串含已登记的密钥值（与账本写入时使用的登记名单相同）或高置信疑似密钥时 MUST 被拒绝，且不回显该值。

#### Scenario: 空的约定
- **WHEN** 约定文件没有标题，或一条检查也没写
- **THEN** 都被拒绝，写明缺哪一项

### Requirement: 长文字段
约定 SHALL 能有最多一个长文字段：纯文字，最多 32768 字节，不算进短文本的合计。整份结果单仍受原来的总上限。长文 MUST 随结果单一起记录、检查密钥、计入内容摘要；给 bot 的说明与历史、收件箱、通知、日报里 MUST 只写有多少字，不带全文；使用者在任务页看得到全文。没有长文字段的旧约定，版本 MUST 不变。

#### Scenario: 超长
- **WHEN** bot 交的长文有 32769 字节
- **THEN** 结果单被拒，写明现在多少、上限多少，任务仍在进行

#### Scenario: 两个长文字段
- **WHEN** 约定里写了两个长文字段
- **THEN** 约定被拒绝，写明只能有一个

#### Scenario: 旧约定
- **WHEN** 升级前后各算一次没有长文字段的约定的版本
- **THEN** 两次相同

## MODIFIED Requirements

### Requirement: 约定文件的位置与格式
交付约定 SHALL 存放在数据目录的 `config/deliverables/<名字>.yaml`，名字只能是小写字母开头、由小写字母、数字和 `-` 组成、不超过 48 个字符。只读取该目录下直接存在的普通文件：符号链接（指向文件或目录）、目录与其他类型 MUST 按不存在处理，`config/deliverables` 目录本身是符号链接或解析后不在本数据目录 `config/` 下时整个目录按不存在处理，都不读取链接目标；文件超过 16 KiB 或使用 YAML 别名 MUST 被拒绝。文件里能写什么见"约定里能写什么"。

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
