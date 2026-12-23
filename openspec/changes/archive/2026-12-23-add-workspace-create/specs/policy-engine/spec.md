## ADDED Requirements

### Requirement: 新建项目的命令识别
动作识别 SHALL 把 `raindown ws create` 识别为 `workspace.manage`，它是不可自动放行的动作，只有显式规则能放行。`raindown ws list|resources|brief` 是只读命令，不产生动作。

#### Scenario: agent 借本人身份建项目
- **WHEN** 只有 `scope: * action: tool:Bash level: auto` 规则，托管任务请求执行 `raindown ws create shop …`
- **THEN** 识别为受保护的 `workspace.manage`，交给使用者
