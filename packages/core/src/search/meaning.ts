import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { byScore, type RankField } from './rank.ts'

/**
 * 按意思找（add-knowledge-finding design D6）：随仓库的小模型、切段、取向量、与按词的名次合并。
 *
 * 不联网，不碰数据库：算过的向量由调用方按段的摘要存取。模型用不了时按意思的一边是空的，检索只按词，照常返回。
 */

const MODEL_DIR = new URL('../../models/bge-small-zh-v1.5/', import.meta.url)
/** 模型最多看这么多词元（含头尾两个标记），超过的截掉。 */
const TOKENS_MAX = 512
/** 正文一段最多多少字。 */
const SEGMENT_MAX = 300

// ---------- 切段 ----------

/** 一条知识里的一段；向量按 `hash` 存取，内容没变就不重算。 */
export interface Segment {
  hash: string
  /** 送进模型的文字。 */
  text: string
  /** 这一段的原文，取片段用（正文段不含前面加的标题）。 */
  source: string
}

/** 单个段落太长时按字切开，不切坏一个字。 */
function pieces(paragraph: string): string[] {
  if (paragraph.length <= SEGMENT_MAX) return [paragraph]
  const chars = Array.from(paragraph)
  return Array.from({ length: Math.ceil(chars.length / SEGMENT_MAX) }, (_, i) =>
    chars.slice(i * SEGMENT_MAX, (i + 1) * SEGMENT_MAX).join(''),
  )
}

/** `fields` 按 `rankFieldsOf` 的顺序：标题、常见问法（一行一条）、摘要、正文。改切法要升索引版本。 */
export function segmentsOf(fields: readonly RankField[]): Segment[] {
  const [title = '', aliases = '', summary = '', body = ''] = fields.map((f) => f.text)
  const segment = (text: string, source: string): Segment => ({
    hash: createHash('sha256').update(text).digest('hex'),
    text,
    source,
  })
  const out = [segment(`${title}\n${summary}`, summary.trim() === '' ? title : summary)]
  for (const alias of aliases.split('\n')) if (alias.trim() !== '') out.push(segment(alias, alias))
  let buffer = ''
  const flush = () => {
    if (buffer.trim() !== '') out.push(segment(`${title}\n${buffer}`, buffer))
    buffer = ''
  }
  for (const piece of body.split(/\n+/).flatMap(pieces)) {
    if (buffer !== '' && buffer.length + piece.length > SEGMENT_MAX) flush()
    buffer += `${piece}\n`
  }
  flush()
  return out
}

// ---------- 模型 ----------

type Embed = (text: string) => Promise<Float32Array>

/** 按意思找用不了：为什么、怎么修（给本人看，写在 `doctor` 和中枢日志里）。 */
export interface MeaningProblem {
  reason: string
  hint: string
}

/** 推理库带着哪几种电脑的版本（onnxruntime-node 1.30）。 */
const SUPPORTED = ['darwin-arm64', 'linux-x64', 'linux-arm64', 'win32-x64', 'win32-arm64']

const RESTORE = 'git checkout -- packages/core/models'
const hintOf = (commands: string) => `在 Raindown 代码所在的文件夹运行 ${commands}，再重启 Raindown`

/** 组件（`bun install` 装的）打不开。其余加载失败都出在随仓库的模型文件上。 */
class LibraryError extends Error {}

function problemOf(err: unknown): MeaningProblem {
  if (!SUPPORTED.includes(`${process.platform}-${process.arch}`))
    return {
      reason: `小模型不支持这种电脑（${process.platform} ${process.arch}）`,
      hint: '其他功能不受影响。要按意思找，得把 Raindown 装在苹果芯片的 Mac 或 Linux 电脑上',
    }
  const { code, message = String(err) } = err as NodeJS.ErrnoException
  if (err instanceof LibraryError)
    return { reason: `运行小模型的组件打不开：${message}`, hint: hintOf('bun install') }
  if (code === 'ENOENT') return { reason: '小模型的文件缺了', hint: hintOf(RESTORE) }
  return { reason: `小模型的文件坏了：${message}`, hint: hintOf(RESTORE) }
}

