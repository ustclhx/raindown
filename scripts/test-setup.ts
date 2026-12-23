import { join } from 'node:path'

/**
 * 测试不读本机的 git 配置：本机有提交人、自动检查的机器上没有，漏写提交人的测试会只在那边失败。
 * 报 "no email was given and auto-detection is disabled" 时，在测试里给 `git commit` 加
 * `-c user.name=测试 -c user.email=test@example.invalid`。
 */
process.env.GIT_CONFIG_GLOBAL = join(import.meta.dir, 'test-gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'
