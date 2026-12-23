import {
  type DoctorOptions,
  formatDoctorReport,
  HubClient,
  ok,
  raindownHomeSource,
  resolveRaindownHome,
  runDoctor,
} from '@raindown/core'
import { nodeHubClientFromHome } from '@raindown/node'
import { defineCommand } from '../command.ts'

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
        managedTaskRoles: async () => {
          const listed = await new HubClient({ home, actor }).listTasks({
            kind: 'managed',
            limit: 500,
          })
          return listed.ok
            ? ok(
                listed.data.tasks.flatMap((t) =>
                  t.contract.kind === 'managed' ? [t.contract.role] : [],
                ),
              )
            : listed
        },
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