/** 加载好以后算某一段时出错。原始报错里可能带出那段文字的内容，不转述。 */
const RUN_PROBLEM: MeaningProblem = {
  reason: '小模型算到一半出错，已经停用',
  hint: hintOf(`${RESTORE} 和 bun install`),
}

async function load(): Promise<Embed> {
  const json = async (name: string) =>
    JSON.parse(await readFile(new URL(name, MODEL_DIR), 'utf8')) as object
  const [vocabulary, config, model] = await Promise.all([
    json('tokenizer.json'),
    json('tokenizer_config.json'),
    readFile(new URL('model_quantized.onnx', MODEL_DIR)),
  ])
  const [{ Tokenizer }, ort] = await Promise.all([
    import('@huggingface/tokenizers'),
    import('onnxruntime-node'),
  ]).catch((err: unknown) => {
    throw new LibraryError((err as Error).message ?? String(err))
  })
  // 它自己往标准错误写的一律关掉：算的时候出错那一行里有词元编号，能反推出原文的字。
  ort.env.logLevel = 'fatal'
  const tokenizer = new Tokenizer(vocabulary, config)
  // 检索和中枢在同一个进程，只用一个线程，不和别的事抢。
  const session = await ort.InferenceSession.create(model, {
    executionProviders: ['cpu'],
    intraOpNumThreads: 1,
    interOpNumThreads: 1,
  })
  /**
   * 一次只算一段：这个压缩过的模型，一批里的文字会互相影响结果。凑成一批算，看不到的内容就会改变
   * 看得到的内容的向量，进而改变顺序。
   */
  return async (text) => {
    const all = tokenizer.encode(text).ids
    const ids = all.length <= TOKENS_MAX ? all : [...all.slice(0, TOKENS_MAX - 1), ...all.slice(-1)]
    const tensor = (values: BigInt64Array) => new ort.Tensor('int64', values, [1, ids.length])
    const output = await session.run({
      input_ids: tensor(BigInt64Array.from(ids, BigInt)),
      attention_mask: tensor(new BigInt64Array(ids.length).fill(1n)),
      token_type_ids: tensor(new BigInt64Array(ids.length)),
    })
    const hidden = output.last_hidden_state as unknown as { data: Float32Array; dims: number[] }
    // 第一个词元（[CLS]）的向量代表整段。
    const vector = hidden.data.slice(0, hidden.dims[2])
    const norm = Math.hypot(...vector)
    return vector.map((x) => x / norm)
  }
}

let loading: Promise<Embed | MeaningProblem> | undefined
let stopped: MeaningProblem | undefined
let onProblem: ((problem: MeaningProblem) => void) | undefined

/** 停用小模型：这个进程里不再用它，只告诉一次。 */
function stop(problem: MeaningProblem): MeaningProblem {
  if (stopped === undefined) {
    stopped = problem
    onProblem?.(problem)
  }
  return stopped
}

/** 第一次用时加载，同一进程只加载一次；加载或后来算的时候出过错就停用，不重试，重启后再试。 */
async function embedder(): Promise<Embed | MeaningProblem> {
  loading ??= load()
    .then(async (embed) => {
      await embed('试')
      return embed
    })
    .catch((err: unknown) => stop(problemOf(err)))
  const loaded = await loading
  return stopped ?? loaded
}

/** 小模型能不能用；能用是 null。会真的加载一次。 */
export async function meaningProblem(): Promise<MeaningProblem | null> {
  const loaded = await embedder()
  return typeof loaded === 'function' ? null : loaded
}

/** 小模型停用时告诉谁（中枢写一次日志）。 */
export function onMeaningProblem(tell: (problem: MeaningProblem) => void): void {
  onProblem = tell
}

/** 正在算的段：几次检索同时缺同一段时只算一遍。 */
const running = new Map<string, Promise<Float32Array>>()

