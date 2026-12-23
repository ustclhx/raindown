## MODIFIED Requirements

### Requirement: 授权请求由适配器识别
授权请求 SHALL 由适配器转换成统一结构：动作、命令或参数、理由、命令执行目录、请求 id，以及识别方式（`structured` 或 `inferred`）。策略判定与推送只使用这一结构，不读取 harness 的原始输出。

#### Scenario: 两种执行器的同一请求
- **WHEN** 一个 SDK 型执行器和一个终端型执行器都请求执行 `pnpm check`
- **THEN** 两者产生的授权请求结构相同，命中同一条策略规则
