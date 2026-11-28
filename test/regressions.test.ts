import {mkdir, mkdtemp, readdir, rm, writeFile} from 'node:fs/promises'
import {hostname, tmpdir} from 'node:os'
import path from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {DEFAULT_CONFIG} from '../src/config.js'
import {MemoryService} from '../src/host/api.js'
import {lineCount, renderIndex} from '../src/host/catalog.js'
import {curate} from '../src/host/curator.js'
import {lockPath, withFileLock} from '../src/host/lock.js'
import {gateCandidate} from '../src/host/ingest/gate.js'
import type {Entry} from '../src/host/model.js'
import {computeHeat} from '../src/host/model.js'
import {projectSlug} from '../src/host/paths.js'
import {renderAlwaysLayer, renderCatalogLayer, Throttle} from '../src/host/recall.js'
import {assertSnapshotLabel, diffSnapshots} from '../src/host/snapshot.js'
import type {Candidate} from '../src/host/ingest/extract.js'
import {removeDir} from './support.js'

let root: string
const services: MemoryService[] = []

beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'gam-reg-'))
})
afterEach(async () => {
    for (const service of services.splice(0)) service.dispose()
    await removeDir(root)
})

async function createService(): Promise<MemoryService> {
    const service = await MemoryService.create(DEFAULT_CONFIG, root)
    services.push(service)
    return service
}

describe('回归：召回与注入的前缀稳定性', () => {
    it('keeps the always layer byte-identical when heat changes', async () => {
        const api = await createService()
        const first = await api.create({
            kind: 'feedback',
            title: '别加总结',
            summary: '用户自己读 diff',
            body: '短版本。',
            source: 'user-stated',
            activation: 'always',
        })
        const second = await api.create({
            kind: 'feedback',
            title: '先跑测试',
            summary: '改完就验证',
            body: '先跑测试再交付。',
            source: 'user-stated',
            activation: 'always',
        })
        const before = renderAlwaysLayer(api.list(), 2000)
        expect(before).toContain('别加总结')

        // 只改热度（模拟召回后的 flushHits）：注入文本必须逐字节不变
        const now = new Date().toISOString()
        await api.store.patchMeta(first.meta.id, (meta) => ({
            ...meta,
            stats: {...meta.stats, hits: 99, lastUsedAt: now, heat: computeHeat({hits: 99, lastUsedAt: now})},
        }))
        const after = renderAlwaysLayer(api.list(), 2000)
        expect(after).toBe(before)
        // 稳定排序：即便 heat 改变了，条目仍按 id 排列
        expect(after.indexOf(first.meta.title)).toBeLessThan(after.indexOf(second.meta.title))
    })

    it('orders the catalog by kind and id, never by heat', async () => {
        const api = await createService()
        await api.create({kind: 'project', title: 'A', summary: 'a', body: 'a', source: 'user-stated'})
        await api.create({kind: 'project', title: 'B', summary: 'b', body: 'b', source: 'user-stated'})
        const first = renderCatalogLayer(api.list(), 1600).text
        const second = renderCatalogLayer([...api.list()].reverse(), 1600).text
        expect(second).toBe(first) // 输入顺序打乱也不变
    })

    it('disables throttling by default so the injected text never flips', () => {
        const disabled = new Throttle(20, 8, false)
        const modes = Array.from({length: 30}, () => disabled.next({ready: true, humanPresent: false}))
        expect(new Set(modes)).toEqual(new Set(['full']))
    })
})

describe('回归：召回 limit 与快照安全', () => {
    it('honours the search limit instead of returning every ranked entry', async () => {
        const api = await createService()
        for (let i = 0; i < 6; i++) {
            await api.create({
                kind: 'project',
                title: `部署 ${i}`,
                summary: `CI 方案 ${i}`,
                body: `GitHub Actions ${i}`,
                source: 'user-stated'
            })
        }
        const hits = api.search('部署', {limit: 2})
        expect(hits).toHaveLength(2)
        expect(api.search('部署', {limit: 10}).length).toBe(6)
    })

    it('rejects traversal labels for snapshot diff/restore', async () => {
        expect(() => assertSnapshotLabel('../../etc')).toThrow(/invalid snapshot label/)
        expect(() => assertSnapshotLabel('2026-01-01__consolidate-abcd')).not.toThrow()
        await expect(diffSnapshots(root, '../../etc', 'ok')).rejects.toThrow(/invalid snapshot label/)
    })
})

