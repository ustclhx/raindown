# resource-registry Specification

## Purpose
规定 workspace 的定义方式，以及资源条目的单一归属规则，使每个域名、服务、仓库、数据源或账号都有唯一明确的负责 workspace，归属变化可以追溯。

## Requirements

### Requirement: Workspace 定义
每个 workspace SHALL 由 `config/workspaces/<id>.yaml` 定义，至少包含 `id`、`kind`（`product`、`function` 之一）、`name` 与 `description`；`product` 类型的 workspace SHALL 列出所关联项目仓库的本地路径。系统 SHALL 隐式提供一个 `global` workspace，它不需要定义文件。workspace 的标识写作 `ws/<id>`。

#### Scenario: 列出 workspace
- **WHEN** `config/workspaces/` 下有 `product-res.yaml` 与 `xuanxue-saas.yaml`，用户运行 `raindown ws list`
- **THEN** 输出 `ws/global`、`ws/product-res`、`ws/xuanxue-saas` 及其类型与名称

### Requirement: 资源单一归属
资源 SHALL 是内部知识里 `type: resource` 的条目（`resource_kind` 为 `domain`、`service`、`repo`、`account`、`other` 之一），MUST 有且只有一个 `workspace` 字段，值为一个已定义的 workspace 标识。`function` 类型的 workspace MUST NOT 作为资源的归属。数据源不是资源条目，只在 `config/sources/` 里定义。

#### Scenario: owner 指向不存在的 workspace
- **WHEN** 某个域名资源的 `workspace: ws/unknown`
- **THEN** `raindown kb validate` 报告该错误

#### Scenario: owner 为职能 workspace
- **WHEN** 某个账号资源的 `workspace` 是一个 `kind: function` 的 workspace
- **THEN** `raindown kb validate` 报告"职能项目不能拥有资源，请换一个项目"

### Requirement: 按归属查询资源
系统 SHALL 支持按 workspace 列出其拥有的资源，并且可以按 `resource_kind` 过滤。结果 MUST NOT 含外部调研。

#### Scenario: 列出某产品的域名
- **WHEN** 用户运行 `raindown ws resources demo --type domain`
- **THEN** 输出 `ws/demo` 下 `resource_kind: domain` 的全部资源

### Requirement: 归属变更
资源的 `workspace` 只能通过 `raindown resource transfer <资源> <目标 workspace>` 或本人批准的知识差异来更改。每次更改 SHALL 在 `log.md` 中留下 `owner-change` 记录，写明原归属和新归属。本能力 MUST NOT 迁移任务或订阅。

#### Scenario: 转移域名
- **WHEN** 用户运行 `raindown resource transfer internal/domains/example-com other`
- **THEN** 该条目的 `workspace` 变为 `ws/other`，`log.md` 新增一条 `owner-change` 记录，注明原归属 `ws/demo`
