import { rm, stat } from 'node:fs/promises'
import path from 'node:path'
import yaml from 'js-yaml'
import { assertRealInside, ensureDir, listSubdirs, readTextFile, resolveInRoot, walkMarkdown, writeFileAtomic } from './files.js'
import { FrontmatterError, parseFrontmatter, serializeEntry } from './frontmatter.js'
import { checksumOf, isoNow, normalizeBody, ulid, type Entry, type Frontmatter, type Kind } from './model.js'
import { DIRS, ENTRY_DIRS, MANIFEST_NAME, SCHEMA_VERSION } from './paths.js'

export interface ScanIssue {
  rel: string
  issue: 'parse' | 'invalid'
  message: string
}

/** 派生 Markdown 不是记忆条目：persona/PROFILE.md 就落在条目目录里 */
const DERIVED_MARKDOWN = new Set(['PROFILE.MD', 'INDEX.MD'])
function isDerivedMarkdown(rel: string): boolean {
  return DERIVED_MARKDOWN.has(path.posix.basename(rel).toUpperCase())
}
function baseIdOf(rel: string): string {
  const name = path.posix.basename(rel)
  return name.toLowerCase().endsWith('.md') ? name.slice(0, -3) : name
}

export interface ScanResult {
  entries: Entry[]
  issues: ScanIssue[]
}

export interface NewEntryInput {
  kind: Kind
  title: string
  summary: string
  body: string
  scope?: 'global' | 'project'
  project?: string
  tags?: string[]
  entities?: string[]
  activation?: Frontmatter['activation']
  globs?: string[]
  confidence?: Frontmatter['confidence']
  source?: Frontmatter['provenance']['source']
  createdBy?: string
  sessionId?: string
  eventSeq?: number
  origin?: string
  importedFrom?: string
  expiresAt?: string | null
  /** 门控判定：PII / 可共享性必须随条目一起落盘，而不是只存在于待确认队列里 */
  privacy?: { pii: boolean; sensitive: boolean; shareable: 'team' | 'none' }
  id?: string
  now?: string
}

export class MemoryStore {
  constructor(readonly root: string) {}

  async init(deviceId: string): Promise<void> {
    const dirs = [
      DIRS.persona,
      DIRS.preference,
      DIRS.feedback,
      DIRS.relations,
      DIRS.reference,
      DIRS.procedures,
      DIRS.project,
      DIRS.projects,
      DIRS.archive,
      DIRS.audit,
      DIRS.snapshots,
      DIRS.sync,
      DIRS.cache,
    ]
    for (const dir of dirs) await ensureDir(path.join(this.root, dir))

    const manifestPath = path.join(this.root, MANIFEST_NAME)
    if (!(await readTextFile(manifestPath))) {
      const manifest = yaml.dump(
        {
          schemaVersion: SCHEMA_VERSION,
          plugin: 'dsh-general-automatic-memory',
          createdAt: isoNow(),
          deviceId,
          note: 'Truth source. Everything under .cache/ is a disposable derived index.',
        },
        { schema: yaml.CORE_SCHEMA, sortKeys: false, lineWidth: -1, noRefs: true },
      )
      await writeFileAtomic(manifestPath, manifest)
    }
  }

  /** kind + scope → 相对目录。project 类落在 projects/<slug>/facts/。 */
  dirFor(kind: Kind, scope: 'global' | 'project', project?: string): string {
    if (kind === 'episode') throw new Error('episodes live in jsonl, not as entry files')
    if (kind === 'project') {
      // 项目事实默认落在 projects/<slug>/facts；没有项目上下文的通用工程事实
      // （例如"部署走 GitHub Actions"）落在全局 project/ 目录 —— 导入时这种很常见
      if (scope !== 'project') return DIRS.project
      if (!project) throw new Error('scope=project requires a project slug')
      return path.posix.join(DIRS.projects, project, 'facts')
    }
    const dir = kind === 'procedure' ? DIRS.procedures : kind
    if (!(ENTRY_DIRS as readonly string[]).includes(dir)) throw new Error(`no directory mapped for kind ${kind}`)
    return dir
  }

