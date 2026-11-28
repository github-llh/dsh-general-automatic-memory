import {createHash, randomUUID} from 'node:crypto'
import {hostname} from 'node:os'
import path from 'node:path'
import {mkdirSync, readFileSync, renameSync, writeFileSync} from 'node:fs'
import {audit as writeAudit, type AuditAct} from './audit.js'
import {derivedFiles, INDEX_LIMITS, lineCount, renderIndex, writeDerived} from './catalog.js'
import {readTextFile, resolveInRoot, writeFileAtomic} from './files.js'
import type {MemoryConfig} from './model.js'
import {computeHeat, type Entry, type Frontmatter, isoNow} from './model.js'
import {
  type InjectMode,
  renderCatalogLayer,
  renderSnapshot,
  SnapshotCache,
  type SnapshotResult,
  Throttle
} from './recall.js'
import {buildCorpus, type Corpus, rank, type Ranked} from './search.js'
import {MemoryStore, type NewEntryInput, type ScanIssue} from './store.js'
import {EpisodeStore} from './episode.js'
import {withFileLock} from './lock.js'
import {FtsIndex} from './fts.js'
import {DIRS} from './paths.js'

export interface SearchHit extends Ranked {
    /** 门控判定：低于阈值的命中会被标记但不返回给模型 */
    gated: boolean
}

export interface Stats {
    root: string
    ready: boolean
    entryCount: number
    issues: ScanIssue[]
    byKind: Record<string, number>
    byScope: Record<string, number>
    bySource: Record<string, number>
    bytes: number
    index: { lines: number; bytes: number; maxLines: number; maxBytes: number; overBudget: boolean }
    recall: RecallStats
    alerts: Alert[]
}

export interface Alert {
    level: 'error' | 'warn' | 'info'
    code: string
    message: string
}

export interface RecallStats {
    inject: {
        events: number
        /** 目录层累计展示的条目数（不含 always/glob 层的条目数） */
        hits: number
        /** 与上一次注入逐字节相同（只比较文本，不比较 full/human 等 mode） */
        verbatim: number
        /** 相同 mode 下文本意外变化导致的前缀失效次数 */
        prefixBreaks: number
        zeroHit: number
        chars: number
        tokens: number
    }
    tool: { events: number; hits: number; zeroHit: number; gated: number }
    lastShare: number
    /** 最近一次实测注入占比的时间；null = 从未测到（不能用 0.00% 冒充） */
    lastShareAt: string | null
    maxShare: number
}

/** 节流周期（仅在 config.inject.throttle=true 时生效）：每 8 步 full、其间 slim */
const FULL_EVERY = 20
const SLIM_EVERY = 8

const EMPTY_RECALL: RecallStats = {
    inject: {events: 0, hits: 0, verbatim: 0, prefixBreaks: 0, zeroHit: 0, chars: 0, tokens: 0},
    tool: {events: 0, hits: 0, zeroHit: 0, gated: 0},
    lastShare: 0,
    lastShareAt: null,
    maxShare: 0,
}

export class MemoryService {
    readonly store: MemoryStore
    readonly episodes: EpisodeStore
    private fts: FtsIndex | null = null
    private entries: Entry[] = []
    private issues: ScanIssue[] = []
    private corpus: Corpus = {docs: new Map(), df: new Map(), size: 0}
    private loaded = false
    private recall: RecallStats = structuredClone(EMPTY_RECALL)
    readonly snapshots = new SnapshotCache()
    readonly throttles = new Map<string, Throttle>()
    private indexText = ''
    private ftsError: string | null = null
    private registrationFailures: string[] = []

    constructor(
        readonly root: string,
        private readonly config: MemoryConfig,
        readonly deviceId: string,
    ) {
        this.store = new MemoryStore(root)
        this.episodes = new EpisodeStore(root)
    }

    static async create(config: MemoryConfig, root: string): Promise<MemoryService> {
        const deviceId = await ensureDeviceId(root)
        const service = new MemoryService(root, config, deviceId)
        await service.store.init(deviceId)
        service.loadRecallStats()
        await service.refresh()
        return service
    }

