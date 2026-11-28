import {
  KINDS,
  ACTIVATIONS,
  SOURCES,
  CONFIDENCES,
  SCOPES,
  SHAREABLE,
  TOOL_SURFACES,
  RETRIEVAL_BACKENDS,
  WRITE_MODES,
  type MemoryConfig,
} from './host/model.js'

/**
 * Cordis 靠「interface Config 与 const Config 同名」配对；导出普通对象无效
 * （不实现 StandardSchemaV1）。枚举用 Schema.union(['a','b']) 的简写形式，
 * schemastery 会把原始值转成 Schema.const（官方 README · Shorthand Syntax）。
 *
 * 键数上限是产品约束（见 docs/08 §4.1）：前作 @a9i5k4/dsh-auto-memory 有 159 键，
 * 结果是用户一个都不改。这里只保留**有消费点**的键：删掉了早期版本里
 * 白板预算、向量检索、定时固化、同步传输、审计保留期、快照保留数等 15 个
 * 零引用键（v0.4.1）。settings UI 与 README 同步收窄。
 */
export const DEFAULT_CONFIG: MemoryConfig = {
  memoryRoot: '',
  budget: {
    alwaysChars: 2000,
    catalogChars: 1600,
    recallChars: 1600,
    globChars: 1200,
    maxShareOfRequest: 0.03,
  },
  inject: {
    enabled: true,
    // 默认不节流：目录层每轮都完整给出，注入文本只在内容变化时改变，
    // 这样 P4（逐字节幂等、保护前缀缓存）才真正成立。需要省 token 的用户
    // 可以打开 throttle，代价是每 N 步重建一次前缀（docs/04 §6）。
    throttle: false,
  },
  ingest: {
    // 「自动记忆」是产品默认姿态：先落盘、随时可撤销。suggest 留给需要先审批的用户。
    writeMode: 'auto',
    autoKinds: ['episode', 'project'],
    suggestTimeoutSec: 15,
    // LLM 兜底会消耗用户自己的模型额度，默认关闭；规则抽取覆盖绝大多数信号。
    llmExtract: false,
    dailyLlmCalls: 8,
    burstThreshold: 10,
    requireEvidence: true,
    cooldownMinutes: 30,
  },
  retrieval: {
    backend: 'auto',
    gateThreshold: 0.35,
    recallLimit: 5,
  },
  curator: {
    enabled: true,
    episodeTtlDays: 14,
    archiveAfterDays: 90,
  },
  portability: {
    projections: { agentsMdPointer: false, skills: false },
  },
  privacy: {
    sensitiveTopics: true,
    piiScan: true,
  },
  toolSurface: 'standard',
}

export interface Config extends MemoryConfig {}

// eslint-disable-next-line @typescript-eslint/no-require-imports
import Schema from '@deepseek-ai/schemastery'

const kindList = Schema.array(Schema.string()).default([...KINDS])

export const Config: Schema<MemoryConfig> = Schema.object({
  memoryRoot: Schema.string().default('').description('Empty = <dshHome>/memory (~/.dsh/memory). Point it at ~/.agents/memory only if you want other tools to read the raw files.'),

  budget: Schema.object({
    alwaysChars: Schema.number().default(DEFAULT_CONFIG.budget.alwaysChars).description('Hard cap of the always-on layer, in characters'),
    catalogChars: Schema.number().default(DEFAULT_CONFIG.budget.catalogChars).description('Hard cap of the L0 catalog layer, in characters'),
    recallChars: Schema.number().default(DEFAULT_CONFIG.budget.recallChars).description('Cap of a single memory_recall result'),
    globChars: Schema.number().default(DEFAULT_CONFIG.budget.globChars).description('Cap of glob-triggered dynamic injection'),
    maxShareOfRequest: Schema.number().default(DEFAULT_CONFIG.budget.maxShareOfRequest).description('Memory injection share of the whole request (display + alert threshold)'),
  }).default({ ...DEFAULT_CONFIG.budget }),

  inject: Schema.object({
    enabled: Schema.boolean().default(true),
    throttle: Schema.boolean().default(false).description('true = full catalog every N steps and a slim layer in between; costs a prefix-cache rebuild each switch'),
  }).default({ ...DEFAULT_CONFIG.inject }),

  ingest: Schema.object({
    writeMode: Schema.union(WRITE_MODES).default('auto').description('auto = write immediately and undo anytime; suggest = ask before writing persona/feedback/preference'),
    autoKinds: kindList,
    suggestTimeoutSec: Schema.number().default(15),
    llmExtract: Schema.boolean().default(false).description('false = rule extraction only; true spends the session model on fallback extraction'),
    dailyLlmCalls: Schema.number().default(8),
    burstThreshold: Schema.number().default(10).description('Writes per hour before auto-ingest is paused (poisoning guard)'),
    requireEvidence: Schema.boolean().default(true).description('Drop LLM candidates without a quoted evidence span'),
    cooldownMinutes: Schema.number().default(30).description('Per-project cooldown between two long-term extraction runs'),
  }).default({ ...DEFAULT_CONFIG.ingest, autoKinds: [...DEFAULT_CONFIG.ingest.autoKinds] }),

  retrieval: Schema.object({
    backend: Schema.union(RETRIEVAL_BACKENDS).default('auto'),
    gateThreshold: Schema.number().default(0.35).description('Below this score nothing is returned as a hit; dropped candidates are audited'),
    recallLimit: Schema.number().default(5),
  }).default({ ...DEFAULT_CONFIG.retrieval }),

  curator: Schema.object({
    enabled: Schema.boolean().default(true).description('Allow consolidation: merge near-duplicates, rewrite weak summaries, archive cold entries'),
    episodeTtlDays: Schema.number().default(14),
    archiveAfterDays: Schema.number().default(90),
  }).default({ ...DEFAULT_CONFIG.curator }),

  portability: Schema.object({
    projections: Schema.dict(Schema.boolean()).default({ ...DEFAULT_CONFIG.portability.projections }),
  }).default({ projections: { ...DEFAULT_CONFIG.portability.projections } }),

  privacy: Schema.object({
    sensitiveTopics: Schema.boolean().default(true).description('true = never write sensitive-topic memories'),
    piiScan: Schema.boolean().default(true),
  }).default({ ...DEFAULT_CONFIG.privacy }),

  toolSurface: Schema.union(TOOL_SURFACES).default('standard').description('minimal = 3 tools, standard = 6'),
})

/** 供测试与 doctor 使用：确认默认值本身能通过 schema 校验 */
export const CONFIG_ENUMS = { KINDS, ACTIVATIONS, SOURCES, CONFIDENCES, SCOPES, SHAREABLE }
