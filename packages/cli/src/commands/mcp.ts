import { ok } from '@raindown/core'
import {
  checkMcpActor,
  RaindownMcpConfigError,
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
    '以 stdio 传输启动 MCP 服务：--role <标识> 以角色身份接入；否则用 --actor 写明是哪个工具',
  usage: 'mcp --role <标识> | mcp --actor <name> [--workspace <ws>]',
  roleSession: true,
  options: {
    role: {
      type: 'string',
      description:
        '以这个角色的身份接入（凭据从 RAINDOWN_HUB_TOKEN_FILE 指向的文件读取）；不能和 --actor、--workspace 一起用',
    },
    workspace: {
      type: 'string',
      description: '绑定 workspace：写类操作只能作用于它',
    },
  },
  run: async ({ actor, actorGiven, options, role }) => {
    if (role !== undefined) return serve(() => startRoleStdioServer({ role }))
    const bad = checkMcpActor(actorGiven ? actor : undefined)
    if (bad) return { ok: false, error: bad }
    const binding =
      typeof options.workspace === 'string' ? { workspace: options.workspace } : undefined
    return serve(() => startStdioServer({ actor, ...(binding ? { binding } : {}) }))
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