    get ready(): boolean {
        return this.loaded
    }

    get indexBackend(): 'l0' | 'l1' {
        return this.fts ? 'l1' : 'l0'
    }

    /** 插件卸载时释放 sqlite 句柄 */
    dispose(): void {
        this.fts?.close()
        this.fts = null
        this.persistRecallStatsSync()
    }

    private batchDepth = 0
    private batchDirty = false

    /**
     * 批量写：期间的 `refresh()` 只做标记，结束时统一重建一次派生索引。
     *
     * `create/update/merge/invalidate` 每次都全量 scan + 重写 INDEX/PROFILE/graph，
     * curator 连续处理 N 条就是 O(N²)。批量窗口把这一步收敛成一次。
     * 只用于"内部批量任务"（curator / 导入）；对话热路径逐条写入必须保持即时可见。
     */
    async batch<T>(run: () => Promise<T>): Promise<T> {
        this.batchDepth++
        try {
            return await run()
        } finally {
            this.batchDepth--
            if (this.batchDepth === 0 && this.batchDirty) {
                this.batchDirty = false
                await this.refreshNow()
            }
        }
    }

    /** 重新扫描条目并重建派生索引。写入后调用；启动时调用一次。 */
    async refresh(): Promise<void> {
        if (this.batchDepth > 0) {
            this.batchDirty = true
            return
        }
        await this.refreshNow()
    }

    private async refreshNow(): Promise<void> {
        const {entries, issues} = await this.store.scan()
        this.entries = entries
        this.issues = issues
        this.corpus = buildCorpus(entries)
        this.indexText = renderIndex(entries)
        this.loaded = true
        // L1 索引是缓存：每次 refresh 增量同步，失败也不影响主流程
        if (this.config.retrieval.backend !== 'l0') {
            this.fts ??= FtsIndex.open(this.root)
            try {
                this.fts?.sync(entries)
            } catch (cause) {
                // 静默永久降级到 L0 是"该搜到的搜不到"的典型来源，必须进告警面
                this.ftsError = (cause as Error).message
                this.fts = null
            }
        }
        // 派生文件被外部改动（用户手改 / 其他工具写入）时也要跟上，所以每次都 rebuild
        await this.rebuildDerived()
        for (const listener of this.listeners) listener()
    }

    /** 常驻层注入需要在条目变化后重算，用订阅而不是给 refresh 打补丁 */
    onChange(listener: () => void): () => void {
        this.listeners.push(listener)
        return () => {
            const at = this.listeners.indexOf(listener)
            if (at >= 0) this.listeners.splice(at, 1)
        }
    }

    private listeners: Array<() => void> = []

    async rebuildDerived(): Promise<{ written: string[]; unchanged: string[] }> {
        const files = derivedFiles(this.entries, {alwaysChars: this.config.budget.alwaysChars})
        // 派生文件是缓存：原子换名但不 fsync（见 files.ts 的 durability 分层）
        return writeDerived(
            this.root,
            files,
            (abs, data) => writeFileAtomic(abs, data, {durable: false}),
            (abs) => readTextFile(abs),
        )
    }

    list(): Entry[] {
        return this.entries
    }

    issuesList(): ScanIssue[] {
        return this.issues
    }

    async get(id: string): Promise<Entry | null> {
        return this.entries.find((e) => e.meta.id === id) ?? (await this.store.get(id))
    }

    async read(id: string, opts: { archive?: boolean } = {}): Promise<Entry | null> {
        const active = await this.get(id)
        if (active) return active
        if (opts.archive !== false) {
            const archived = await this.store.scanArchive()
            return archived.find((e) => e.meta.id === id) ?? null
        }
        return null
    }

