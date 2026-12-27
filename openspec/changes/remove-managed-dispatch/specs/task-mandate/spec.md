## MODIFIED Requirements

### Requirement: 授权依据
任务创建时 SHALL 在 `task.created` 中固化授权依据：创建者身份与来源、当时 `config/policies.yaml` 的版本哈希，以及建任务时命中的规则。中枢自己按自动化规则建的任务（分诊、定时、审查）只记来源和版本哈希，不记命中的规则。策略文件只在这时读：没有这个文件、整个读不懂都按没有规则算，看不懂的那一条跳过；命中什么都 MUST NOT 拦下建任务，也不改变任务的状态。版本哈希只按有效规则算，注释与空白不影响。授权依据创建后 MUST NOT 修改。试单没有授权依据。

#### Scenario: 追溯一个任务的依据
- **WHEN** 用户查看一张由角色创建的任务
- **THEN** 能看到创建者、创建时的策略版本与命中的规则

#### Scenario: 自动化规则建的任务
- **WHEN** `config/policies.yaml` 有一条对所有范围生效的 `delivery.create` 规则，一条定时规则到点建了任务
- **THEN** 授权依据写创建者是中枢和当时的版本哈希，没有命中的规则

#### Scenario: 策略文件写坏
- **WHEN** `config/policies.yaml` 不是合法的 YAML，使用者建一张任务
- **THEN** 照常建成，授权依据里没有命中的规则

## REMOVED Requirements

### Requirement: 策略变化告知任务
**Reason**: 策略不再约束任何正在做的任务。
**Migration**: 无。

### Requirement: 恢复前的资格复核
**Reason**: 中枢不再自己启动 agent：bot 在各自的平台上跑，任务一律由人或角色领取。
**Migration**: 无。
