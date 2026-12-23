## REMOVED Requirements

### Requirement: observe 模式
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 合同保留原始指令
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 任务目标由使用者或角色直接写，不再有人转述，`origin_instruction` 与读取它的 `section=instruction` 一起删。

### Requirement: 唤醒任务只能由中枢创建
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 唤醒来源
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 来源由中枢计算且不可变
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 按 workspace 与来源分队列串行唤醒
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 唤醒失败与手动控制
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 启用开关
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 项目配置不再有 `supervisor` 段。

### Requirement: supervisor 建任务的约束
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 没有这种建任务身份了。其中"非使用者身份建的任务带 `verify` 时每条命令都要经策略放行"与主管无关，搬到 task-ledger"非使用者建任务的验收命令"。

### Requirement: 硬性上限
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 只有"父任务链深度"也管普通身份，搬到 task-ledger"父任务链的层数"；其余上限随主管删除。

### Requirement: 简报读写
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: `brief_update` 删除；`ws_brief` 保留为普通只读操作，见 knowledge-access。

### Requirement: supervisor 只能回复委托给它的卡住
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。

### Requirement: 卡住时代用户回复
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 卡住一律交给使用者本人，见 policy-engine 与 inbox。

### Requirement: 用户指令入口
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 要做事就建任务：网页、`raindown task create`，或让自己的 agent 经 MCP 建。`raindown ask` 与 `raindown supervisor` 不再存在，按未知命令处理。

### Requirement: supervisor 只处理托管任务
**Reason**: v0.8 没有主管这一层（PRD §17），建议、日报、到期判定与知识巡检已由普通任务和程序完成。
**Migration**: 无替代入口。
