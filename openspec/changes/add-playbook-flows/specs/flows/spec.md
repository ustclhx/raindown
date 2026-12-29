## REMOVED Requirements

### Requirement: 工作流写在项目配置里
**Reason**: 流程写进做法页，见 `playbook-runs` 的"多步的写法"。
**Migration**: `config/flows/` 里还有的由本人照样例写成做法页和岗位，体检列出是哪几个，见 `playbook-runs` 的"旧设置不再生效，写明怎么改"。改和删只影响之后的运行，这一条由"一次运行从头到尾按同一版"接着保证。

### Requirement: 保存时一次查清
**Reason**: 写法在保存做法页时查，人选在开始时查，分别见 `playbook-runs` 的"保存时查清多步的写法"和"岗位由谁担任写在项目里"。
**Migration**: 不用做什么；同样的错仍会被拦，只是人选的问题在开始时和项目页上写明。

### Requirement: 写法上的限制
**Reason**: 五条限制并进 `playbook-runs` 的"保存时查清多步的写法"；按结果决定做不做的写法不再支持。
**Migration**: 写了 `when` 的步骤由本人改写：没通过用 `back`，其余拆成另一页。

### Requirement: 从模板加
**Reason**: 模板变成两页做法样例，在新建做法页时选用；选人改在项目的岗位里，编辑改在知识页。
**Migration**: 已经加进项目的照样例改写。
