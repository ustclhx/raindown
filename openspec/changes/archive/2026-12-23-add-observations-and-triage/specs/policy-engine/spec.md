## ADDED Requirements

### Requirement: 数据源、建议与收数据的命令识别
动作识别 SHALL 把 `raindown source` 的写命令（`add`、`edit`、`remove`、`probe`、`key issue`、`key revoke`）与 `raindown task evidence`（再查一次取证）识别为 `source.manage`，`raindown suggestion approve|reject` 识别为 `suggestion.decide`，`raindown data put` 识别为 `data.put`；三者都是不可自动放行的动作，只有显式规则能放行。`list`、`show`、`data query`、`report show` 是只读命令，不产生动作。

#### Scenario: agent 代批建议
- **WHEN** 一个 agent 在托管会话里执行 `raindown suggestion approve sg-0123456789ab`，策略没有显式放行规则
- **THEN** 识别为 `suggestion.decide`，按不可自动放行处理（要人批）
