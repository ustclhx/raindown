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

### Requirement: 新建项目
系统 SHALL 提供只给使用者本人的新建项目入口：命令 `raindown ws create <标识> --name <名称> --description <一句话> --repo <完整路径>`（`--repo` 可重复，`--kind` 为 `product`（缺省）或 `function`）与网页 `/ui/projects/new`，两者经中枢的同一个写入口。成功时写出 `config/workspaces/<标识>.yaml`，在 `config/` 仓库只为这一个文件多一个提交；失败时 MUST NOT 留下文件或提交，也不改动已有文件。角色、外部 bot 与其他身份 MUST NOT 能新建项目。

#### Scenario: 命令行新建
- **WHEN** 使用者执行 `raindown ws create shop --name 小店 --description 卖东西 --repo <存在的文件夹>`
- **THEN** 生成 `config/workspaces/shop.yaml`，`config/` 仓库多一个只含它的提交，`raindown ws list` 列出 `ws/shop`，随后能用它建角色

#### Scenario: 角色不能新建
- **WHEN** 角色凭据请求 `POST /v1/workspaces`，或经网络入口调用工具 `ws_create`
- **THEN** 前者 403 `forbidden`，后者没有这个工具；没有文件也没有提交

### Requirement: 新建项目的校验
校验 SHALL 逐项一起报告（`invalid_workspace`），说明为中文并写明怎么改：标识为 1–40 个小写字母、数字或连字符、以字母或数字开头，不得是 `global` 或 `new`；名称 1–40 字；一句话说明 1–200 字；种类只能是两种之一；仓库路径 MUST 以 `/` 开头且文件夹存在；`product` 至少一个仓库。标识已用过返回 `workspace_exists`。

#### Scenario: 一次说清几处错误
- **WHEN** 标识写成 `My Shop`、说明留空、仓库路径写成 `work/shop`
- **THEN** 返回 `invalid_workspace`，三项各有中文原因和改法，没有文件也没有提交

#### Scenario: 标识已用过
- **WHEN** `ws/shop` 已经存在，再新建 `shop`
- **THEN** 返回 `workspace_exists`，原文件逐字节不变

### Requirement: 手写项目文件的问题说明
`config/workspaces/` 下的文件写错时，`raindown doctor` 与使用者本人运行的 `raindown ws list` SHALL 写出是哪个文件、哪一项、怎么改，说明为中文，MUST NOT 出现校验库或 YAML 解析器的英文原文。其他身份列项目时 MUST NOT 看到这些问题。使用者本人在写坏的项目里建任务、角色或数据源时，SHALL 被告知是哪个设置文件写坏了、改好就能用，MUST NOT 说项目不存在；其他身份得到的回答与项目不存在相同。

#### Scenario: 种类写错
- **WHEN** 手写的项目文件里 `kind: team`
- **THEN** `raindown doctor` 与 `raindown ws list` 都写"种类只能写 product（产品）或 function（职能）"，其他项目照常列出
