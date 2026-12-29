import { type ReactNode, useId } from 'react'
import { cn } from '../cn.ts'
import { Disclosure } from '../components/disclosure.tsx'
import {
  type Box,
  type CanvasBlock,
  type CanvasEdit,
  type CanvasModel,
  type CanvasPage,
  type CanvasSeat,
  type CanvasStep,
  EDIT_LABEL,
  editsOf,
  layoutFlow,
  pageFitsRow,
  SHARED_TITLE,
  sharedText,
} from './flow-layout.ts'
import { StatusText } from './status.tsx'

export type {
  CanvasEdit,
  CanvasModel,
  CanvasPage,
  CanvasRead,
  CanvasSeat,
  CanvasStatus,
  CanvasStep,
} from './flow-layout.ts'

/**
 * 流程图（add-playbook-flows F11）：只看不改，没有按钮。宽屏是一张横着的图，放不下时在自己的框里横向滚动；手机上换成
 * 竖着的一列，内容一样。
 */

const note = cn('text-note text-muted-foreground')

const Place = ({ box, children }: { box: Box; children: ReactNode }) => (
  <foreignObject
    x={box.x}
    y={box.y}
    width={box.w}
    height={box.h}
    className="overflow-visible text-body"
  >
    {children}
  </foreignObject>
)

const SeatText = ({ seat }: { seat: CanvasSeat }) => (
  <>
    <span className={cn(note, 'block truncate')}>{seat.who}</span>
    {seat.status ? (
      <span className="block pt-0.5">
        <StatusText {...seat.status} />
      </span>
    ) : null}
    {seat.notes.map((n) => (
      <span key={n} className={cn(note, 'line-clamp-2 wrap-anywhere')}>
        {n}
      </span>
    ))}
  </>
)

/** 读屏念的先后：看得见的人看线。 */
function relation(step: CanvasStep, nOf: (id: string) => number): string {
  const after = step.after.map((id) => `第 ${nOf(id)} 步`).join('、')
  return [
    after === '' ? '' : `接在${after}后面。`,
    step.back ? `${step.back.text}，退回第 ${nOf(step.back.to)} 步。` : '',
  ].join('')
}

const divided = cn('mt-2 block border-t border-border pt-2')

/** 几份各去各的地方时各点各的；都去同一处的整张卡片能点。 */
const StepCard = ({ step, says }: { step: CanvasStep; says: string }) => {
  const many = new Set(step.seats.map((s) => s.href)).size > 1
  const inside = (
    <>
      <span className={cn(note, 'flex justify-between gap-2')}>
        <span>第 {step.n} 步</span>
        {step.note ? <span>{step.note}</span> : null}
      </span>
      <span className="line-clamp-2 font-medium wrap-anywhere text-foreground">{step.title}</span>
      <span className="sr-only">{says}</span>
      {step.seats.map((s, i) =>
        many ? (
          <a key={i} href={s.href} className={cn(divided, 'focus-ring')}>
            <SeatText seat={s} />
          </a>
        ) : (
          <span key={i} className={divided}>
            <SeatText seat={s} />
          </span>
        ),
      )}
      {step.status ? (
        <span className={divided}>
          <StatusText {...step.status} />
        </span>
      ) : null}
      {step.lines.length > 0 ? (
        <span className={divided}>
          {step.lines.map((l) => (
            <span key={l} className={cn(note, 'line-clamp-2 wrap-anywhere')}>
              {l}
            </span>
          ))}
        </span>
      ) : null}
    </>
  )
  const look = cn(
    'block h-full rounded-card border p-3',
    step.now ? 'border-selected-border bg-selected' : 'border-border-strong bg-card',
  )
  const data = { 'data-canvas-step': step.id, 'data-canvas-now': step.now ? '' : undefined }
  return many ? (
    <div className={look} {...data}>
      {inside}
    </div>
  ) : (
    <a href={step.seats[0]?.href ?? step.href} className={cn(look, 'focus-ring')} {...data}>
      {inside}
    </a>
  )
}

