import type {MemoryService} from '../api.js'
import type {HostContext} from '../types.js'
import type {Entry, MemoryConfig} from '../model.js'
import {renderAlwaysLayer} from '../recall.js'
import {projectSlug} from '../paths.js'
import path from 'node:path'

/**
 * 注入管线。两条通道，刻意分开：
 *
 * 1. 常驻层 → `ctx.systemPrompt.context()`。**不用 `section()`**：section 改动会触发
 *    system prompt 面替换，直接击穿 DeepSeek 前缀缓存；context 是 cache-safe 的，
 *    仅在内容变化或 compaction 移除后追加一条 durable 快照。
 * 2. 目录层 → `agent/pre-step` waterfall 改写 messages。**不落盘为新 session 事件**，
 *    所以不会膨胀会话日志。
 *
 * ⚠️ `turn/*`、`compaction/*` 是持久化 session 事件类型，不是同名 Cordis 事件，
 * 必须监听 `session/event` 再判 `event.type`。
 */
export function registerInjection(ctx: HostContext, api: MemoryService, config: MemoryConfig): () => void {
    if (!config.inject.enabled) return () => {
    }
    const disposers: Array<() => void> = []

    // --- 常驻层 -------------------------------------------------------------
    let alwaysText = ''
    let alwaysDispose: (() => void) | null = null
    /**
     * 目录层文本的投递。
     *
     * 硬约束（0.4.2 的事故根因）：`payload.agent` 是 Cordis Context，读取它上面
     * **未 inject 的属性会抛错**（`cordis/src/reflect.ts`: `cannot get property "X"
     * without inject`），而这个异常会从 `agent/pre-step` 冒泡成"本轮运行失败"。
     * 曾经为了"按会话精确投递"去读 `agent.scope`，直接把每个 turn 打挂。
     *
     * 所以这里只用**普通数据字段**做关联：
     *   - `context.signal` / `payload.signal`：同一次请求的同一个 AbortSignal 实例，
     *     用 WeakMap 精确对应，且随 GC 自动回收；
     *   - 会话 id（从 agent 上安全读取，取不到就跳过）；
     *   - 最近一次 pre-step 的文本作为兜底。
     * 任何读取失败都只意味着"这轮退回兜底"，不会影响 agent 本身。
     */
    const catalogBySession = new Map<string, string>()
    const catalogBySignal = new WeakMap<object, string>()
    let catalogFallback = ''

    /** 会话级 Map 的容量上限：宿主没有稳定的 session-end 事件，用 LRU 兜住长跑内存 */
    const SESSION_CACHE_LIMIT = 64
    const rememberSession = <T>(map: Map<string, T>, key: string, value: T): void => {
        map.delete(key)
        map.set(key, value)
        while (map.size > SESSION_CACHE_LIMIT) {
            const oldest = map.keys().next().value
            if (oldest === undefined) break
            map.delete(oldest)
        }
    }

    const rememberCatalog = (key: string, signal: unknown, text: string): void => {
        if (text.length > 0) rememberSession(catalogBySession, key, text)
        else catalogBySession.delete(key)
        if (isObject(signal)) catalogBySignal.set(signal, text)
        catalogFallback = text
    }

    const catalogFor = (context: unknown): string => {
        const signal = safeGet(context, 'signal')
        if (isObject(signal)) {
            const bySignal = catalogBySignal.get(signal)
            if (bySignal !== undefined) return bySignal
        }
        const bySession = catalogBySession.get(agentSessionKey(safeGet(context, 'agent')))
        if (bySession !== undefined) return bySession
        return catalogFallback
    }
    // 注册期能力不能在 apply 时假设服务已就绪；等 systemPrompt 激活后再接常驻层。
    // 目录层（agent/pre-step）只依赖核心事件，不跟着一起等。
    let systemPrompt: HostContext['systemPrompt']
    const syncAlwaysLayer = (): void => {
        if (!systemPrompt?.context) return
        const next = renderAlwaysLayer(api.list(), config.budget.alwaysChars)
        if (next === alwaysText) return // 内容没变就不动，保住前缀缓存
        alwaysDispose?.()
        alwaysText = next
        if (alwaysText.length === 0) {
            alwaysDispose = null
            return
        }
        alwaysDispose = systemPrompt.context({
            name: 'general-memory',
            order: systemPrompt.getContextOrder?.('runtime-context') ?? 900,
            text: alwaysText,
        }) as () => void
    }

    ctx.inject(['systemPrompt'], (scoped) => {
        systemPrompt = scoped.get('systemPrompt') as HostContext['systemPrompt']
        systemPrompt?.context({
            name: 'general-memory-catalog',
            order: 901,
            text: (context) => catalogFor(context),
        })
        syncAlwaysLayer()
    })

    // --- 会话事件：真人到场检测 + compaction 后重排节流 ----------------------
    const humanPending = new Map<string, true>()
    /** 最近被工具触碰过的文件路径，按会话保留最近 20 个，用于 activation=glob 匹配 */
    const touched = new Map<string, string[]>()
    if (typeof ctx.on === 'function') {
        disposers.push(
            ctx.on('session/event', ((session: unknown, event: SessionEvent) => {
                // 事件回调里抛错会污染宿主的事件分发；这里的失败最多让"这一轮的记忆没落上"
                try {
                    const key = sessionKeyOf(session)
                    if (event?.type === 'user/message' && isUserMessage(event)) rememberSession(humanPending, key, true)
                    // compaction 会移除已注入的 durable 快照 → 下一次必须给完整版
                    if (event?.type === 'compaction/start' || event?.type === 'compaction/end') api.throttles.get(key)?.reset()
                    if (event?.type === 'turn/end') {
                        // hits 延迟刷盘：立刻写回条目会让下一次渲染指纹变化（原则 P4）
                        void api.flushHits()
                        void api.flushRecallStats()
                    }
                    if (event?.type === 'tool/call') {
                        const paths = extractTouchedPaths(event)
                        if (paths.length > 0) rememberSession(touched, key, [...(touched.get(key) ?? []), ...paths].slice(-20))
                    }
                } catch (cause) {
                    ctx.logger?.warn?.(`[general-memory] session event skipped: ${(cause as Error).message}`)
                }
            }) as never) as () => void,
        )
    }

    // --- 目录层：agent/pre-step waterfall -----------------------------------
    if (typeof ctx.on === 'function') {
        disposers.push(
            ctx.on('agent/pre-step', (async (...args: unknown[]) => {
                // waterfall 契约：不拥有决策时必须 return next()；改写时必须 spread，
                // 否则 startsRequestSeries 之类的字段会丢。
                // ⚠️ 真机是**异步** waterfall：next() 返回 Promise，必须 await，
                //    否则会把 Promise 当决策直接透传，注入被静默跳过。
                // ⚠️ 形状与预期不符时**恒等返回**——返回 undefined 会把 agent 的决策链冲掉，
                //    那比「这一轮没注入记忆」严重得多。
                const incoming = args[0]
                const next = args[1]
                // next() 是上游的决策链：它的异常必须原样上抛，不能吞
                const decision = typeof next === 'function' ? await (next as () => unknown)() : incoming
                if (!decision || typeof decision !== 'object') return decision

                const messages = (decision as { messages?: unknown }).messages
                if (!Array.isArray(messages)) return decision

                // 我们自己的注入逻辑 fail-open：任何异常都只让这一轮没有记忆注入，
                // 绝不把「本轮运行失败」带给用户。曾经的 `agent.scope` 读取就是这么炸的。
                try {
                    // next() 返回的是 fallback 决策（不含 agent）；会话身份从 incoming payload 取
                    const payload = (incoming ?? decision) as { agent?: unknown }
                    const key = agentSessionKey(safeGet(payload, 'agent'))
                    const humanPresent = humanPending.has(key)
                    humanPending.delete(key)

                    const throttle = api.throttleFor(key)
                    const mode = throttle.next({ready: api.ready, humanPresent})
                    const globMatches = globMatchesFor(api, payload, touched.get(key) ?? [])
                    const snapshot = api.snapshotFor(key, {mode, project: projectOf(payload), globMatches})

                    // 常驻层单独走 systemPrompt.context；这里只保留目录/glob，
                    // 通过动态 context 由 dsh 的 runtime-context 消息投递，不写进会话历史。
                    const catalog = snapshot.chars.always > 0
                        ? snapshot.text.slice(snapshot.chars.always).replace(/^\n+/, '')
                        : snapshot.text
                    rememberCatalog(key, safeGet(payload, 'signal'), catalog)

                    // 注入占比遥测（面板预算水位的数据源）。
                    // 只在真正注入了内容且不是 slim 态时测量：tokenMeter.measure 会克隆整条
                    // 会话表面，每步都调太贵；slim 态本来就只复读常驻层。
                    if (snapshot.chars.total > 0 && mode !== 'slim') {
                        const total = measureTotal(ctx, payload)
                        if (total > 0) api.setRequestShare(snapshot.tokens / total)
                    }
                } catch (cause) {
                    ctx.logger?.warn?.(`[general-memory] pre-step injection skipped: ${(cause as Error).message}`)
                }
                return decision
            }) as never) as () => void,
        )
    }

    // 条目变化后刷新常驻层（写入/失效/导入都会触发 refresh）
    disposers.push(api.onChange(syncAlwaysLayer))

    return () => {
        for (const dispose of disposers) dispose()
        alwaysDispose?.()
        catalogBySession.clear()
        catalogFallback = ''
        touched.clear()
        humanPending.clear()
        for (const key of [...api.throttles.keys()]) api.dropSession(key)
    }
}