describe('回归：固化安全网', () => {
    it('does nothing when curator is disabled', async () => {
        const api = await createService()
        await api.create({
            kind: 'feedback',
            title: '别加总结',
            summary: '用户自己读 diff',
            body: '短版本。',
            source: 'user-stated'
        })
        const config = {...DEFAULT_CONFIG, curator: {...DEFAULT_CONFIG.curator, enabled: false}}
        const result = await curate(api, config)
        expect(result.merged).toBe(0)
        expect(api.list()).toHaveLength(1)
        const snapshots = await readdir(path.join(root, 'snapshots')).catch(() => [])
        expect(snapshots).toHaveLength(0)
    })

    it('takes a snapshot before rewriting entries', async () => {
        const api = await createService()
        await api.create({
            kind: 'feedback',
            title: '别加总结',
            summary: '用户自己读 diff',
            body: '短版本。',
            source: 'user-stated'
        })
        await api.create({
            kind: 'feedback',
            title: '别加总结',
            summary: '用户自己读 diff',
            body: '长版本，补充了为什么。',
            source: 'user-stated'
        })
        const result = await curate(api, DEFAULT_CONFIG)
        expect(result.merged).toBe(1)
        const snapshots = await readdir(path.join(root, 'snapshots'))
        expect(snapshots.some((name) => name.includes('consolidate'))).toBe(true)
    })
})

describe('回归：门控不误杀、判定要落盘', () => {
    const base: Candidate = {
        kind: 'feedback',
        title: '保持开源精神',
        summary: '技术诊断要写清依据',
        body: '代码审查时保留开源精神，技术诊断要给出证据。',
        source: 'user-stated',
        confidence: 'high',
        evidence: '保持开源精神',
        reason: 'test',
    }

    it('does not treat ordinary words containing 精神/诊断 as sensitive topics', () => {
        const verdict = gateCandidate(base, DEFAULT_CONFIG, {writesLastHour: 0})
        expect(verdict.allow).toBe(true)
        expect(verdict.sensitive).toBe(false)
    })

    it('still blocks explicit sensitive disclosures', () => {
        const verdict = gateCandidate(
            {...base, body: '我的抑郁症诊断书放在医院系统里。'},
            DEFAULT_CONFIG,
            {writesLastHour: 0},
        )
        expect(verdict.allow).toBe(false)
        expect(verdict.reason).toBe('sensitive-topic')
    })

    it('persists the gate shareable verdict onto the entry', async () => {
        const api = await createService()
        const entry = await api.create({
            kind: 'feedback',
            title: '普通纪律',
            summary: '可以共享',
            body: '这条没有 PII。',
            source: 'user-stated',
            privacy: {pii: false, sensitive: false, shareable: 'team'},
        })
        const read = await api.read(entry.meta.id)
        expect(read?.meta.privacy.shareable).toBe('team')
    })
})