const EditLine = ({
  edit,
  from,
  title,
}: {
  edit: CanvasEdit
  /** 几步都提议改同一页时写明是哪一步。 */
  from: number | null
  title?: string
}) => (
  <span className="flex min-w-0 items-center gap-1 text-note text-muted-foreground">
    {title ? (
      <span className="min-w-0 truncate text-foreground">
        {EDIT_LABEL[0]}
        {title}
      </span>
    ) : null}
    {from === null ? null : <span className="shrink-0">第 {from} 步</span>}
    <span className="min-w-0">
      <a href={edit.href} className="rounded-tag focus-ring" data-canvas-edit={edit.page}>
        <StatusText {...edit.status} />
      </a>
    </span>
  </span>
)

const Edits = ({
  model,
  page,
  titled,
}: {
  model: CanvasModel
  page: CanvasPage
  titled: boolean
}) => {
  const all = editsOf(model, page.id)
  const several = new Set(all.map(({ step }) => step.id)).size > 1
  return all.map(({ step, edit }) => (
    <span key={edit.href} className="block pt-1">
      <EditLine
        edit={edit}
        from={several ? step.n : null}
        {...(titled ? { title: page.title } : {})}
      />
    </span>
  ))
}

const Block = ({ model, block }: { model: CanvasModel; block: CanvasBlock }) => {
  const norms = new Set(
    model.steps
      .flat()
      .filter((s) => s.reads.length > 0)
      .map((s) => s.norms),
  )
  const [same] = norms.size === 1 ? norms : []
  return (
    <div
      className={cn(
        'h-full rounded-control border border-dashed border-border-strong bg-card px-3 py-2',
        !block.shared && 'flex flex-col gap-6',
      )}
      data-canvas-pages={block.shared ? 'shared' : 'own'}
    >
      {block.shared ? (
        <>
          {same ? <span className={cn(note, 'float-right pl-3')}>另带 {same} 条规范</span> : null}
          <span className="font-medium">{SHARED_TITLE}</span>{' '}
          {block.pages.map((p, i) => (
            <span key={p.id}>
              {i > 0 ? '、' : ' '}
              <a href={p.href} className="rounded-tag focus-ring" data-canvas-page={p.id}>
                {sharedText(p)}
              </a>
            </span>
          ))}
          {block.pages.map((p) => (
            <Edits key={p.id} model={model} page={p} titled />
          ))}
        </>
      ) : (
        block.pages.map((p) => (
          <div key={p.id} className="min-w-0">
            <a
              href={p.href}
              className={cn(
                // 触屏上往上多占一截，够 44 像素。
                'min-w-0 rounded-tag focus-ring touch:-mt-6 touch:pt-6',
                pageFitsRow(p) ? 'flex items-center justify-between gap-2' : 'block',
              )}
              data-canvas-page={p.id}
            >
              <span className="block truncate font-medium">{p.title}</span>
              {p.version ? <span className={cn(note, 'block shrink-0')}>{p.version}</span> : null}
            </a>
            <Edits model={model} page={p} titled={false} />
          </div>
        ))
      )}
    </div>
  )
}

const End = ({ title, note: more, status }: CanvasModel['end']) => (
  <div className="flex h-full flex-col items-center justify-center rounded-card border border-border bg-muted px-2 text-center">
    <span className="font-medium">{title}</span>
    {status ? <StatusText {...status} /> : null}
    {more ? <span className={cn(note, 'line-clamp-2 whitespace-pre-line')}>{more}</span> : null}
  </div>
)

