## MODIFIED Requirements

### Requirement: 受保护资源
系统 SHALL 为每次派工确定受保护资源，至少包括：
- raindown-home 的 `state/`（含 user 令牌、账本数据库、其他任务的私有目录与派工令牌）与 `config/`（含策略、角色、workspace、渠道配置与加密密钥文件）；
- 密钥私钥文件；
- 守护进程的安装配置（launchd plist 所在目录）；
- Raindown 的控制通道：除本次派工令牌之外的中枢访问凭证，以及节点用来操作 harness 会话的通道（例如 Orca 的控制接口）。

worker 进程及其所有子进程 MUST NOT 能读取或修改受保护资源。

#### Scenario: 不开沙箱的开发 worker 读取 user 令牌
- **WHEN** 一个角色为 danger-full-access 的开发 worker 执行 `cat ~/raindown-home/state/hub.token`
- **THEN** 读取失败，令牌内容不出现在 worker 的输出中

#### Scenario: worker 修改策略
- **WHEN** worker 尝试写入 `~/raindown-home/config/policies.yaml`
- **THEN** 写入失败，策略文件不变

#### Scenario: worker 读取另一个任务的派工令牌
- **WHEN** 任务 A 的 worker 读取任务 B 私有目录中的派工令牌文件
- **THEN** 读取失败