describe('回归：INDEX 超预算时收敛而不是塌成一行提示', () => {
    const entry = (i: number): Entry => ({
        meta: {
            id: `m_${String(i).padStart(26, '0')}`,
            kind: 'project',
            title: `条目 ${i}`,
            summary: `摘要 ${i}：这是一段足够长的说明，用来把索引撑到预算之外。`,
            scope: 'global',
            tags: [],
            entities: [],
            activation: 'on_demand',
            globs: [],
            confidence: 'high',
            provenance: {source: 'user-stated', createdAt: '2026-01-01T00:00:00Z', createdBy: 'test'},
            temporal: {
                observedAt: '2026-01-01',
                validFrom: '2026-01-01',
                invalidatedAt: null,
                supersededBy: null,
                expiresAt: null
            },
            stats: {revisions: 1, hits: 0, lastUsedAt: null, heat: 0},
            links: {relates: [], derivedFrom: [], conflictsWith: []},
            privacy: {pii: false, sensitive: false, shareable: 'none'},
            checksum: 'sha256:test',
        },
        body: '正文\n',
        rel: `project/m_${String(i).padStart(26, '0')}.md`,
    })

    it('stays within the line budget and records how many entries were omitted', () => {
        const text = renderIndex(Array.from({length: 80}, (_, i) => entry(i)), {maxLines: 30, maxBytes: 20_000})
        expect(lineCount(text)).toBeLessThanOrEqual(30)
        expect(text).toMatch(/omitted:\s*[1-9]\d*/)
        expect(text).toContain('memory_recall')
    })
})

describe('回归：Cordis 服务访问抛错不能打断本轮（0.4.2 事故）', () => {
    /** 复刻 cordis reflect.ts 的行为：读未 inject 的服务属性直接抛错 */
    function hostileAgent(session: { id: string; cwd: string }): Record<string, unknown> {
        return new Proxy(
            {session} as Record<string, unknown>,
            {
                get(target, prop: string | symbol) {
                    if (prop === 'scope') throw new Error('cannot get property "scope" without inject')
                    if (prop === 'ctx') throw new Error('cannot get property "ctx" without inject')
                    return Reflect.get(target, prop)
                },
            },
        )
    }

    function makeInjectionCtx() {
        const contexts: Array<{ name: string; text: string | ((context: unknown) => string) }> = []
        const listeners = new Map<string, Array<(...args: unknown[]) => unknown>>()
        const logs: string[] = []
        const services: Record<string, unknown> = {
            systemPrompt: {
                context: (context: { name: string; text: string | ((c: unknown) => string) }) => {
                    contexts.push(context)
                    return () => {
                    }
                },
                getContextOrder: () => 120,
            },
        }
        const ctx = {
            logger: {
                warn: (...args: unknown[]) => logs.push(args.join(' ')), info: () => {
                }
            },
            on: (name: string, listener: (...args: unknown[]) => unknown) => {
                listeners.set(name, [...(listeners.get(name) ?? []), listener])
                return () => {
                }
            },
            inject: (deps: string[], callback: (scoped: unknown) => unknown) => {
                if (deps.every((dep) => services[dep] !== undefined)) callback(ctx)
                return () => {
                }
            },
            get: (name: string) => services[name],
        }
        return {ctx, contexts, listeners, logs}
    }

    it('keeps the turn alive when the agent proxy throws on unknown service access', async () => {
        const api = await createService()
        await api.create({kind: 'project', title: 'A 项目事实', summary: 'A', body: 'A', source: 'user-stated'})
        const {ctx, listeners, logs} = makeInjectionCtx()
        const {registerInjection} = await import('../src/host/adapters/inject.js')
        const dispose = registerInjection(ctx as never, api, DEFAULT_CONFIG)
        try {
            const listener = listeners.get('agent/pre-step')?.[0] as (...args: unknown[]) => Promise<unknown>
            expect(listener).toBeTypeOf('function')
            const decision = {messages: [] as unknown[]}
            const result = await listener(
                {
                    agent: hostileAgent({id: 's-hostile', cwd: '/repo/a'}),
                    messages: [],
                    turn: 1,
                    step: 1,
                    signal: new AbortController().signal
                },
                () => decision,
            )
            // 恒等返回是硬要求：返回 undefined 会把 agent 的决策链冲掉
            expect(result).toBe(decision)
            // 我们的逻辑被隔离，异常只留日志
            expect(logs.join(' | ')).not.toContain('failed to start')
        } finally {
            dispose()
        }
    })

    it('delivers each request its own catalog by AbortSignal identity', async () => {
        const api = await createService()
        await api.create({
            kind: 'project',
            title: 'ALPHA 事实',
            summary: 'alpha',
            body: 'alpha',
            source: 'user-stated',
            scope: 'project',
            project: projectSlug('/repo/alpha'),
        })
        await api.create({
            kind: 'project',
            title: 'BETA 事实',
            summary: 'beta',
            body: 'beta',
            source: 'user-stated',
            scope: 'project',
            project: projectSlug('/repo/beta'),
        })
        const {ctx, contexts, listeners} = makeInjectionCtx()
        const {registerInjection} = await import('../src/host/adapters/inject.js')
        const dispose = registerInjection(ctx as never, api, DEFAULT_CONFIG)
        try {
            const listener = listeners.get('agent/pre-step')?.[0] as (...args: unknown[]) => Promise<unknown>
            const signalA = new AbortController().signal
            const signalB = new AbortController().signal
            await listener({
                agent: {session: {id: 's-a', cwd: '/repo/alpha'}},
                messages: [],
                turn: 1,
                step: 1,
                signal: signalA
            }, () => ({messages: []}))
            await listener({
                agent: {session: {id: 's-b', cwd: '/repo/beta'}},
                messages: [],
                turn: 1,
                step: 1,
                signal: signalB
            }, () => ({messages: []}))

            const catalog = contexts.find((context) => context.name === 'general-memory-catalog')
            expect(catalog).toBeDefined()
            const text = catalog!.text as (context: unknown) => string
            expect(text({signal: signalA})).toContain('ALPHA 事实')
            expect(text({signal: signalA})).not.toContain('BETA 事实')
            expect(text({signal: signalB})).toContain('BETA 事实')
            expect(text({signal: signalB})).not.toContain('ALPHA 事实')
        } finally {
            dispose()
        }
    })
})