const Drawing = ({ model, pages }: { model: CanvasModel; pages: boolean }) => {
  const arrow = `arrow${useId().replaceAll(/\W/g, '')}`
  const at = layoutFlow(model, pages)
  const nOf = (id: string) => model.steps.flat().find((s) => s.id === id)?.n ?? 0
  return (
    // biome-ignore lint/a11y/noSvgWithoutTitle: 里面是能念的文字和链接，不是一张图片
    <svg width={at.width} height={at.height} className="mx-auto block shrink-0 overflow-visible">
      <defs>
        <marker
          id={arrow}
          viewBox="0 0 8 8"
          refX="7"
          refY="4"
          markerWidth="7"
          markerHeight="7"
          markerUnits="userSpaceOnUse"
          orient="auto"
        >
          <path d="M0 0l8 4-8 4z" className="fill-icon" />
        </marker>
      </defs>
      {/* biome-ignore lint/a11y/noAriaHiddenOnFocusable: 里面只有线，没有能聚焦的 */}
      <g aria-hidden="true" className="fill-none stroke-icon" strokeWidth="1.5">
        {at.lines.map((l) => (
          <path
            key={`${l.kind} ${l.d}`}
            d={l.d}
            data-canvas-line={l.kind}
            markerEnd={`url(#${arrow})`}
            {...(l.kind === 'page' ? { strokeDasharray: '5 4' } : {})}
          />
        ))}
      </g>
      <Place box={at.start}>
        <End {...model.start} />
      </Place>
      {at.blocks.map((b) => (
        <Place key={`${b.box.x} ${b.box.y}`} box={b.box}>
          <Block model={model} block={b} />
        </Place>
      ))}
      {at.cards.map(({ step, box }) => (
        <Place key={step.id} box={box}>
          <StepCard step={step} says={relation(step, nOf)} />
        </Place>
      ))}
      <g
        className="pointer-events-none fill-muted-foreground stroke-card text-note"
        strokeWidth="4"
        strokeLinejoin="round"
        paintOrder="stroke"
      >
        {at.labels.map((l) => (
          <text key={`${l.x} ${l.y}`} x={l.x} y={l.y} textAnchor={l.anchor}>
            {l.text}
          </text>
        ))}
      </g>
      <Place box={at.end}>
        <End {...model.end} />
      </Place>
    </svg>
  )
}

/** 图下面写明两种线各是什么。 */
const Key = ({ pages, edits }: { pages: boolean; edits: boolean }) => (
  <div className={cn(note, 'flex flex-wrap gap-x-6 gap-y-2 border-t border-border px-4 py-3')}>
    <KeyLine>先后</KeyLine>
    {pages ? <KeyLine dashed>{edits ? '读哪几页、改哪几页' : '读哪几页'}</KeyLine> : null}
    {pages && edits ? <span data-canvas-sourced="">只画写明了出处的修改</span> : null}
  </div>
)
const KeyLine = ({ dashed, children }: { dashed?: boolean; children: ReactNode }) => (
  <span className="flex items-center gap-2">
    <svg width="32" height="8" aria-hidden="true" className="stroke-icon" strokeWidth="1.5">
      <path d="M0 4h32" {...(dashed ? { strokeDasharray: '5 4' } : {})} />
    </svg>
    {children}
  </span>
)

// ---------- 手机 ----------

const link = cn('flex min-h-touch flex-col justify-center rounded-tag focus-ring')

const StepPages = ({ model, step }: { model: CanvasModel; step: CanvasStep }) => {
  const pageOf = (id: string) => model.pages.find((p) => p.id === id)
  return (
    <Disclosure summary="资料">
      <ul className="flex flex-col border-l border-dashed border-icon pl-3">
        {step.reads.map((r) => {
          const p = pageOf(r.page)
          return p === undefined ? null : (
            <li key={r.page}>
              <a href={p.href} className={link} data-canvas-page={p.id}>
                <span className="wrap-anywhere">{sharedText(p)}</span>
                <span className={note}>{r.state}</span>
              </a>
            </li>
          )
        })}
        {step.edits.map((e) => (
          <li key={e.href}>
            <a href={e.href} className={cn(link, 'py-1')} data-canvas-edit={e.page}>
              <span className="wrap-anywhere">
                {EDIT_LABEL[0]}
                {pageOf(e.page)?.title}
              </span>
              <span className={note}>{EDIT_LABEL[1]}</span>
              <StatusText {...e.status} />
            </a>
          </li>
        ))}
      </ul>
      {step.norms > 0 ? <p className={cn(note, 'pt-2')}>另带 {step.norms} 条规范</p> : null}
    </Disclosure>
  )
}