/**
 * 安全读取：只用于可能落在 Cordis Context 上的对象。
 *
 * Context 的 Proxy 会对未 inject 的属性直接抛错，`in` / `has` / `get` 都可能触发。
 * 我们读的只是普通的会话/信号字段，读不到就当没有——**绝不让它变成请求级失败**。
 */
function safeGet(value: unknown, key: string): unknown {
    if (!isObject(value)) return undefined
    try {
        return (value as Record<string, unknown>)[key]
    } catch {
        return undefined
    }
}

function isObject(value: unknown): value is object {
    return typeof value === 'object' && value !== null
}

interface SessionEvent {
    type?: string
    data?: unknown
}

function isUserMessage(event: SessionEvent): boolean {
    return safeGet(safeGet(event.data, 'source'), 'kind') === 'user'
}

function sessionKeyOf(session: unknown): string {
    if (typeof session === 'string') return session
    const id = safeGet(session, 'id')
    return typeof id === 'string' ? id : 'default'
}

/** pre-step 的 payload 带 agent，不是 session；两者用同一个 session id 关联 */
function agentSessionKey(agent: unknown): string {
    const fromSession = safeGet(safeGet(agent, 'session'), 'id')
    if (typeof fromSession === 'string') return fromSession
    const id = safeGet(agent, 'id')
    return typeof id === 'string' ? id : 'default'
}

