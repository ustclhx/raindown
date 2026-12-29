## ADDED Requirements

### Requirement: 交付约定只剩随程序自带的
系统 SHALL 只自带三份交付约定：通用 `general`、分诊 `triage`、审查 `review`，随程序走，不写进数据目录，也不能改。别的交付要求一律写在做法页里，由它编成同一种格式，字段、检查和上限照旧。`config/deliverables/` MUST NOT 再被读取；里面还有文件时，体检 SHALL 写明哪几份还没转成做法页。已经开的任务照自己固定的那份走，与这个目录无关。

#### Scenario: 目录删了
- **WHEN** 转换后 `config/deliverables/` 不在了，本人不选做法建一张任务，另有一张升级前按自定义约定开的任务来交结果
- **THEN** 前一张用自带的通用约定；后一张照原来的字段和检查收下

#### Scenario: 还留着没转的
- **WHEN** 目录里还有一份自定义的 `design-review.yaml`
- **THEN** 新建任务时没有这一项；体检写明它还没转成做法页、怎么转

## MODIFIED Requirements

### Requirement: 默认约定
不选做法页建交付任务时 SHALL 使用自带的 `general`：一个必填的短文本字段"产出在哪"、一个可选的证据字段，检查只有必填字段检查。`raindown init` MUST NOT 再写交付约定文件。升级前改过 `general` 的（例如加了人工确认），转换时 SHALL 变成一页做法，并写明之后要用它得在哪里选。

#### Scenario: 首次初始化后直接建任务
- **WHEN** 新数据目录执行 `raindown init` 后，不选做法建一张交付任务
- **THEN** 任务固定了 `general`，交结果表单有"产出在哪"（标为必填）和"证据线索"两项；`config/` 下没有 `deliverables` 目录

#### Scenario: 已有的默认约定不动
- **WHEN** 数据目录里的 `general` 带人工确认，总入口派活没写用哪份约定，本人运行转换
- **THEN** 确认之前文件一个字节都没变；先列出会建一页同样字段、带人工确认的做法，并把总入口派活指到它；确认后才写，升级前用它建的任务照旧等使用者签收

## REMOVED Requirements

### Requirement: 约定文件的位置与格式
**Reason**: 交付要求写在做法页里，见 `playbook-pages`；自带三份随程序走。
**Migration**: 用转换命令把自定义的约定写成做法页，见 `playbook-runs` 的"旧设置转成做法页"。字段类型、长度和密钥的检查由做法页保存时照样核。

### Requirement: 约定的体检
**Reason**: 没有约定文件可检查；做法能不能用由知识库巡检报，见 `knowledge-patrol`。
**Migration**: 体检只写还有哪几份没转。