function vectorOf(embed: Embed, segment: Segment): Promise<Float32Array> {
  const now = running.get(segment.hash)
  if (now) return now
  const next = embed(segment.text).finally(() => running.delete(segment.hash))
  running.set(segment.hash, next)
  return next
}

// ---------- 排序与合并 ----------

export interface MeaningHit {
  id: string
  /** 分数最高的那一段的原文。 */
  source: string
}

export interface MeaningRank {
  hits: MeaningHit[]
  /** 这次新算的向量，按段的摘要。 */
  fresh: Map<string, Float32Array>
}

const dot = (a: Float32Array, b: Float32Array): number => {
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += (a[i] as number) * (b[i] as number)
  return sum
}

/**
 * 按意思给这些条目排序：一条的分数是它各段里最高的余弦，同分按标识。`docs` 只能是读者看得到、符合过滤、现行的。
 * `stored` 按摘要取已经存着的向量，缺的现算。小模型用不了、算到一半出错或被停用时是空的；`stored` 自己的错误照常抛出。
 */
export async function rankByMeaning(
  query: string,
  docs: readonly { id: string; fields: readonly RankField[] }[],
  stored: (hashes: string[]) => ReadonlyMap<string, Float32Array>,
): Promise<MeaningRank> {
  const fresh = new Map<string, Float32Array>()
  if (docs.length === 0) return { hits: [], fresh }
  const embed = await embedder()
  if (typeof embed !== 'function') return { hits: [], fresh }
  const split = docs.map((d) => ({ id: d.id, segments: segmentsOf(d.fields) }))
  const known = stored(split.flatMap((d) => d.segments.map((s) => s.hash)))
  // 等的时候别的检索可能出了错、已经停用：这一份也丢掉，不再算下一段。
  const compute = (run: () => Promise<Float32Array>) =>
    run().then(
      (vector) => (stopped === undefined ? vector : null),
      () => {
        stop(RUN_PROBLEM)
        return null
      },
    )
  const nothing = { hits: [], fresh: new Map() }
  const target = await compute(() => embed(query))
  if (target === null) return nothing
  const scored: { id: string; score: number; source: string }[] = []
  for (const { id, segments } of split) {
    let best = { score: Number.NEGATIVE_INFINITY, source: '' }
    for (const s of segments) {
      let vector = known.get(s.hash) ?? fresh.get(s.hash)
      if (vector === undefined) {
        const computed = await compute(() => vectorOf(embed, s))
        if (computed === null) return nothing
        vector = computed
        fresh.set(s.hash, vector)
      }
      const score = dot(vector, target)
      if (score > best.score) best = { score, source: s.source }
    }
    scored.push({ id, ...best })
  }
  return { hits: scored.sort(byScore).map(({ id, source }) => ({ id, source })), fresh }
}

const MERGE_TOP = 50
const MERGE_BASE = 60

/**
 * 两边的名次等权合并：各取前 50 名，每条得分是 1/(60+名次) 之和。两边等权，同分很常见
 * （一条按词第一、按意思第二，另一条正好反过来）：按词排在前的在前，再按标识。
 * 按词排在 50 名以后的不参与合并（按意思排在前 50 也不计分），接在后面，免得要得多时反而少了对上词的。
 */
export function mergeRanks(
  byWord: readonly string[],
  byMeaning: readonly string[],
): { id: string; score: number }[] {
  const scores = new Map<string, number>()
  const tail = new Set(byWord.slice(MERGE_TOP))
  for (const ids of [byWord.slice(0, MERGE_TOP), byMeaning.slice(0, MERGE_TOP)])
    ids.forEach((id, rank) => {
      if (tail.has(id)) return
      scores.set(id, (scores.get(id) ?? 0) + 1 / (MERGE_BASE + rank))
    })
  byWord.forEach((id, rank) => {
    if (!scores.has(id)) scores.set(id, 1 / (MERGE_BASE + rank))
  })
  const wordRank = new Map(byWord.map((id, rank) => [id, rank]))
  const rankOf = (id: string) => wordRank.get(id) ?? byWord.length
  return [...scores]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || rankOf(a.id) - rankOf(b.id) || byScore(a, b))
}