  relFor(kind: Kind, scope: 'global' | 'project', project: string | undefined, id: string): string {
    return path.posix.join(this.dirFor(kind, scope, project), `${id}.md`)
  }

  /** 扫描目录集合：6 个全局 kind 目录 + 每个项目的 facts/ */
  private async scanDirs(): Promise<string[]> {
    const dirs: string[] = [...ENTRY_DIRS]
    for (const slug of await listSubdirs(path.join(this.root, DIRS.projects))) {
      dirs.push(path.posix.join(DIRS.projects, slug, 'facts'))
    }
    return dirs
  }

  // ---------------------------------------------------------------------------
  // 增量扫描
  //
  // 旧实现每次 refresh 都把全部条目重新读+解析一遍：写入 N 条就是 N 次全量扫描，
  // 导入 100 条等于 100×100 次文件读（O(N²)）。Windows 上每读一个文件都要过
  // 实时扫描，5s 测试超时就是这么来的。
  //
  // 指纹 = `size:mtimeMs:epoch`。size+mtimeMs 覆盖**外部**改动（用户手改、
  // 另一台设备同步过来），epoch 是进程内自增的写入世代——同一毫秒内连写两次
  // 且文件大小不变时（例如只改 heat），粗粒度 mtime 可能骗过指纹，世代计数器
  // 保证自身写入永远可见。
  // ---------------------------------------------------------------------------

  private fingerprintCache = new Map<string, { fingerprint: string; entry: Entry }>()
  private writeEpochs = new Map<string, number>()
  private writeEpoch = 0
  private lastScan: ScanResult | null = null

  private fingerprintOf(size: number, mtimeMs: number, rel: string): string {
    return `${size}:${mtimeMs}:${this.writeEpochs.get(rel) ?? 0}`
  }

  /** 写入后把定稿条目直接塞进缓存，下一次扫描不必再把刚写的文件读回来。 */
  private remember(rel: string, entry: Entry, size: number, mtimeMs: number): void {
    this.fingerprintCache.set(rel, { fingerprint: this.fingerprintOf(size, mtimeMs, rel), entry })
    // 内存索引也要跟着更新：否则连写两次 frontmatter 时，第二次会拿第一次之前的
    // 旧值打补丁（patchMeta 的 get 走的就是这里）。
    if (!this.lastScan) return
    const at = this.lastScan.entries.findIndex((row) => row.rel === rel)
    if (at >= 0) this.lastScan.entries[at] = entry
    else this.lastScan.entries.push(entry)
  }

  /**
   * 文件被移走/删掉后必须立刻退出缓存。否则 lastScan 会把已经不存在的 active 副本
   * 当幽灵返回——hardDelete 就会报"删了 2 个文件"，实际只剩归档那一份。
   */
  private forget(rel: string): void {
    this.fingerprintCache.delete(rel)
    this.writeEpochs.delete(rel)
    if (!this.lastScan) return
    this.lastScan = {
      entries: this.lastScan.entries.filter((entry) => entry.rel !== rel),
      issues: this.lastScan.issues.filter((issue) => issue.rel !== rel),
    }
  }

  /** 扫描全部活跃条目。单个文件解析失败不影响其余，问题收集进 issues 交给 doctor。 */
  async scan(): Promise<ScanResult> {
    const rels = await walkMarkdown(this.root, await this.scanDirs())
    const entries: Entry[] = []
    const issues: ScanIssue[] = []
    const seen = new Set<string>()

    for (const rel of rels) {
      if (isDerivedMarkdown(rel)) continue
      seen.add(rel)
      const abs = resolveInRoot(this.root, rel)
      let fingerprint: string | null = null
      try {
        const stats = await stat(abs)
        fingerprint = this.fingerprintOf(stats.size, stats.mtimeMs, rel)
      } catch {
        fingerprint = null // 文件在读之前被删掉了：当作不存在
      }
      const cached = this.fingerprintCache.get(rel)
      if (fingerprint !== null && cached && cached.fingerprint === fingerprint) {
        entries.push(cached.entry)
        continue
      }
      const text = await readTextFile(abs)
      if (text === null) {
        this.fingerprintCache.delete(rel)
        continue
      }
      try {
        const entry = parseFrontmatter(text, rel)
        if (fingerprint !== null) this.fingerprintCache.set(rel, { fingerprint, entry })
        else this.fingerprintCache.delete(rel)
        entries.push(entry)
      } catch (cause) {
        this.fingerprintCache.delete(rel)
        issues.push({
          rel,
          issue: cause instanceof FrontmatterError ? 'invalid' : 'parse',
          message: (cause as Error).message,
        })
      }
    }

    // 被删/被移走的文件要退出缓存，否则复活一次就会读到幽灵条目
    for (const rel of [...this.fingerprintCache.keys()]) {
      if (!seen.has(rel)) this.fingerprintCache.delete(rel)
    }

    this.lastScan = { entries, issues }
    return this.lastScan
  }

