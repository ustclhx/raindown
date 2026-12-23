import {
  type DoctorOptions,
  formatDoctorReport,
  HubClient,
  ok,
  type Result,
  raindownHomeSource,
  resolveRaindownHome,
  runDoctor,
} from '@raindown/core'
import { nodeHubClientFromHome } from '@raindown/node'
import { defineCommand } from '../command.ts'

const PAGE = 500

/** 账本里的托管任务用过哪些执行配置：一页一页查完。中途查不下去时，已经查到的照样算。 */
export async function managedTaskRoles(
  client: Pick<HubClient, 'listTasks'>,
): Promise<Result<string[]>> {
  const roles = new Set<string>()
  for (let offset = 0; ; offset += PAGE) {
    const listed = await client.listTasks({ kind: 'managed', limit: PAGE, offset })
    if (!listed.ok) return roles.size > 0 ? ok([...roles]) : listed
    for (const { contract } of listed.data.tasks)
      if (contract.kind === 'managed') roles.add(contract.role)
    if (listed.data.tasks.length < PAGE) return ok([...roles])
  }
}

export const createDoctorCommand = (options: DoctorOptions = {}) =>
  defineCommand({
    name: 'doctor',
    summary: '检查 raindown-home、git 仓库、密钥扫描钩子、外部工具与节点的隔离自检结果',
    run: ({ actor }) => {
      const home = resolveRaindownHome(process.env)
      // 中枢状态最多读一次：叫醒密钥与角色固定值冲突共用同一份结果。
      let read: ReturnType<HubClient['status']> | undefined
      const status = () => {
        read ??= new HubClient({ home, actor }).status()
        return read
      }
      return runDoctor(home, raindownHomeSource(process.env), {
        // 隔离自检结果由节点上报到中枢，doctor 经中枢读取汇总；中枢不可用时只给提示。
        isolationNodes: async () => {
          const client = await nodeHubClientFromHome(home)
          return client.ok ? client.data.listNodes() : client
        },
        // 账本里的托管任务用过哪些执行配置；中枢不可用时只按执行配置文件判断。
        managedTaskRoles: () => managedTaskRoles(new HubClient({ home, actor })),
        // 叫醒引用的密钥（add-bot-access D17）只在本人的中枢状态里；中枢没运行时报"未知"。
        hubStatus: status,
        // 角色文件与第一次签发时固定的值不一致（add-observations-and-triage D11）：同一次状态读取。
        roleConflicts: status,
        ...options,
      })
    },
    human: formatDoctorReport,
  })

export const doctorCommand = createDoctorCommand()