    search(query: string, opts: {
        limit?: number;
        kind?: string;
        project?: string;
        scope?: 'active' | 'archive' | 'all'
    } = {}): SearchHit[] {
        const limit = opts.limit ?? this.config.retrieval.recallLimit
        const pool =
            opts.scope === 'archive' || opts.scope === 'all'
                ? this.entries.filter((e) => opts.kind === undefined || e.meta.kind === opts.kind)
                : this.entries.filter(
                    (e) =>
                        e.meta.temporal.invalidatedAt === null &&
                        (opts.kind === undefined || e.meta.kind === opts.kind) &&
                        (opts.project === undefined || e.meta.project === opts.project || e.meta.scope === 'global'),
                )
        // L1 粗筛：先用 FTS5 把候选压到几百条，再走完整排序。不可用时静默降级到 L0。
        let candidates = pool
        if (query.trim() && this.fts) {
            const ids = new Set(this.fts.candidates(query, 400))
            if (ids.size > 0) candidates = pool.filter((entry) => ids.has(entry.meta.id))
        }
        const ranked = rank(candidates, query, this.corpus)
        const threshold = this.config.retrieval.gateThreshold
        // 旧实现是 Math.max(limit, ranked.length)：limit 永远大于等于总条数 → 形同虚设。
        return ranked.slice(0, Math.max(0, limit)).map((r) => ({
            ...r,
            gated: query.trim() !== '' && r.score < threshold
        }))
    }

    /** 目录层的紧凑视图，供 memory_recall 无 query 时使用 */
    catalog(project?: string): { text: string; shown: number; omitted: number; ids: string[] } {
        return renderCatalogLayer(this.entries, this.config.budget.recallChars, project)
    }

    async create(input: NewEntryInput): Promise<Entry> {
        const meta = this.store.buildMeta(input)
        const rel = await this.store.put(meta, input.body)
        await this.writeAudit('write', {
            id: meta.id,
            kind: meta.kind,
            decision: 'ADD',
            src: meta.provenance.source,
            bytes: Buffer.byteLength(input.body, 'utf8'),
            rev: 1
        })
        await this.refresh()
        return {
            meta: {...meta, checksum: (await this.get(meta.id))?.meta.checksum ?? meta.checksum},
            body: input.body,
            rel
        }
    }

    /**
     * 批量新增：**只刷新一次**。
     *
     * `create()` 每次都会全量 scan + 重建派生索引，N 条就是 O(N²)。Windows 上 40 条
     * 就能把测试跑到 5s 超时。批量导入/灌测试数据必须走这条路。
     */
    async createMany(inputs: NewEntryInput[]): Promise<Entry[]> {
        if (inputs.length === 0) return []
        const written: Array<{ meta: Frontmatter; body: string; rel: string }> = []
        for (const input of inputs) {
            const meta = this.store.buildMeta(input)
            const rel = await this.store.put(meta, input.body)
            await this.writeAudit('write', {
                id: meta.id,
                kind: meta.kind,
                decision: 'ADD',
                src: meta.provenance.source,
                bytes: Buffer.byteLength(input.body, 'utf8'),
                rev: 1
            })
            written.push({meta, body: input.body, rel})
        }
        await this.refresh()
        return written.map(({meta, body, rel}) => ({
            meta: {
                ...meta,
                checksum: this.entries.find((entry) => entry.meta.id === meta.id)?.meta.checksum ?? meta.checksum
            },
            body,
            rel,
        }))
    }

    async update(id: string, body: string, expectedRev?: number): Promise<{ ok: true; entry: Entry } | {
        ok: false;
        reason: 'not-found' | 'stale';
        currentRev?: number
    }> {
        const existing = await this.get(id)
        if (!existing) return {ok: false, reason: 'not-found'}
        if (expectedRev !== undefined && existing.meta.stats.revisions !== expectedRev) {
            return {ok: false, reason: 'stale', currentRev: existing.meta.stats.revisions}
        }
        const meta: Frontmatter = {
            ...existing.meta,
            stats: {...existing.meta.stats, revisions: existing.meta.stats.revisions + 1},
        }
        const rel = await this.store.put(meta, body)
        await this.writeAudit('update', {id, rev: meta.stats.revisions, bytes: Buffer.byteLength(body, 'utf8')})
        await this.refresh()
        return {ok: true, entry: {meta, body, rel}}
    }

