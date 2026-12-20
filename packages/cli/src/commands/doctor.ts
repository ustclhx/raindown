import {
  type DoctorOptions,
  formatDoctorReport,
  HubClient,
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
      return runDoctor(home, raindownHomeSource(process.env), {
        // 隔离自检结果由节点上报到中枢，doctor 经中枢读取汇总；中枢不可用时只给提示。
        isolationNodes: async () => {
          const client = await nodeHubClientFromHome(home)
          return client.ok ? client.data.listNodes() : client
        },
        // 叫醒引用的密钥（add-bot-access D17）只在本人的中枢状态里；中枢没运行时报"未知"。
        hubStatus: () => new HubClient({ home, actor }).status(),
        ...options,
      })
    },
    human: formatDoctorReport,
  })

export const doctorCommand = createDoctorCommand()
