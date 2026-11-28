import type {Ingestor} from '../ingest/index.js'
import type {MemoryConfig} from '../model.js'
import type {HostContext} from '../types.js'
import {collectText, conclusionOf} from '../ingest/extract.js'
import {projectSlug} from '../paths.js'

interface SessionBuffer {
    turn: number
    cwd?: string
    users: string[]
    assistants: unknown[]
}

/**
 * 自动写入的事件挂载。
 *
 * ⚠️ `turn/*`、`step/*`、`compaction/*` 是**持久化 session 事件类型，不是同名 Cordis 事件**，
 * 只能监听 `session/event` 再判 `event.type`（官方文档明确警告过）。
 *
 * 这里只做"攒上下文 → 交给 Ingestor"；所有抽取/门控/决策都在 ingest 里，
 * 保证实时路径与会话导入路径共用同一套逻辑。
 */
export function registerIngest(ctx: HostContext, ingestor: Ingestor, config: MemoryConfig): () => void {
    if (typeof ctx.on !== 'function') return () => {
    }
    const disposers: Array<() => void> = []
    const buffers = new Map<string, SessionBuffer>()
    /** 本会话实际使用的模型；LLM 兜底抽取必须跟着会话走，不能猜默认值 */
    const sessionModels = new Map<string, { provider: string; model: string }>()

    /** 会话级 Map 上限：宿主没有稳定的 session-end 事件，防止长跑内存无界 */
    const SESSION_CACHE_LIMIT = 64
    const cap = <T>(map: Map<string, T>, key: string): void => {
        while (map.size > SESSION_CACHE_LIMIT) {
            const oldest = map.keys().next().value
            if (oldest === undefined || oldest === key) break
            map.delete(oldest)
        }
    }

    const bufferOf = (key: string): SessionBuffer => {
        let buffer = buffers.get(key)
        if (!buffer) {
            buffer = {turn: 0, users: [], assistants: []}
            buffers.set(key, buffer)
            cap(buffers, key)
        }
        return buffer
    }

    const flush = async (key: string, reason: 'turn' | 'rescue'): Promise<void> => {
        const buffer = buffers.get(key)
        if (!buffer || buffer.users.length === 0) return
        const snapshot = {...buffer, users: [...buffer.users], assistants: [...buffer.assistants]}
        const model = sessionModels.get(key)
        buffers.set(key, {turn: buffer.turn + 1, users: [], assistants: [], ...(buffer.cwd ? {cwd: buffer.cwd} : {})})
        try {
            const result = await ingestor.ingestTurn({
                sid: key,
                turn: snapshot.turn,
                ...(snapshot.cwd ? {cwd: snapshot.cwd} : {}),
                ...(model ? {model} : {}),
                userMessages: snapshot.users,
                assistantMessages: snapshot.assistants,
            })
            if (reason === 'rescue' && result.episodeId) {
                ctx.logger?.info?.(`[general-memory] compaction rescue → ${result.episodeId}`)
            }
        } catch (cause) {
            ctx.logger?.warn?.(`[general-memory] ingest failed: ${(cause as Error).message}`)
        }
    }

    disposers.push(
        ctx.on('session/event', ((session: unknown, event: { type?: string; data?: unknown }) => {
            // 与注入侧同样的约定：事件回调里抛错会污染宿主的事件分发，失败只影响"这次没记上"
            try {
                const key = sessionKeyOf(session)
                // 会话工作目录：导入来源按用户的 workspace 扫，宿主进程 cwd 指不到那儿
                const cwd = safeGet(session, 'cwd')
                if (typeof cwd === 'string' && cwd.length > 0) ingestor.noteWorkspaceCwd(cwd)
                const type = event?.type ?? ''
                const data = (event?.data ?? {}) as Record<string, unknown>

                if (type === 'model/selection' || type === 'request/header') {
                    const config = type === 'model/selection'
                        ? data
                        : (data.header as { config?: { provider?: unknown; model?: unknown } } | undefined)?.config
                    const provider = config?.provider
                    const model = config?.model
                    if (typeof provider === 'string' && provider && typeof model === 'string' && model) {
                        sessionModels.set(key, {provider, model})
                        cap(sessionModels, key)
                    }
                    return
                }
                if (type === 'turn/start') {
                    const buffer = bufferOf(key)
                    buffer.turn = typeof data.turn === 'number' ? data.turn : buffer.turn + 1
                    return
                }
                if (type === 'user/message') {
                    const text = collectText((data.message as unknown) ?? data)
                    if (text) bufferOf(key).users.push(text)
                    return
                }
                if (type === 'assistant/message') {
                    const buffer = bufferOf(key)
                    buffer.assistants.push(data.message ?? data)
                    // 记录 cwd，供项目作用域判断
                    if (!buffer.cwd) {
                        const current = safeGet(session, 'cwd')
                        if (typeof current === 'string') buffer.cwd = current
                    }
                    return
                }
                if (type === 'turn/end') {
                    void flush(key, 'turn')
                    return
                }
                if (type === 'compaction/start') {
                    // 压缩会永久丢掉这些消息 → 先抢救成 episode，再让 ingest 决定要不要升为长期记忆
                    void flush(key, 'rescue')
                    return
                }
                if (type === 'compaction/summary') {
                    const summary = collectText(data.summary ?? data)
                    const cwd = safeGet(session, 'cwd')
                    if (summary) {
                        void ingestor.episodes.append(typeof cwd === 'string' ? projectSlug(cwd) : '_global', {
                            sid: key,
                            turn: 0,
                            topic: '(compaction summary)',
                            user: '',
                            outcome: conclusionOf(summary) || summary.slice(0, 120),
                            src: 'model-inferred',
                        })
                    }
                }
            } catch (cause) {
                ctx.logger?.warn?.(`[general-memory] ingest event skipped: ${(cause as Error).message}`)
            }
        }) as never) as () => void,
    )

    // 待确认提议的超时清理（15s 未操作 → 静默 NOOP）。
    // 优先用宿主的 timer 服务（随 ctx 自动回收），拿不到再退回全局 setInterval。
    if (config.ingest.writeMode === 'suggest') {
        const timerService = ctx.get('timer') as { interval?: (fn: () => void, ms: number) => () => void } | undefined
        const sweep = (): void => {
            void ingestor.sweepPending().catch(() => {
            })
        }
        if (typeof timerService?.interval === 'function') {
            disposers.push(timerService.interval(sweep, 5000))
        } else {
            const timer = setInterval(sweep, 5000)
            if (typeof timer === 'object' && timer !== null && 'unref' in timer) (timer as { unref(): void }).unref()
            disposers.push(() => clearInterval(timer as unknown as ReturnType<typeof setInterval>))
        }
    }

    return () => {
        for (const dispose of disposers) dispose()
        buffers.clear()
        sessionModels.clear()
    }
}

function sessionKeyOf(session: unknown): string {
    if (typeof session === 'string') return session
    const id = safeGet(session, 'id')
    return typeof id === 'string' ? id : 'default'
}

/** Cordis Context 上读未 inject 的属性会抛错：读不到就当没有 */
function safeGet(value: unknown, key: string): unknown {
    if (typeof value !== 'object' || value === null) return undefined
    try {
        return (value as Record<string, unknown>)[key]
    } catch {
        return undefined
    }
}
