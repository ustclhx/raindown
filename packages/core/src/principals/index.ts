/**
 * 角色：能领任务的身份（add-role-claims D1）。界面、文档、命令行和接口路径里的"角色"都指它；
 * 代码里叫 principal，文件在 `config/principals/<标识>.yaml`，账本身份写成 `role:<标识>`。
 *
 * 托管任务用的执行配置（界面上叫"执行配置"）是另一回事，在 `roles.ts`、`role-templates.ts`，
 * 文件在 `config/roles/`。
 */

export * from './agent-config.ts'
export * from './brief.ts'
export * from './brief-layout.ts'
export * from './file.ts'
export * from './load.ts'
export * from './permits.ts'
export * from './role-events.ts'
export * from './trial.ts'
export * from './types.ts'
export * from './visibility.ts'
export * from './wake.ts'
export * from './write.ts'
