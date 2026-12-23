## REMOVED Requirements

### Requirement: 演示环境不带真实接入
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"演示环境不接真实渠道"，与主管无关的规则和场景原样保留。

## ADDED Requirements

### Requirement: 演示环境不接真实渠道
演示环境 MUST NOT 配置通知渠道、MUST NOT 创建或引用任何密钥文件。

#### Scenario: 没有通知渠道
- **WHEN** 初始化完成后查看 `config/`
- **THEN** 不存在渠道配置文件，中枢启动后不发起任何对外的长轮询
