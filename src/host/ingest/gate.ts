import type { MemoryConfig, Source } from '../model.js'
import type { Candidate } from './extract.js'

/**
 * 写入门控（docs/09 §3–4）。五层防护里最硬的一道，作用在**数据模型入口**而不是事后清理。
 *
 * 顺序很重要：先拦密钥（硬拒绝）→ 再判敏感话题（不记）→ 再标 PII（记但不可共享）
 * → 最后判来源层级（不可信来源只能进 episode）。
 */
export interface GateVerdict {
  allow: boolean
  reason?: string
  pii: boolean
  sensitive: boolean
  shareable: 'team' | 'none'
  /** 被降级的来源：tool-output / web-content 只能留在 episode 层 */
  longTermAllowed: boolean
}

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9]{16,}\b/, // OpenAI / Anthropic 风格
  /\bghp_[A-Za-z0-9]{20,}\b/, // GitHub PAT
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/, // AWS
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/, // Slack
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, // JWT
  /\b(?:password|passwd|api[_-]?key|secret|token)\s*[=:]\s*\S{6,}/i,
]

const PII_PATTERNS: RegExp[] = [
  /\b1[3-9]\d{9}\b/, // 中国手机号
  /\b\d{17}[\dXx]\b/, // 身份证
  /\b[\w.%+-]+@[\w.-]+\.[A-Za-z]{2,}\b/, // 邮箱
  // 银行卡：16–19 位、允许 4 位一组的分隔。旧实现 `(?:\d[ -]?){13,19}` 会把
  // 版本号 / 时间戳之类的长数字串全标成 PII，导致正常记忆被排除出导出。
  /\b(?:\d{4}[ -]?){3}\d{1,7}\b/,
  /\b(?:\d{1,3}\.){3}\d{1,3}\b/, // IP
]

/**
 * 敏感话题：**必须词级匹配**。
 *
 * 旧实现是裸子串 `/精神/`、`/诊断/`，于是"开源精神""匠人精神""技术诊断""gcd 诊断"
 * 这类正常协作纪律会被整条静默拒绝。这里只保留明确指向个人隐私健康的完整词，
 * 并且英文侧同样要求完整单词。
 */
const SENSITIVE_PATTERNS: RegExp[] = [
  /(抑郁症|焦虑症|双相障碍|双相情感障碍|精神疾病|精神病|心理疾病|心理健康诊断|精神科|病史|诊断书|处方药|用药记录|怀孕|孕期|流产|性取向|性生活|宗教信仰|洗礼|政治立场|党派|选举投票|诉讼|判决书|犯罪记录|未成年人)/,
  /\b(depression|anxiety disorder|bipolar|diagnosis|diagnosed|medication|pregnan\w*|sexual orientation|religio\w*|political affiliation|law ?suit|conviction)\b/i,
]

/** 密钥是硬拒绝：连审计里都不记内容，只记"拦了一次密钥写入" */
export function scanSecrets(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text))
}

export function scanPii(text: string): boolean {
  return PII_PATTERNS.some((pattern) => pattern.test(text))
}

export function isSensitiveTopic(text: string): boolean {
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(text))
}

/** 不可信来源只能进 episode 层（晋升需用户批准或热度，见 docs/05 §3） */
export const LONG_TERM_SOURCES: ReadonlySet<Source> = new Set<Source>([
  'user-stated',
  'manual',
  'imported',
  'model-inferred',
  'team',
])

export function gateCandidate(
  candidate: Candidate,
  config: MemoryConfig,
  counters: { writesLastHour: number },
): GateVerdict {
  const text = `${candidate.title}\n${candidate.summary}\n${candidate.body}\n${candidate.evidence}`

  if (scanSecrets(text)) {
    return { allow: false, reason: 'secret-detected', pii: false, sensitive: false, shareable: 'none', longTermAllowed: false }
  }
  if (config.privacy.sensitiveTopics && isSensitiveTopic(text)) {
    return { allow: false, reason: 'sensitive-topic', pii: false, sensitive: true, shareable: 'none', longTermAllowed: false }
  }
  if (candidate.evidence.trim().length === 0 && config.ingest.requireEvidence) {
    return { allow: false, reason: 'missing-evidence', pii: false, sensitive: false, shareable: 'none', longTermAllowed: false }
  }
  if (counters.writesLastHour >= config.ingest.burstThreshold) {
    return { allow: false, reason: 'burst-circuit-breaker', pii: false, sensitive: false, shareable: 'none', longTermAllowed: false }
  }

  const pii = config.privacy.piiScan && scanPii(text)
  return {
    allow: true,
    pii,
    sensitive: false,
    // PII 条目永不进团队同步与仓库投影（默认 sharePii=false）
    shareable: pii ? 'none' : 'team',
    longTermAllowed: LONG_TERM_SOURCES.has(candidate.source),
  }
}
