## MODIFIED Requirements

### Requirement: 新建项目
系统 SHALL 提供只给使用者本人的新建项目入口：命令 `raindown ws create <标识> --name <名称> --description <一句话> --repo <完整路径>`（`--repo` 可重复，`--kind` 为 `product`（缺省）或 `function`）与网页 `/ui/projects/new`，两者经中枢的同一个写入口。成功时写出 `config/workspaces/<标识>.yaml`，在 `config/` 仓库只为这一个文件多一个提交；失败时 MUST NOT 留下文件或提交，也不改动已有文件。角色、外部 bot 与其他身份 MUST NOT 能新建项目。

#### Scenario: 命令行新建
- **WHEN** 使用者执行 `raindown ws create shop --name 小店 --description 卖东西 --repo <存在的文件夹>`
- **THEN** 生成 `config/workspaces/shop.yaml`，`config/` 仓库多一个只含它的提交，`raindown ws list` 列出 `ws/shop`，随后能用它建角色

#### Scenario: 角色不能新建
- **WHEN** 角色凭据请求 `POST /v1/workspaces`，或经网络入口调用工具 `ws_create`
- **THEN** 前者 403 `forbidden`，后者没有这个工具；没有文件也没有提交
