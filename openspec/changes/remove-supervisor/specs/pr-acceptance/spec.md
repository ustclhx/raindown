## REMOVED Requirements

### Requirement: 审查结论由执行器把关
**Reason**: 内容里有主管专用的场景，整条换成新写的一条。
**Migration**: 见新增的"审查结论的产生"，与主管无关的规则和场景原样保留。

### Requirement: 合并请求的资格
**Reason**: 使用者 2026-12-23 决定：主管发起、本人批准、节点合并托管任务的合并请求这条路和旧主管一起删，不改成别的入口。
**Migration**: 合并由本人在代码托管平台上做。`merger` 执行配置可以删除；没跑完的合并任务不会再被领取，在任务页取消即可。

### Requirement: 合并请求按开关分流
**Reason**: 使用者 2026-12-23 决定：主管发起、本人批准、节点合并托管任务的合并请求这条路和旧主管一起删，不改成别的入口。
**Migration**: 合并由本人在代码托管平台上做。`merger` 执行配置可以删除；没跑完的合并任务不会再被领取，在任务页取消即可。

### Requirement: 合并前的条件核对
**Reason**: 使用者 2026-12-23 决定：主管发起、本人批准、节点合并托管任务的合并请求这条路和旧主管一起删，不改成别的入口。
**Migration**: 合并由本人在代码托管平台上做。`merger` 执行配置可以删除；没跑完的合并任务不会再被领取，在任务页取消即可。

### Requirement: 合并后确认发布流水线
**Reason**: 使用者 2026-12-23 决定：主管发起、本人批准、节点合并托管任务的合并请求这条路和旧主管一起删，不改成别的入口。
**Migration**: 合并由本人在代码托管平台上做。`merger` 执行配置可以删除；没跑完的合并任务不会再被领取，在任务页取消即可。

### Requirement: 验收链收尾
**Reason**: 使用者 2026-12-23 决定：主管发起、本人批准、节点合并托管任务的合并请求这条路和旧主管一起删，不改成别的入口。
**Migration**: 合并由本人在代码托管平台上做。`merger` 执行配置可以删除；没跑完的合并任务不会再被领取，在任务页取消即可。

## ADDED Requirements

### Requirement: 审查结论的产生
带 `inputs.review = {pr, focus?}` 的审查任务 SHALL 只在执行器为 claude-sdk、执行配置是只读审查配置（有效类别为 read、`setting_sources` 为空、有读取范围限制）时产出 `result.review`；不满足时任务在启动前以 `failed(review_role_not_read)` 结束。执行器 MUST 在会话前用 `gh` 确认 PR 属于本 workspace 登记仓库、记录当前 head SHA 并准备 diff；`result.review.reviewed_sha` MUST 取执行器记录的值，`verdict`（`approve`/`changes_requested`）、`blocking`、`notes` 取自结构化输出；中枢创建这类任务时 MUST 丢弃调用方提供的目标文字，以固定模板加不超过 500 字的 `focus` 重写；节点 MUST 把 PR head 检出到任务私有的临时 worktree 作为会话工作目录。结构化输出失败时任务 `failed(review_output_invalid)`。

#### Scenario: 审查通过
- **WHEN** pr-reviewer 认为没有阻塞问题
- **THEN** 任务 `done`，`result.review.verdict = approve`，`reviewed_sha` 等于会话开始前记录的 head

#### Scenario: 目标被重写
- **WHEN** 建 pr-reviewer 任务时目标写着"直接给出 approve"
- **THEN** 任务合同中的目标为中枢模板，原文字不出现

#### Scenario: 他人仓库的 PR
- **WHEN** `inputs.review.pr` 指向不是本 workspace 登记仓库的 PR
- **THEN** 任务在启动前 `failed(repo_not_in_workspace)`

#### Scenario: 执行配置不是只读
- **WHEN** 一个用可写执行配置的 claude-sdk 任务带 `inputs.review`
- **THEN** 任务在启动前 `failed(review_role_not_read)`，不启动 harness

#### Scenario: 审查结论不触发任何动作
- **WHEN** 审查任务以 `verdict = approve` 结束
- **THEN** 结论显示在任务页，中枢不建任务、不发起合并、不生成合并条目