    /**
     * 就地合并：同一事实的更完整版本。保留 id 与溯源（跨设备的锚点不能变），
     * 只把 title/summary/body 换成新的，revisions +1。
     */
    async mergeInto(id: string, input: {
        title?: string;
        summary?: string;
        body: string;
        reason?: string
    }): Promise<Entry | null> {
        const existing = await this.get(id)
        if (!existing) return null
        const meta: Frontmatter = {
            ...existing.meta,
            ...(input.title ? {title: input.title} : {}),
            ...(input.summary ? {summary: input.summary} : {}),
            stats: {...existing.meta.stats, revisions: existing.meta.stats.revisions + 1},
        }
        const rel = await this.store.put(meta, input.body)
        await this.writeAudit('update', {
            id,
            rev: meta.stats.revisions,
            reason: input.reason ?? 'merge',
            bytes: Buffer.byteLength(input.body, 'utf8')
        })
        await this.refresh()
        return {meta, body: input.body, rel}
    }

    async invalidate(id: string, opts: { reason?: string; supersededBy?: string | null } = {}): Promise<Entry | null> {
        const entry = await this.store.invalidate(id, opts)
        if (entry) {
            await this.writeAudit('invalidate', {
                id,
                reason: opts.reason ?? '',
                supersededBy: opts.supersededBy ?? null
            })
            await this.refresh()
        }
        return entry
    }

    async hardDelete(id: string, confirm: string): Promise<{ deleted: string[] } | { error: string }> {
        if (confirm !== id.slice(-4)) return {error: `confirm must be the last 4 characters of the id (${id.slice(-4)})`}
        const deleted = await this.store.hardDelete(id)
        // 硬删必须清干净派生物，否则 id 会残留在 INDEX/PROFILE/graph 里（GDPR）
        await this.refresh()
        await this.writeAudit('delete', {id, hard: true, purged: deleted})
        return {deleted}
    }

    /** 召回计数延迟刷盘：立刻写回条目会让下一次渲染的指纹变化，击穿前缀缓存（原则 P4） */
    noteRecall(ids: string[]): void {
        this.recall.tool.events++
        this.recall.tool.hits += ids.length
        if (ids.length === 0) this.recall.tool.zeroHit++
        this.pendingHits.push(...ids)
    }

    /**
     * 空 query 的 memory_recall 返回的是目录层，没有逐条 id 可刷热度，
     * 但仍是一次真实的工具召回，必须计入 events/hits/zeroHit。
     */
    noteCatalogRecall(shown: number): void {
        this.recall.tool.events++
        this.recall.tool.hits += shown
        if (shown === 0) this.recall.tool.zeroHit++
    }

    /**
     * 被相关度门控裁掉的候选数。**必须可观测**——「该记的没被想起来」是记忆系统最痛的
     * 失败模式，静默裁掉等于把 bug 藏起来。它发生在工具检索里，所以归 tool 而不是 inject。
     */
    noteGated(count: number): void {
        this.recall.tool.gated += count
    }

    // ---------------------------------------------------------------------------
    // 召回统计持久化
    //
    // 召回/注入计数只存内存的话，每次重启 dsh 面板就全部归零——用户明明看见记忆被
    // 引用，总览却是 0，等于没有可观测性。落盘在 `.cache/recall-stats.json`：
    // 可再生的遥测数据，不进条目扫描、不进同步。
    // ---------------------------------------------------------------------------

    private recallFlushedAt = 0

    private get recallStatsPath(): string {
        return resolveInRoot(this.root, path.posix.join(DIRS.cache, 'recall-stats.json'))
    }