describe('并发与多实例', () => {
    it('lets only one holder into the critical section', async () => {
        // 不依赖 sleep 的时序：先手工占住锁，再验证第二个调用被拒，释放后立刻可用
        const dir = lockPath(root, 'critical')
        await mkdir(dir, {recursive: true})
        await writeFile(path.join(dir, 'owner.json'), JSON.stringify({
            pid: process.pid,
            host: hostname(),
            at: Date.now()
        }))
        const second = await withFileLock(root, 'critical', async () => 'second')
        expect(second.ok).toBe(false)
        await rm(dir, {recursive: true, force: true})
        const third = await withFileLock(root, 'critical', async () => 'third')
        expect(third).toEqual({ok: true, value: 'third'})
    })

    it('preempts a lock whose owner process is gone', async () => {
        const dir = lockPath(root, 'stale')
        await mkdir(dir, {recursive: true})
        await writeFile(path.join(dir, 'owner.json'), JSON.stringify({pid: 999_999, host: hostname(), at: 0}))
        const outcome = await withFileLock(root, 'stale', async () => 'recovered')
        expect(outcome).toEqual({ok: true, value: 'recovered'})
    })

    it('refuses to consolidate while another instance holds the lock', async () => {
        const api = await createService()
        const dir = lockPath(root, 'consolidate')
        await mkdir(dir, {recursive: true})
        await writeFile(path.join(dir, 'owner.json'), JSON.stringify({
            pid: process.pid,
            host: hostname(),
            at: Date.now()
        }))
        const result = await curate(api, DEFAULT_CONFIG)
        expect(result.skipped).toBe('locked')
        expect(await readdir(path.join(root, 'snapshots')).catch(() => [])).toHaveLength(0)
    })

    it('keeps the queue counters when two writers race', async () => {
        const api = await createService()
        // 真实的队列并发记账：两个 noteWrite 都不能丢（旧实现读-改-写会互相覆盖）
        const {Ingestor} = await import('../src/host/ingest/index.js')
        const ingestor = new Ingestor(api, DEFAULT_CONFIG)
        await Promise.all([ingestor.queue.noteWrite(), ingestor.queue.noteWrite()])
        expect(await ingestor.queue.writesLastHour()).toBe(2)
    })
})
