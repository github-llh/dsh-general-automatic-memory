import {mkdir, readFile, rm, stat, writeFile} from 'node:fs/promises'
import {hostname} from 'node:os'
import path from 'node:path'
import {resolveInRoot} from './files.js'
import {DIRS} from './paths.js'

/**
 * 跨进程的轻量互斥锁。
 *
 * 为什么需要：`memoryRoot` 是**机器级共享目录**，桌面端和 `dsh web` 可能同时打开同一份
 * 记忆；同一进程里也可能有多个 turn 并发。`ingest.json` 这类"读-改-写"文件在没有锁时
 * 会丢时间戳（冷却窗口与突增熔断跟着失效），固化并发跑会互相覆盖。
 *
 * 设计取舍：
 * - 用 `mkdir` 的原子性做锁原语（跨平台，不依赖 flock）。
 * - 锁里只放 owner 信息，**不做业务**：持有时间必须在毫秒级。
 * - 拿不到锁**不阻塞主流程**：调用方拿到 `busy` 后降级（跳过这一次记账，或直接返回）。
 * - 超过 `staleMs` 的锁视为持有者已崩溃，可抢占；避免一个异常退出的进程永久锁死目录。
 *
 * 这不是分布式锁：只覆盖本机同一文件系统上的多进程，够用即可。
 */
export interface LockOptions {
    /** 等待锁的时长；0 = 不等待，立即返回 busy */
    waitMs?: number
    /** 超过这个时长未释放的锁视为陈旧，可抢占 */
    staleMs?: number
    /** 轮询间隔 */
    pollMs?: number
}

export type LockOutcome<T> = { ok: true; value: T } | { ok: false; reason: 'busy' | 'timeout' | 'error' }

interface LockOwner {
    pid: number
    host: string
    at: number
}

const DEFAULT_STALE_MS = 30_000
const DEFAULT_POLL_MS = 25

/** 锁文件放在 `.cache/locks/<name>.lock`，随 `.cache` 一起可丢弃 */
export function lockPath(root: string, name: string): string {
    if (!/^[a-zA-Z0-9._-]{1,64}$/.test(name)) throw new Error(`invalid lock name: ${name}`)
    return resolveInRoot(root, path.posix.join(DIRS.cache, 'locks', `${name}.lock`))
}

export async function withFileLock<T>(
    root: string,
    name: string,
    run: () => Promise<T>,
    options: LockOptions = {},
): Promise<LockOutcome<T>> {
    const dir = lockPath(root, name)
    const waitMs = options.waitMs ?? 0
    const staleMs = options.staleMs ?? DEFAULT_STALE_MS
    const pollMs = options.pollMs ?? DEFAULT_POLL_MS
    const deadline = Date.now() + waitMs
    // 锁目录的父级先建好；锁本身必须用非 recursive 的 mkdir 才能拿到原子性
    await mkdir(path.dirname(dir), {recursive: true, mode: 0o700}).catch(() => {
    })

    for (; ;) {
        const acquired = await tryAcquire(dir, staleMs)
        if (acquired) {
            try {
                return {ok: true, value: await run()}
            } finally {
                await rm(dir, {recursive: true, force: true}).catch(() => {
                })
            }
        }
        if (Date.now() >= deadline) return {ok: false, reason: waitMs > 0 ? 'timeout' : 'busy'}
        await new Promise((resolve) => setTimeout(resolve, pollMs))
    }
}

async function tryAcquire(dir: string, staleMs: number): Promise<boolean> {
    try {
        await mkdir(dir, {recursive: false, mode: 0o700})
        const owner: LockOwner = {pid: process.pid, host: hostname(), at: Date.now()}
        await writeFile(path.join(dir, 'owner.json'), `${JSON.stringify(owner)}\n`, 'utf8').catch(() => {
        })
        return true
    } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause
    }
    // 已存在：判断是否陈旧（持有者崩溃 / 时钟跳变），陈旧就抢占一次
    if (!(await isStale(dir, staleMs))) return false
    await rm(dir, {recursive: true, force: true}).catch(() => {
    })
    try {
        await mkdir(dir, {recursive: false, mode: 0o700})
        await writeFile(path.join(dir, 'owner.json'), `${JSON.stringify({
            pid: process.pid,
            host: hostname(),
            at: Date.now()
        })}\n`, 'utf8').catch(() => {
        })
        return true
    } catch {
        return false
    }
}

async function isStale(dir: string, staleMs: number): Promise<boolean> {
    try {
        const info = await stat(dir)
        if (Date.now() - info.mtimeMs > staleMs) return true
        const owner = JSON.parse(await readFile(path.join(dir, 'owner.json'), 'utf8')) as Partial<LockOwner>
        if (typeof owner.at === 'number' && Date.now() - owner.at > staleMs) return true
        // 同机且该 pid 已不存在 → 立刻可抢占，不必等满 staleMs
        if (owner.host === hostname() && typeof owner.pid === 'number' && !isAlive(owner.pid)) return true
        return false
    } catch {
        // 目录刚好被释放，或 owner 还没写出来：交给下一轮重试
        return false
    }
}

function isAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (cause) {
        return (cause as NodeJS.ErrnoException).code === 'EPERM'
    }
}