    private loadRecallStats(): void {
        let text: string | null = null
        try {
            text = readFileSync(this.recallStatsPath, 'utf8')
        } catch {
            return
        }
        try {
            const parsed = JSON.parse(text) as { version?: number; recall?: unknown }
            // v1 把 gated 误放在 inject 下，v2 起归到 tool；两种文件都要能无损读取
            if ((parsed.version !== 1 && parsed.version !== 2) || !parsed.recall || typeof parsed.recall !== 'object') return
            const loaded = parsed.recall as {
                inject?: Record<string, unknown>
                tool?: Record<string, unknown>
                lastShare?: unknown
                lastShareAt?: unknown
            }
            const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0)
            const measuredAt =
                typeof loaded.lastShareAt === 'string' && !Number.isNaN(Date.parse(loaded.lastShareAt)) ? loaded.lastShareAt : null
            this.recall = {
                inject: {
                    events: num(loaded.inject?.events),
                    hits: num(loaded.inject?.hits),
                    verbatim: num(loaded.inject?.verbatim),
                    prefixBreaks: num(loaded.inject?.prefixBreaks),
                    zeroHit: num(loaded.inject?.zeroHit),
                    chars: num(loaded.inject?.chars),
                    tokens: num(loaded.inject?.tokens),
                },
                tool: {
                    events: num(loaded.tool?.events),
                    hits: num(loaded.tool?.hits),
                    zeroHit: num(loaded.tool?.zeroHit),
                    gated: num(loaded.tool?.gated ?? loaded.inject?.gated),
                },
                lastShare: num(loaded.lastShare),
                lastShareAt: measuredAt,
                maxShare: this.config.budget.maxShareOfRequest,
            }
        } catch {
            // 损坏的统计文件当作没有：遥测数据不值得让插件启动失败
        }
    }

    /** 落盘一次召回统计；30s 内重复调用会被合并，热路径不打满磁盘 */
    async flushRecallStats(): Promise<void> {
        const now = Date.now()
        if (now - this.recallFlushedAt < 30_000) return
        this.recallFlushedAt = now
        await this.persistRecallStats()
    }

    private async persistRecallStats(): Promise<void> {
        const abs = this.recallStatsPath
        const body = `${JSON.stringify({version: 2, updatedAt: isoNow(), recall: this.recall}, null, 2)}\n`
        try {
            await writeFileAtomic(abs, body)
        } catch {
            // 遥测写不出去不影响主流程
        }
    }

    /** 同步落盘：插件卸载（应用退出）时最后那点计数也要留住 */
    private persistRecallStatsSync(): void {
        const abs = this.recallStatsPath
        const body = `${JSON.stringify({version: 2, updatedAt: isoNow(), recall: this.recall}, null, 2)}\n`
        try {
            mkdirSync(path.dirname(abs), {recursive: true})
            const tmp = `${abs}.${process.pid}.tmp`
            writeFileSync(tmp, body, 'utf8')
            renameSync(tmp, abs)
        } catch {
            // 同上
        }
    }

    private pendingHits: string[] = []

    async flushHits(): Promise<void> {
        if (this.pendingHits.length === 0) return
        const ids = this.pendingHits
        this.pendingHits = []
        const now = isoNow()
        for (const id of new Set(ids)) {
            await this.store.patchMeta(id, (meta) => ({
                ...meta,
                stats: {
                    ...meta.stats,
                    hits: meta.stats.hits + 1,
                    lastUsedAt: now,
                    heat: computeHeat({hits: meta.stats.hits + 1, lastUsedAt: now}),
                },
            }))
        }
        await this.refresh()
    }

    snapshotFor(sessionKey: string, opts: {
        mode: InjectMode;
        project?: string;
        globMatches?: Entry[]
    }): SnapshotResult {
        const candidate = renderSnapshot({
            entries: this.entries,
            mode: opts.mode,
            project: opts.project,
            globMatches: opts.globMatches,
            ready: this.loaded,
            budget: {
                alwaysChars: this.config.budget.alwaysChars,
                catalogChars: this.config.budget.catalogChars,
                globChars: this.config.budget.globChars,
            },
        })
        const {result, verbatim, prefixBreak} = this.snapshots.commit(sessionKey, candidate)

        this.recall.inject.events++
        this.recall.inject.chars += result.chars.total
        this.recall.inject.tokens += result.tokens
        this.recall.inject.hits += result.shown
        if (verbatim) this.recall.inject.verbatim++
        if (prefixBreak) this.recall.inject.prefixBreaks++
        // slim 态按设计就不给目录层，不能算「零命中」——否则节流会把指标淹成假警报
        if (result.shown === 0 && opts.mode !== 'slim' && this.entries.length > 0) this.recall.inject.zeroHit++
        return result
    }

    setRequestShare(share: number): void {
        this.recall.lastShare = Number(share.toFixed(4))
        this.recall.lastShareAt = isoNow()
        this.recall.maxShare = this.config.budget.maxShareOfRequest
    }

    /**
     * 记录会话工作目录。导入来源探测（Cursor rules、Cline、Copilot…）要按**用户的
     * 工作区**扫，而宿主进程的 cwd 是 dsh profile 目录，扫那里永远一无所获。
     */
    noteWorkspaceCwd(cwd: string): void {
        if (typeof cwd !== 'string' || cwd.length === 0) return
        const absolute = cwd.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(cwd)
        if (absolute) this.lastCwd = cwd
    }

    lastWorkspaceCwd(): string | undefined {
        return this.lastCwd
    }

    private lastCwd: string | undefined

    /**
     * 会话级缓存清理。throttles / snapshots / catalog 都按 session key 累积，
     * 长跑进程不清理就是无界内存增长。宿主没有稳定的 session-end 事件契约，
     * 所以由调用方在会话切换/结束时调用，并辅以容量上限兜底（inject.ts）。
     */
    dropSession(sessionKey: string): void {
        this.throttles.delete(sessionKey)
        this.snapshots.drop(sessionKey)
    }

    /** 注册期失败要能被 memory_status / 面板看到，而不是只留一行日志 */
    noteRegistrationFailure(message: string): void {
        if (!this.registrationFailures.includes(message)) this.registrationFailures.push(message)
    }

    throttleFor(sessionKey: string): Throttle {
        let throttle = this.throttles.get(sessionKey)
        if (!throttle) {
            throttle = new Throttle(FULL_EVERY, SLIM_EVERY, this.config.inject.throttle)
            this.throttles.set(sessionKey, throttle)
        }
        return throttle
    }

    async stats(): Promise<Stats> {
        const byKind: Record<string, number> = {}
        const byScope: Record<string, number> = {}
        const bySource: Record<string, number> = {}
        let bytes = 0
        for (const entry of this.entries) {
            byKind[entry.meta.kind] = (byKind[entry.meta.kind] ?? 0) + 1
            byScope[entry.meta.scope] = (byScope[entry.meta.scope] ?? 0) + 1
            bySource[entry.meta.provenance.source] = (bySource[entry.meta.provenance.source] ?? 0) + 1
            bytes += Buffer.byteLength(entry.body, 'utf8')
        }
        const lines = lineCount(this.indexText)
        const indexBytes = Buffer.byteLength(this.indexText, 'utf8')
        // 上限来自配置：没测到占比时也要显示真实上限，而不是 0
        this.recall.maxShare = this.config.budget.maxShareOfRequest
        return {
            root: this.root,
            ready: this.loaded,
            entryCount: this.entries.length,
            issues: this.issues,
            byKind,
            byScope,
            bySource,
            bytes,
            index: {
                lines,
                bytes: indexBytes,
                maxLines: INDEX_LIMITS.maxLines,
                maxBytes: INDEX_LIMITS.maxBytes,
                overBudget: lines > INDEX_LIMITS.maxLines || indexBytes > INDEX_LIMITS.maxBytes || this.indexOmitted() > 0,
            },
            recall: structuredClone(this.recall),
            alerts: this.buildAlerts(),
        }
    }

    /** 头部注释里的 omitted 数：>0 表示 INDEX 因预算被裁过，内容已不完整 */
    private indexOmitted(): number {
        const match = /omitted:\s*(\d+)/.exec(this.indexText)
        return match ? Number(match[1]) : 0
    }

    private buildAlerts(): Alert[] {
        const alerts: Alert[] = []
        for (const failure of this.registrationFailures) {
            alerts.push({level: 'error', code: 'registration-failed', message: failure})
        }
        if (this.ftsError) {
            alerts.push({
                level: 'warn',
                code: 'fts-unavailable',
                message: `FTS5 index disabled, recall fell back to L0: ${this.ftsError}`
            })
        }
        for (const issue of this.issues.slice(0, 5)) {
            alerts.push({level: 'error', code: 'entry-invalid', message: `${issue.rel}: ${issue.message}`})
        }
        const lines = lineCount(this.indexText)
        const omitted = this.indexOmitted()
        if (lines > INDEX_LIMITS.maxLines || Buffer.byteLength(this.indexText, 'utf8') > INDEX_LIMITS.maxBytes) {
            alerts.push({
                level: 'warn',
                code: 'index-over-budget',
                message: `INDEX.md ${lines} lines exceeds ${INDEX_LIMITS.maxLines}; run consolidation`
            })
        } else if (omitted > 0) {
            // 裁剪后行数达标，但目录已经不完整——这正是"该记的想不起来"的温床
            alerts.push({
                level: 'warn',
                code: 'index-truncated',
                message: `INDEX.md lists ${this.entries.length - omitted}/${this.entries.length} entries (${omitted} omitted to stay within ${INDEX_LIMITS.maxLines} lines); run consolidation`,
            })
        }
        if (this.recall.lastShare > this.config.budget.maxShareOfRequest) {
            alerts.push({
                level: 'warn',
                code: 'budget-overrun',
                message: `injection share ${(this.recall.lastShare * 100).toFixed(1)}% exceeds ${(this.config.budget.maxShareOfRequest * 100).toFixed(1)}%`,
            })
        }
        const conflicts = this.entries.filter((e) => e.meta.links.conflictsWith.length > 0 && e.meta.temporal.invalidatedAt === null)
        if (conflicts.length > 0) {
            alerts.push({
                level: 'warn',
                code: 'conflicts',
                message: `${conflicts.length} entries carry unresolved conflicts`
            })
        }
        if (this.recall.inject.events > 20) {
            const verbatimRate = this.recall.inject.verbatim / this.recall.inject.events
            if (verbatimRate < 0.5) {
                alerts.push({
                    level: 'error',
                    code: 'prefix-cache-risk',
                    message: `verbatim rate ${(verbatimRate * 100).toFixed(0)}% is low; injection text is not byte-stable`,
                })
            }
        }
        return alerts
    }

    async writeAudit(act: AuditAct, fields: Record<string, unknown>): Promise<void> {
        await writeAudit(this.root, {actor: 'plugin', act, ...fields})
    }
}

