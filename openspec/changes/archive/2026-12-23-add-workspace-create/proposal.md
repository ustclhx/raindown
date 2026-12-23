# Proposal

## Why

初始化之后第一步就是建项目，但现在没有建项目的命令，网页写"网页上不能新建项目"，手写文件的格式也没有说明。照着现有提示走的人只能对着 `raindown doctor` 的报错一项项补，其中还有英文原文；手写的文件也不会像建角色那样留下提交。

## What Changes

- 命令 `raindown ws create <标识> --name <名称> --description <一句话> --repo <完整路径>`（`--repo` 可重复；`--kind function` 时可不写）。
- 网页 `/ui/projects/new`，入口在项目列表页；还没有自己的项目时，空状态直接指向它。
- 两边共用中枢的一个写入口 `POST /v1/workspaces`，只给使用者本人；写法与新建角色相同（排他写入、只提交这一个文件、提交失败撤回）。
- 生成的文件写上 `supervisor.enabled: false`：缺省是开的，会用到模型额度，不该因为建一个项目就打开。
- 手写的项目文件写错时，`raindown doctor` 与 `raindown ws list` 用中文说明原因，不出现校验库的英文原文。
- 指到不存在的项目时，提示指向新命令或新页面。

## 不做

- 修改、改名、删除项目。
- 相对路径或 `~` 开头的仓库路径（手写文件里照旧能用）。

## Impact

- 规格：resource-registry、task-board-web、policy-engine。
- 代码：`packages/core`（写入函数、操作、协议、提示）、`packages/hub`（接口、网页）。