  /**
   * 按 id 取条目。**不做全量扫描**：先查上次扫描结果与写入缓存（都在内存），
   * 一次都没扫过才扫一遍。patchMeta / invalidate / archive / hardDelete 都走这里——
   * 旧实现为了改一条 frontmatter 把整个库重读一遍。
   */
  async get(id: string): Promise<Entry | null> {
    const cached = this.lastScan?.entries.find((entry) => entry.meta.id === id)
    if (cached) return cached
    // 刚 put 过、还没到下一次 scan 的条目只在写入缓存里
    const pending = [...this.fingerprintCache.values()].find((row) => row.entry.meta.id === id)?.entry
    if (pending) return pending
    // 已经扫过且两处都没有 → 活跃条目里确实没有；扫过还再全量扫一遍就是纯浪费
    if (this.lastScan) return null
    const { entries } = await this.scan()
    return entries.find((entry) => entry.meta.id === id) ?? null
  }

  buildMeta(input: NewEntryInput): Frontmatter {
    const now = input.now ?? isoNow()
    const today = now.slice(0, 10)
    const scope = input.scope ?? 'global'
    const activation = input.activation ?? 'on_demand'
    if (activation === 'glob' && (input.globs?.length ?? 0) === 0) {
      throw new Error('activation=glob requires at least one glob')
    }
    if (scope === 'project' && !input.project) throw new Error('scope=project requires a project slug')

    const source = input.source ?? 'manual'
    const body = normalizeBody(input.body)
    return {
      id: input.id ?? ulid(),
      kind: input.kind,
      title: input.title,
      summary: input.summary,
      scope,
      ...(scope === 'project' ? { project: input.project as string } : {}),
      tags: input.tags ?? [],
      entities: input.entities ?? [],
      activation,
      globs: input.globs ?? [],
      // model-inferred 初始不得为 high（docs/09 §3）
      confidence: input.confidence ?? (source === 'user-stated' || source === 'manual' ? 'high' : 'medium'),
      provenance: {
        source,
        createdAt: now,
        createdBy: input.createdBy ?? 'dsh',
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.eventSeq !== undefined ? { eventSeq: input.eventSeq } : {}),
        ...(input.origin ? { origin: input.origin } : {}),
        ...(input.importedFrom ? { importedFrom: input.importedFrom } : {}),
      },
      temporal: {
        observedAt: today,
        validFrom: today,
        invalidatedAt: null,
        supersededBy: null,
        expiresAt: input.expiresAt ?? null,
      },
      stats: { revisions: 1, hits: 0, lastUsedAt: null, heat: 0 },
      links: { relates: [], derivedFrom: [], conflictsWith: [] },
      privacy: input.privacy ?? { pii: false, sensitive: false, shareable: 'none' },
      checksum: checksumOf(body),
    }
  }

  async put(meta: Frontmatter, body: string): Promise<string> {
    const normalized = normalizeBody(body)
    const rel = this.relFor(meta.kind, meta.scope, meta.project, meta.id)
    const stamped: Frontmatter = { ...meta, checksum: checksumOf(normalized) }
    const abs = resolveInRoot(this.root, rel)
    // 字符串前缀挡不住 root 内的符号链接：真实落盘前再校验一次
    await assertRealInside(this.root, abs)
    await writeFileAtomic(abs, serializeEntry(stamped, normalized))
    // 自身写入：抬世代 + 直接把定稿条目入缓存，下一次扫描零读取
    this.writeEpochs.set(rel, ++this.writeEpoch)
    try {
      const stats = await stat(resolveInRoot(this.root, rel))
      this.remember(rel, { meta: stamped, body: normalized, rel }, stats.size, stats.mtimeMs)
    } catch {
      // stat 失败不影响写入本身，下次扫描按新世代重读即可
    }
    return rel
  }

  /** 只改 frontmatter（stats 刷盘等），正文不动。 */
  async patchMeta(id: string, patch: (meta: Frontmatter) => Frontmatter): Promise<Entry | null> {
    const entry = await this.get(id)
    if (!entry) return null
    const meta = patch(entry.meta)
    await this.put(meta, entry.body)
    return { meta, body: entry.body, rel: entry.rel }
  }

  /**
   * 失效 ≠ 删除：写 temporal.invalidatedAt + supersededBy，然后移入 archive/<yyyy>/。
   * 归档文件与活跃文件格式完全一致（不追加任何注释），否则正文 checksum 会漂移。
   * 失效原因记在审计里，不进文件。
   */
  async invalidate(
    id: string,
    opts: { reason?: string; supersededBy?: string | null; now?: string } = {},
  ): Promise<Entry | null> {
    const entry = await this.get(id)
    if (!entry) return null
    const now = opts.now ?? isoNow()
    const meta: Frontmatter = {
      ...entry.meta,
      temporal: {
        ...entry.meta.temporal,
        invalidatedAt: now.slice(0, 10),
        supersededBy: opts.supersededBy ?? null,
      },
      stats: { ...entry.meta.stats, revisions: entry.meta.stats.revisions + 1 },
    }
    await this.moveToArchive(meta, entry.body, entry.rel, now)
    return { meta, body: entry.body, rel: entry.rel }
  }

  async archive(id: string, now: string = isoNow()): Promise<string | null> {
    const entry = await this.get(id)
    if (!entry) return null
    return this.moveToArchive(entry.meta, entry.body, entry.rel, now)
  }

  private async moveToArchive(meta: Frontmatter, body: string, activeRel: string, now: string): Promise<string> {
    const rel = path.posix.join(DIRS.archive, now.slice(0, 4), `${meta.id}.md`)
    const target = resolveInRoot(this.root, rel)
    await assertRealInside(this.root, target)
    await writeFileAtomic(target, serializeEntry(meta, body))
    const source = resolveInRoot(this.root, activeRel)
    await assertRealInside(this.root, source)
    await rm(source, { force: true })
    this.forget(activeRel)
    return rel
  }

  /** 物理删除：活跃副本 + 归档副本。派生索引由 rebuild 清除。仅用于用户硬删与 GDPR。 */
  async hardDelete(id: string): Promise<string[]> {
    const deleted: string[] = []
    const entry = await this.get(id)
    if (entry) {
      const abs = resolveInRoot(this.root, entry.rel)
      await assertRealInside(this.root, abs)
      await rm(abs, { force: true })
      this.forget(entry.rel)
      deleted.push(entry.rel)
    }
    for (const rel of await walkMarkdown(this.root, [DIRS.archive])) {
      if (baseIdOf(rel) === id) {
        await rm(resolveInRoot(this.root, rel), { force: true })
        deleted.push(rel)
      }
    }
    return deleted
  }

  /** 归档面：memory_read 与时间线的时点查询会用到。 */
  async scanArchive(): Promise<Entry[]> {
    const out: Entry[] = []
    for (const rel of await walkMarkdown(this.root, [DIRS.archive])) {
      const text = await readTextFile(resolveInRoot(this.root, rel))
      if (text === null) continue
      try {
        out.push(parseFrontmatter(text, rel))
      } catch {
        // 归档里的坏文件由 doctor 报，不影响召回
      }
    }
    return out
  }
}