/** 会话 cwd → 项目 slug，用于把 project 作用域的记忆纳入目录层 */
function projectOf(decision: unknown): string | undefined {
    const cwd = cwdOf(decision)
    return cwd ? projectSlug(cwd) : undefined
}

function cwdOf(decision: unknown): string | undefined {
    const agent = safeGet(decision, 'agent')
    const session = safeGet(agent, 'session') ?? safeGet(decision, 'session')
    const candidates = [
        safeGet(session, 'cwd'),
        safeGet(decision, 'cwd'),
        safeGet(agent, 'cwd'),
        safeGet(safeGet(session, 'header'), 'cwd'),
        safeGet(safeGet(agent, 'options'), 'cwd'),
    ]
    for (const candidate of candidates) if (typeof candidate === 'string' && candidate.startsWith('/')) return candidate
    return undefined
}

/**
 * glob 命中的条目（activation=glob）。
 * 匹配面 = 会话 cwd + 最近被工具触碰过的文件路径。路径来自 tool/call 事件，
 * 提取不到就没有 glob 注入 —— fail-safe，宁可少注入也不注入无关内容。
 */
function globMatchesFor(api: MemoryService, decision: unknown, touched: string[]): Entry[] {
    const cwd = cwdOf(decision)
    const surfaces = cwd ? [cwd, ...touched] : touched
    if (surfaces.length === 0) return []
    const out: Entry[] = []
    for (const entry of api.list()) {
        if (entry.meta.activation !== 'glob' || entry.meta.temporal.invalidatedAt !== null) continue
        if (entry.meta.globs.some((pattern) => surfaces.some((surface) => matchGlob(pattern, surface, cwd)))) out.push(entry)
    }
    return out
}

