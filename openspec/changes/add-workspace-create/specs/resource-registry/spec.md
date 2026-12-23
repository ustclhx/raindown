## ADDED Requirements

### Requirement: 新建项目
系统 SHALL 提供只给使用者本人的新建项目入口：命令 `raindown ws create <标识> --name <名称> --description <一句话> --repo <完整路径>`（`--repo` 可重复，`--kind` 为 `product`（缺省）或 `function`）与网页 `/ui/projects/new`，两者经中枢的同一个写入口。成功时写出 `config/workspaces/<标识>.yaml`，在 `config/` 仓库只为这一个文件多一个提交，文件里 `supervisor.enabled` 为 `false`；失败时 MUST NOT 留下文件或提交，也不改动已有文件。角色、外部 bot 与其他身份 MUST NOT 能新建项目。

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
`config/workspaces/` 下的文件写错时，`raindown doctor` 与使用者本人运行的 `raindown ws list` SHALL 写出是哪个文件、哪一项、怎么改，说明为中文，MUST NOT 出现校验库或 YAML 解析器的英文原文。其他身份列项目时 MUST NOT 看到这些问题。

#### Scenario: 种类写错
- **WHEN** 手写的项目文件里 `kind: team`
- **THEN** `raindown doctor` 与 `raindown ws list` 都写"种类只能写 product（产品）或 function（职能）"，其他项目照常列出