async function ensureDeviceId(root: string): Promise<string> {
    const rel = path.posix.join(DIRS.cache, 'device.json')
    const abs = resolveInRoot(root, rel)
    const readId = async (): Promise<string | null> => {
        const existing = await readTextFile(abs)
        if (!existing) return null
        try {
            const parsed = JSON.parse(existing) as { id?: string }
            return parsed.id ?? null
        } catch {
            return null
        }
    }
    // 两个实例同时首次启动会各生成一个 device id，后写的覆盖先写的——
    // 短锁即可，拿不到锁就退回无锁读（极罕见，且 id 只用于溯源/未来的同步锚点）。
    const outcome = await withFileLock(
        root,
        'device-id',
        async () => {
            const existing = await readId()
            if (existing) return existing
            const id = `dev-${createHash('sha256').update(`${hostname()}:${randomUUID()}`).digest('hex').slice(0, 12)}`
            await writeFileAtomic(abs, `${JSON.stringify({id, hostname: hostname(), createdAt: isoNow()}, null, 2)}\n`)
            return id
        },
        {waitMs: 500, staleMs: 10_000, pollMs: 10},
    )
    if (outcome.ok) return outcome.value
    return (await readId()) ?? `dev-${createHash('sha256').update(`${hostname()}:${randomUUID()}`).digest('hex').slice(0, 12)}`
}
