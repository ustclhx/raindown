# norm-delivery

## MODIFIED Requirements

### Requirement: 能拦住的与需要人核对的
规范写了 `enforced_by`、且这张任务的交付约定确实用了那个检查器（或策略里确有那个动作）时，任务说明与任务页 SHALL 写"由程序检查：<中文名>"；否则写"需要人核对"，等使用者签收时签收区把这几条列出来供本人对照，不加确认步骤；自动完成不表示这几条已核对。任何页面与说明 MUST NOT 声称模型会遵守规范。

#### Scenario: 签收区列出需要人核对的规范
- **WHEN** 一张用了 `required_fields` 检查器的任务带一条 `enforced_by: {checker: required_fields}` 的规范、一条 `enforced_by: {checker: human_confirm}`（约定没用它）的规范和一条没写的规范，任务要求亲自看，角色交了结果单
- **THEN** 第一条标"由程序检查：必填项"，后两条标"需要人核对"；签收区列出后两条
