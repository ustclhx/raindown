import {
  type CreatedWorkspace,
  createWorkspace,
  createWorkspaceData,
  createWorkspaceRequest,
  ENDPOINTS,
  fail,
  ok,
  type Result,
  type WorkspaceInput,
} from '@raindown/core'
import { Hono } from 'hono'
import { endpointGuard, jsonBody, respond } from '../ledger/routes.ts'
import { fieldIssues } from '../ledger/tasks.ts'
import type { HubTokenStore } from '../server/tokens.ts'

/**
 * 新建项目（add-workspace-create）：`POST /v1/workspaces` 与网页 `/ui/projects/new` 共用这一个写入口，
 * 只给使用者本人。与角色、数据源文件的写入排在登记表的同一条写入队列里。
 */
export type CreateWorkspace = (input: WorkspaceInput) => Promise<Result<CreatedWorkspace>>

export function workspaceCreator(deps: {
  home: string
  tokens: Pick<HubTokenStore, 'exclusive'>
  /** 建好之后立即核对定时设置：引用这个项目的角色和数据源可能因此变成可用。 */
  onWritten: () => void
}): CreateWorkspace {
  return (input) =>
    deps.tokens.exclusive(async () => {
      const created = await createWorkspace(deps.home, input)
      if (created.ok) deps.onWritten()
      return created
    })
}

export function createWorkspaceRoutes(create: CreateWorkspace): Hono {
  const app = new Hono()
  app.post(ENDPOINTS['workspaces-create'].path, endpointGuard('workspaces-create'), async (c) => {
    const body = await jsonBody(c, false)
    if (!body.ok) return respond(c, body, createWorkspaceData)
    const req = createWorkspaceRequest.safeParse(body.data)
    if (!req.success) {
      const fields = fieldIssues(req.error.issues, body.data)
      return respond(
        c,
        fail(
          'usage',
          'invalid_arguments',
          `请求体不合法：${fields.map((f) => f.message).join('；')}`,
          fields,
        ),
        createWorkspaceData,
      )
    }
    const created = await create(req.data)
    return respond(
      c,
      created.ok ? ok({ workspace: created.data }) : created,
      createWorkspaceData,
      201,
    )
  })
  return app
}
