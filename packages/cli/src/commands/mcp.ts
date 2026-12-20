import { LEASE_TOKEN_FILE_ENV, ok, readRaindownEnv } from '@raindown/core'
import {
  checkMcpActor,
  RaindownMcpConfigError,
  resolveMcpBinding,
  type StdioServerHandle,
  startRoleStdioServer,
  startStdioServer,
} from '@raindown/mcp'
import { defineCommand } from '../command.ts'

/**
 * `raindown mcp --actor <name>`：以 stdio 传输启动 MCP 服务（knowledge-access "两种接口等价"）。
 * `raindown mcp --role <标识>`：角色会话（add-role-claims D7），只代表这个角色，凭据只来自
 * `RAINDOWN_HUB_TOKEN_FILE`；凭据缺失或中枢没开时照常启动，在每次调用里说明原因。
 * 服务运行期间 stdout 只能输出协议消息，因此日志一律改走 stderr；客户端断开后正常退出。
 */
export const mcpCommand = defineCommand({
  name: 'mcp',
  summary:
    '以 stdio 传输启动 MCP 服务：--role <标识> 以角色身份接入；否则按派工或唤醒绑定暴露工具（需要 --actor）',
  usage: 'mcp --role <标识> | mcp --actor <name> [--task <id>] [--workspace <ws>] [--reply-only]',
  roleSession: true,
  options: {
    role: {
      type: 'string',
      description:
        '以这个角色的身份接入（凭据从 RAINDOWN_HUB_TOKEN_FILE 指向的文件读取）；不能和 --actor、--workspace、--task、--reply-only 一起用',
    },
    workspace: {
      type: 'string',
      description: '绑定 workspace：写类操作只能作用于它（supervisor 会话，由节点注入）',
    },
    task: {
      type: 'string',
      description: '核对派工绑定任务；唤醒会话中作为 task_create_managed 的默认 parent',
    },
    'reply-only': {
      type: 'boolean',
      description: 'reply 唤醒：只放行只读操作（中枢仍是最终裁决）',
    },
  },
  run: async ({ actor, actorGiven, options, role }) => {
    if (role !== undefined) return serve(() => startRoleStdioServer({ role }))
    const bad = checkMcpActor(actorGiven ? actor : undefined)
    if (bad) return { ok: false, error: bad }
    const str = (v: unknown) => (typeof v === 'string' ? v : undefined)
    const bindingOptions = {
      workspace: str(options.workspace),
      task: str(options.task),
      replyOnly: options['reply-only'] === true,
    }
    // worker 的 --task 可以单独给出，workspace 由中枢按派工凭证核定。
    if (!readRaindownEnv(LEASE_TOKEN_FILE_ENV)) {
      const bound = resolveMcpBinding(bindingOptions)
      if (!bound.ok) return { ok: false, error: bound.error }
    }
    return serve(() => startStdioServer({ actor, binding: bindingOptions }))
  },
  human: () => '',
})

/** 启动服务并等到客户端断开；启动参数错误按用法错误返回。 */
async function serve(start: () => Promise<StdioServerHandle>) {
  // 防御：任何误用 console.log 的代码都不能污染协议通道。
  console.log = console.error
  console.info = console.error
  console.debug = console.error
  try {
    const { closed } = await start()
    await closed
    return ok(null)
  } catch (err) {
    if (err instanceof RaindownMcpConfigError) return { ok: false as const, error: err.error }
    throw err
  }
}