/** Windows 上工具路径是反斜杠：glob 匹配前统一成 POSIX 分隔符。 */
function globPath(p: string): string {
    return process.platform === 'win32' ? p.split(path.sep).join('/') : p
}

/** 极简 glob：支持 `**`、`*`、`?`。路径先相对 cwd 归一化再匹配。 */
export function matchGlob(pattern: string, target: string, cwd?: string): boolean {
    const normalizedPattern = globPath(pattern)
    const normalizedTarget = globPath(target)
    const normalizedCwd = cwd ? globPath(cwd) : undefined
    const relative = normalizedCwd && normalizedTarget.startsWith(normalizedCwd)
        ? normalizedTarget.slice(normalizedCwd.length).replace(/^\//, '')
        : normalizedTarget.replace(/^\//, '')
    const rx = new RegExp(
        `^${normalizedPattern
            .split('/')
            .map((segment) => {
                if (segment === '**') return '.*'
                return segment.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')
            })
            .join('/')}$`,
    )
    return rx.test(relative) || rx.test(normalizedTarget)
}

/**
 * 从 tool/call 事件里捞出文件路径参数。
 *
 * 真实 dsh 的 tool/call 是 `{ data: { name, arguments: "<json string>" } }`，
 * 且 path 可能是相对 cwd 的。只认「键名像路径」的值，避免把 bash 命令串当文件。
 */
export function extractTouchedPaths(event: { type?: string; data?: unknown }): string[] {
    const out = new Set<string>()
    const PATH_KEY = /^(file_path|filePath|path|target|notebook_path|directory|dir|cwd|workspace|root)$/
    const walk = (value: unknown, key: string | undefined, depth: number): void => {
        if (depth > 6 || value === null || value === undefined) return
        if (typeof value === 'string') {
            // 工具的 arguments 是 JSON 字符串，必须先展开再按子键识别
            if (key === 'arguments' || key === 'args') {
                try {
                    walk(JSON.parse(value) as unknown, undefined, depth + 1)
                } catch {
                    // 非 JSON（例如 bash 命令串）就放弃，fail-safe
                }
                return
            }
            if (key !== undefined && PATH_KEY.test(key) && value.length < 4096 && !value.includes('://')) {
                out.add(value)
            }
            return
        }
        if (Array.isArray(value)) {
            for (const item of value.slice(0, 20)) walk(item, key, depth + 1)
            return
        }
        if (typeof value === 'object') {
            for (const [childKey, child] of Object.entries(value as Record<string, unknown>).slice(0, 60)) {
                walk(child, childKey, depth + 1)
            }
        }
    }
    walk(event.data, undefined, 0)
    return [...out]
}

function measureTotal(ctx: HostContext, payload: unknown): number {
    const meter = ctx.get('tokenMeter') as HostContext['tokenMeter']
    if (!meter?.measure) return 0
    // pre-step 的 payload 是 { agent, messages, turn, step, signal }——会话挂在 agent 上，
    // 没有 decision.session 这个字段（旧实现读错形状，占比遥测因此永远是 0）。
    const session = safeGet(safeGet(payload, 'agent'), 'session')
    if (!isObject(session)) return 0
    try {
        const header = (session as { requestHeader?: () => unknown }).requestHeader?.()
        return meter.measure(session, header)?.totalTokens ?? 0
    } catch {
        return 0
    }
}
