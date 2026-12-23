import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 测试不读本机的 git 配置：本机有提交人、自动检查的机器上没有，漏写提交人的测试会只在那边失败。
 * 报 "no email was given and auto-detection is disabled" 时，在测试里给 `git commit` 加
 * `-c user.name=测试 -c user.email=test@example.invalid`。
 */
process.env.GIT_CONFIG_GLOBAL = join(import.meta.dir, 'test-gitconfig')
process.env.GIT_CONFIG_NOSYSTEM = '1'

// 即使从已配置数据目录的终端启动，漏设目录的测试也只能用临时目录。
const testRoot = mkdtempSync(join(tmpdir(), 'raindown-test-'))
process.env.HOME = testRoot
process.env.RAINDOWN_HOME = join(testRoot, 'raindown-home')
delete process.env.FLOW_HOME
process.once('exit', () => rmSync(testRoot, { recursive: true, force: true }))
