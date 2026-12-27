# role-identity

## ADDED Requirements

### Requirement: 角色用的是什么模型
角色文件 SHALL 可写可选的 `model`（1–60 字），由使用者本人填写，网页和命令行都能改，填写处列出别的角色已用过的写法。它只用于工作流里要求不同模型的核对：比较时去掉首尾空白、不分大小写，其余逐字比。没写的角色一切照旧，MUST NOT 因此补写文件。系统 MUST NOT 据此选择或启动模型；角色自己读不到也改不了这一项。

#### Scenario: 旧角色文件
- **WHEN** 升级后给一个没有 `model` 的角色改显示名
- **THEN** 只有显示名变了，文件里没有多出 `model`

#### Scenario: 大小写不同
- **WHEN** aa 填 `Model-A`，bb 填 `model-a `，同放在要求不同模型的位置上
- **THEN** 按相同处理，不能保存