const Listed = ({ model }: { model: CanvasModel }) => {
  const nOf = (id: string) => model.steps.flat().find((s) => s.id === id)?.n ?? 0
  const card = cn('rounded-card bg-card px-4 py-3 shadow-card')
  const line = <div aria-hidden="true" className="ml-6 h-6 w-0 border-l border-icon" />
  return (
    <ol className="flex flex-col md:hidden" data-canvas-list="">
      <li>
        <div className={card}>
          <span className="font-medium">{model.start.title}</span>{' '}
          <span className={note}>{model.start.note}</span>
        </div>
        {line}
      </li>
      {model.steps.map((column) => (
        <li key={column.map((s) => s.id).join()}>
          {column.length > 1 ? <p className={cn(note, 'pb-2')}>这几步同时做</p> : null}
          <ul className="flex flex-col gap-2">
            {column.map((s) => {
              const text = (
                <>
                  <span className={cn(note, 'flex justify-between gap-2')}>
                    <span>第 {s.n} 步</span>
                    {s.note ? <span>{s.note}</span> : null}
                  </span>
                  <span className="font-medium wrap-anywhere">{s.title}</span>
                  {s.status ? <StatusText {...s.status} /> : null}
                </>
              )
              return (
                <li
                  key={s.id}
                  className={cn(card, s.now && 'bg-selected')}
                  data-canvas-step={s.id}
                  data-canvas-now={s.now ? '' : undefined}
                >
                  {s.seats.length === 0 ? (
                    <a href={s.href} className={link}>
                      {text}
                    </a>
                  ) : (
                    <>
                      <div className="flex flex-col">{text}</div>
                      <div className={cn('grid gap-x-4', s.seats.length > 1 && 'grid-cols-2')}>
                        {s.seats.map((x, i) => (
                          <a key={i} href={x.href} className={cn(link, 'py-1')}>
                            <SeatText seat={x} />
                          </a>
                        ))}
                      </div>
                    </>
                  )}
                  {s.lines.map((l) => (
                    <p key={l} className={cn(note, 'wrap-anywhere')}>
                      {l}
                    </p>
                  ))}
                  {s.back ? (
                    <p className={note}>
                      {s.back.text}，退回第 {nOf(s.back.to)} 步
                    </p>
                  ) : null}
                  {s.reads.length + s.edits.length > 0 ? (
                    <StepPages model={model} step={s} />
                  ) : null}
                </li>
              )
            })}
          </ul>
          {line}
        </li>
      ))}
      <li>
        <div className={cn(card, 'flex flex-wrap items-center gap-x-2')}>
          <span className="font-medium">{model.end.title}</span>
          {model.end.status ? <StatusText {...model.end.status} /> : null}
          <span className={note}>{model.end.note}</span>
        </div>
      </li>
    </ol>
  )
}

export interface FlowCanvasProps {
  model: CanvasModel
  /** 宽屏上画不画资料；手机上收在每一步里，不受它影响。 */
  pages: boolean
}

/** 流程图：宽屏横着画，手机竖着列。 */
export function FlowCanvas({ model, pages }: FlowCanvasProps) {
  const edits = model.steps.flat().some((s) => s.edits.length > 0)
  return (
    <div data-canvas="">
      <div className="hidden rounded-card bg-card text-body text-foreground shadow-card md:block">
        <section
          aria-label="流程图"
          // biome-ignore lint/a11y/noNoninteractiveTabindex: 能滚动的框要能用键盘滚
          tabIndex={0}
          className="flex overflow-x-auto px-4 py-6 focus-ring"
        >
          <Drawing model={model} pages={pages} />
        </section>
        <Key pages={pages} edits={edits} />
      </div>
      <Listed model={model} />
      {edits ? <p className={cn(note, 'pt-2 md:hidden')}>只列写明了出处的修改</p> : null}
    </div>
  )
}
