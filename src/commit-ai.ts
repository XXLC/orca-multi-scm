import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  execProcess,
  findInPath,
  isFileReadable,
  resolveCommandForSpawn,
  type ResolvedCommand
} from './exec.ts'
import { GitCommandError, type BranchCompareContext, type CommitDiffContext } from './git.ts'
import type {
  AgentOption,
  AiMrDraftResult,
  AiMrReviewResult,
  AiReviewFinding,
  CommitAgentId,
  CommitEffort,
  CommitLanguage,
  CommitStyle,
  CommitSuggestionResult,
  EffortOption,
  ModelOption,
  MrDetail
} from './protocol.ts'

export { findInPath, resolveCommandForSpawn, type ResolvedCommand }

export type ConcreteAgentId = Exclude<CommitAgentId, 'auto'>

export const AGENT_EFFORT_LEVEL_RE = /^[a-z][a-z0-9-]{0,31}$/

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:@/-]{1,120}$/

const KNOWN_EFFORT_LABELS: Record<string, string> = {
  none: 'None',
  off: 'Off',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
  ultra: 'Ultra',
  persistent: 'Persistent'
}

export function formatEffortLabel(id: string): string {
  const lower = id.toLowerCase()
  if (KNOWN_EFFORT_LABELS[lower]) return KNOWN_EFFORT_LABELS[lower]
  return id
    .split('-')
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ''))
    .join(' ')
}

function toEffortOptions(ids: readonly string[]): EffortOption[] {
  const seen = new Set<string>()
  const out: EffortOption[] = []
  for (const raw of ids) {
    const id = raw.trim().toLowerCase()
    if (!id || !AGENT_EFFORT_LEVEL_RE.test(id) || seen.has(id)) continue
    seen.add(id)
    out.push({ id, label: formatEffortLabel(id) })
  }
  return out
}

const AGENT_DEFS: readonly {
  id: ConcreteAgentId
  orcaSpecId: string | null
  label: string
  command: string
  supportsEffortFlag: boolean
  defaultModels: ModelOption[]
  fallbackEfforts: EffortOption[]
}[] = [
  {
    id: 'claude',
    orcaSpecId: 'claude',
    label: 'Claude Code (claude)',
    command: 'claude',
    supportsEffortFlag: true,
    defaultModels: [
      { id: 'haiku', label: 'Haiku (fast)', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh', 'max']) },
      { id: 'sonnet', label: 'Sonnet (balanced)', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh', 'max']) },
      { id: 'opus', label: 'Opus', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh', 'max']) }
    ],
    fallbackEfforts: toEffortOptions(['low', 'medium', 'high', 'xhigh', 'max'])
  },
  {
    id: 'codex',
    orcaSpecId: 'codex',
    label: 'Codex (codex)',
    command: 'codex',
    supportsEffortFlag: true,
    defaultModels: [
      { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh']) },
      { id: 'gpt-5.5', label: 'GPT-5.5', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh']) },
      { id: 'gpt-5.4', label: 'GPT-5.4', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh']) },
      { id: 'gpt-5.4-mini', label: 'GPT-5.4 Mini (fast)', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh']) },
      { id: 'gpt-5.3-codex', label: 'GPT-5.3 Codex', efforts: toEffortOptions(['low', 'medium', 'high', 'xhigh']) }
    ],
    fallbackEfforts: toEffortOptions(['low', 'medium', 'high', 'xhigh'])
  },
  {
    id: 'agy',
    orcaSpecId: 'antigravity',
    label: 'Antigravity (agy)',
    command: 'agy',
    supportsEffortFlag: true,
    defaultModels: [
      { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' }
    ],
    fallbackEfforts: toEffortOptions(['none', 'low', 'medium', 'high', 'xhigh', 'max'])
  },
  {
    id: 'codewhale',
    orcaSpecId: null,
    label: 'CodeWhale / DeepSeek (codewhale)',
    command: 'codewhale',
    supportsEffortFlag: false,
    defaultModels: [
      { id: 'deepseek-flash', label: 'deepseek-flash (fast)' },
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro' }
    ],
    fallbackEfforts: []
  },
  {
    id: 'gemini',
    orcaSpecId: null,
    label: 'Gemini CLI (gemini)',
    command: 'gemini',
    supportsEffortFlag: false,
    defaultModels: [
      { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash' },
      { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro' }
    ],
    fallbackEfforts: []
  },
  {
    id: 'opencode',
    orcaSpecId: 'opencode',
    label: 'OpenCode (opencode)',
    command: 'opencode',
    supportsEffortFlag: true,
    defaultModels: [],
    fallbackEfforts: toEffortOptions(['low', 'medium', 'high', 'xhigh'])
  }
]

const CACHE_TTL_MS = 5 * 60_000
let cachedAgentOptions: { fetchedAt: number; agents: AgentOption[] } | null = null
let latestProbeGeneration = 0

export function parseAgyModelsOutput(stdout: string): ModelOption[] {
  const models: ModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('Fetching ')) continue
    const tabIdx = line.indexOf('\t')
    if (tabIdx > 0) {
      const id = line.slice(0, tabIdx).trim()
      const label = line.slice(tabIdx + 1).trim()
      if (SAFE_MODEL_RE.test(id)) {
        models.push({ id, label: label || id })
      }
    }
  }
  return models
}

export function parseCodewhaleModelsOutput(stdout: string): ModelOption[] {
  const models: ModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s*(?:\*\s+)?([a-zA-Z0-9._:/-]+)\s*$/.exec(rawLine)
    if (!match) continue
    const id = match[1].trim()
    if (!id || id.includes('=') || id.startsWith('source') || seen.has(id) || !SAFE_MODEL_RE.test(id)) {
      continue
    }
    seen.add(id)
    models.push({ id, label: id })
  }
  return models
}

export function parseLineModelsOutput(stdout: string): ModelOption[] {
  const models: ModelOption[] = []
  const seen = new Set<string>()
  for (const rawLine of stdout.split(/\r?\n/)) {
    const id = rawLine.trim()
    if (!id || id.includes(' ') || seen.has(id) || !SAFE_MODEL_RE.test(id)) continue
    seen.add(id)
    models.push({ id, label: id })
  }
  return models
}

export function parseClaudeLiveModelsOutput(stdout: string): ModelOption[] {
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('{') || !line.includes('control_response')) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch {
      continue
    }
    const obj = parsed as {
      type?: string
      response?: { subtype?: string; response?: { models?: unknown[] } }
    }
    if (obj.type !== 'control_response' || obj.response?.subtype !== 'success') continue
    const rawModels = obj.response.response?.models
    if (!Array.isArray(rawModels)) continue

    const models: ModelOption[] = []
    const seen = new Set<string>()
    for (const entry of rawModels) {
      if (!entry || typeof entry !== 'object') continue
      const m = entry as {
        value?: string
        displayName?: string
        disabled?: boolean
        supportsEffort?: boolean
        supportedEffortLevels?: unknown[]
      }
      if (m.disabled === true) continue
      const id = typeof m.value === 'string' ? m.value.trim() : ''
      if (!id || id === 'default' || seen.has(id) || !SAFE_MODEL_RE.test(id)) continue
      seen.add(id)
      const label = typeof m.displayName === 'string' && m.displayName.trim() ? m.displayName.trim() : id
      const efforts =
        m.supportsEffort === true && Array.isArray(m.supportedEffortLevels)
          ? toEffortOptions(m.supportedEffortLevels.filter((v): v is string => typeof v === 'string'))
          : []
      models.push(efforts.length > 0 ? { id, label, efforts } : { id, label })
    }
    if (models.length > 0) return models
  }
  return []
}

export function parseCodexModelsCache(rawJson: string): ModelOption[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(rawJson)
  } catch {
    return []
  }
  const list = Array.isArray((parsed as { models?: unknown[] })?.models)
    ? ((parsed as { models: unknown[] }).models)
    : []

  const models: ModelOption[] = []
  const seen = new Set<string>()
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const m = item as {
      slug?: string
      id?: string
      display_name?: string
      visibility?: string
      supported_reasoning_levels?: unknown[]
    }
    if (m.visibility === 'hide' || m.visibility === 'hidden') continue
    const id = (typeof m.slug === 'string' ? m.slug : typeof m.id === 'string' ? m.id : '').trim()
    if (!id || seen.has(id) || !SAFE_MODEL_RE.test(id)) continue
    seen.add(id)
    const label = typeof m.display_name === 'string' && m.display_name.trim() ? m.display_name.trim() : id
    const rawLevels = Array.isArray(m.supported_reasoning_levels) ? m.supported_reasoning_levels : []
    const effortIds: string[] = []
    for (const lvl of rawLevels) {
      if (typeof lvl === 'string') {
        effortIds.push(lvl)
      } else if (lvl && typeof lvl === 'object' && typeof (lvl as { effort?: unknown }).effort === 'string') {
        effortIds.push((lvl as { effort: string }).effort)
      }
    }
    const efforts = toEffortOptions(effortIds)
    models.push(efforts.length > 0 ? { id, label, efforts } : { id, label })
  }
  return models
}

async function resolveOrcaSpecCandidates(): Promise<string[]> {
  const relSpec = path.join(
    'app.asar.unpacked',
    'out',
    'shared',
    'source-control',
    'ai',
    'generation',
    'commit-message-agent-spec.js'
  )
  const candidates: string[] = []

  const cliCmd = process.env.ORCA_CLI_COMMAND
  if (cliCmd) {
    // <resources>/bin/orca.exe -> <resources>/<relSpec>
    candidates.push(path.resolve(path.dirname(cliCmd), '..', relSpec))
  }

  // Worker often runs under Orca's bundled Node/Electron inside <install>/resources/...
  let cur = path.dirname(process.execPath)
  for (let i = 0; i < 4; i++) {
    candidates.push(path.join(cur, relSpec))
    candidates.push(path.join(cur, 'resources', relSpec))
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }

  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
    candidates.push(path.join(localAppData, 'Programs', 'orca', 'resources', relSpec))
  } else if (process.platform === 'darwin') {
    candidates.push(path.join('/Applications', 'Orca.app', 'Contents', 'Resources', relSpec))
    candidates.push(path.join(os.homedir(), 'Applications', 'Orca.app', 'Contents', 'Resources', relSpec))
  } else {
    candidates.push(path.join('/opt', 'Orca', 'resources', relSpec))
    candidates.push(path.join('/usr', 'lib', 'orca', 'resources', relSpec))
  }

  const unique: string[] = []
  const seen = new Set<string>()
  for (const c of candidates) {
    const key = process.platform === 'win32' ? c.toLowerCase() : c
    if (!seen.has(key)) {
      seen.add(key)
      unique.push(c)
    }
  }
  return unique
}

type OrcaCatalogEntry = {
  models: ModelOption[]
  efforts: EffortOption[]
}

async function loadOrcaRuntimeCatalog(): Promise<Map<string, OrcaCatalogEntry>> {
  const result = new Map<string, OrcaCatalogEntry>()
  const candidates = await resolveOrcaSpecCandidates()

  for (const specPath of candidates) {
    if (!(await isFileReadable(specPath))) continue
    try {
      const req = createRequire(specPath)
      const mod = req(specPath) as {
        listCommitMessageAgentCapabilities?: () => {
          id?: string
          models?: {
            id?: string
            label?: string
            thinkingLevels?: { id?: string; label?: string }[]
          }[]
        }[]
      }
      if (typeof mod?.listCommitMessageAgentCapabilities !== 'function') continue
      const caps = mod.listCommitMessageAgentCapabilities()
      if (!Array.isArray(caps)) continue

      for (const cap of caps) {
        if (!cap?.id || !Array.isArray(cap.models)) continue
        const models: ModelOption[] = []
        const allEffortIds: string[] = []
        for (const m of cap.models) {
          const id = typeof m?.id === 'string' ? m.id.trim() : ''
          if (!id || id === 'default' || id === 'auto' || !SAFE_MODEL_RE.test(id)) continue
          const label = typeof m?.label === 'string' && m.label.trim() ? m.label.trim() : id
          const effortIds = Array.isArray(m?.thinkingLevels)
            ? m.thinkingLevels
                .map((lvl) => (typeof lvl?.id === 'string' ? lvl.id.trim() : ''))
                .filter(Boolean)
            : []
          const efforts = toEffortOptions(effortIds)
          for (const e of efforts) allEffortIds.push(e.id)
          models.push(efforts.length > 0 ? { id, label, efforts } : { id, label })
        }
        result.set(cap.id, {
          models,
          efforts: toEffortOptions(allEffortIds)
        })
      }
      if (result.size > 0) return result
    } catch {
      // Ignore if Orca internal module shape changes in a future release
    }
  }
  return result
}

async function probeLiveProviderModels(agentId: ConcreteAgentId): Promise<ModelOption[]> {
  if (agentId === 'codex') {
    const cachePath = path.join(os.homedir(), '.codex', 'models_cache.json')
    try {
      const raw = await fs.readFile(cachePath, 'utf8')
      return parseCodexModelsCache(raw)
    } catch {
      return []
    }
  }

  if (agentId === 'claude') {
    const resolved = await resolveCommandForSpawn('claude')
    if (!resolved) return []
    try {
      const stdinPayload = `${JSON.stringify({
        type: 'control_request',
        request_id: 'multi-scm-models',
        request: { subtype: 'list_models' }
      })}\n`
      const res = await execProcess(
        resolved,
        ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'],
        {
          cwd: os.tmpdir(),
          stdin: stdinPayload,
          timeoutMs: 8_000,
          stopOnOutput: 'control_response'
        }
      )
      return parseClaudeLiveModelsOutput(res.stdout)
    } catch {
      return []
    }
  }

  if (agentId === 'agy') {
    const resolved = await resolveCommandForSpawn('agy')
    if (!resolved) return []
    try {
      const res = await execProcess(resolved, ['models'], { cwd: os.tmpdir(), timeoutMs: 8_000 })
      return res.exitCode === 0 ? parseAgyModelsOutput(res.stdout) : []
    } catch {
      return []
    }
  }

  if (agentId === 'codewhale') {
    const resolved = await resolveCommandForSpawn('codewhale')
    if (!resolved) return []
    try {
      const res = await execProcess(resolved, ['models'], { cwd: os.tmpdir(), timeoutMs: 8_000 })
      return res.exitCode === 0 ? parseCodewhaleModelsOutput(res.stdout) : []
    } catch {
      return []
    }
  }

  if (agentId === 'opencode') {
    const resolved = await resolveCommandForSpawn('opencode')
    if (!resolved) return []
    try {
      const res = await execProcess(resolved, ['models'], { cwd: os.tmpdir(), timeoutMs: 8_000 })
      return res.exitCode === 0 ? parseLineModelsOutput(res.stdout) : []
    } catch {
      return []
    }
  }

  return []
}

function mergeModelLists(...lists: ModelOption[][]): ModelOption[] {
  const byId = new Map<string, ModelOption>()
  for (const list of lists) {
    for (const item of list) {
      const existing = byId.get(item.id)
      if (!existing) {
        byId.set(item.id, { ...item })
      } else if ((!existing.efforts || existing.efforts.length === 0) && item.efforts?.length) {
        byId.set(item.id, { ...existing, efforts: item.efforts })
      }
    }
  }
  return Array.from(byId.values())
}

function mergeEffortOptions(models: ModelOption[], ...extraLists: EffortOption[][]): EffortOption[] {
  const ids: string[] = []
  for (const list of extraLists) {
    for (const e of list) ids.push(e.id)
  }
  for (const m of models) {
    if (m.efforts) {
      for (const e of m.efforts) ids.push(e.id)
    }
  }
  return toEffortOptions(ids)
}

export async function detectAvailableAgents(options?: {
  refreshModels?: boolean
}): Promise<AgentOption[]> {
  if (
    !options?.refreshModels &&
    cachedAgentOptions &&
    Date.now() - cachedAgentOptions.fetchedAt < CACHE_TTL_MS
  ) {
    return cachedAgentOptions.agents
  }

  const probeGen = ++latestProbeGeneration
  const orcaCatalog = await loadOrcaRuntimeCatalog()

  const agents = await Promise.all(
    AGENT_DEFS.map(async (def) => {
      const found = await findInPath(def.command)
      const orcaEntry = def.orcaSpecId ? orcaCatalog.get(def.orcaSpecId) : undefined
      const liveModels = found ? await probeLiveProviderModels(def.id) : []

      const suggestedModels = mergeModelLists(
        liveModels,
        orcaEntry?.models ?? [],
        def.defaultModels
      )

      const supportedEfforts = def.supportsEffortFlag
        ? mergeEffortOptions(suggestedModels, orcaEntry?.efforts ?? [], def.fallbackEfforts)
        : []

      return {
        id: def.id,
        label: def.label,
        available: Boolean(found),
        suggestedModels,
        supportedEfforts
      }
    })
  )

  if (probeGen === latestProbeGeneration) {
    cachedAgentOptions = { fetchedAt: Date.now(), agents }
  }
  return agents
}

export const VALID_COMMIT_LANGUAGES: readonly CommitLanguage[] = [
  'auto',
  'en',
  'zh',
  'zh-Hant',
  'ko',
  'ja',
  'es',
  'fr',
  'pt',
  'ru',
  'tr',
  'de',
  'vi'
]

const LANGUAGE_INSTRUCTIONS: Record<Exclude<CommitLanguage, 'auto'>, string> = {
  en: 'Write the commit message in clear, natural English.',
  zh: 'Write the commit message in clear, natural Simplified Chinese (中文（简体）).',
  'zh-Hant': 'Write the commit message in clear, natural Traditional Chinese as used in Taiwan (繁體中文（台灣）).',
  ko: 'Write the commit message in clear, natural Korean (한국어).',
  ja: 'Write the commit message in clear, natural Japanese (日本語).',
  es: 'Write the commit message in clear, natural Spanish (Español).',
  fr: 'Write the commit message in clear, natural French (Français).',
  pt: 'Write the commit message in clear, natural Brazilian Portuguese (Português do Brasil).',
  ru: 'Write the commit message in clear, natural Russian (Русский).',
  tr: 'Write the commit message in clear, natural Turkish (Türkçe).',
  de: 'Write the commit message in clear, natural German (Deutsch).',
  vi: 'Write the commit message in clear, natural Vietnamese with full diacritics (Tiếng Việt có dấu đầy đủ).'
}

export function resolveEffectiveLanguage(
  language: CommitLanguage,
  clientLocale?: string
): { code: string; instruction: string } {
  if (language !== 'auto') {
    return {
      code: language,
      instruction: LANGUAGE_INSTRUCTIONS[language] ?? LANGUAGE_INSTRUCTIONS.en
    }
  }

  const raw = (clientLocale || '').trim()
  if (!raw) {
    return { code: 'en', instruction: LANGUAGE_INSTRUCTIONS.en }
  }
  const normalized = raw.replace(/_/g, '-')
  const lower = normalized.toLowerCase()
  if (lower.startsWith('zh-hant') || lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo') {
    return { code: 'zh-Hant', instruction: LANGUAGE_INSTRUCTIONS['zh-Hant'] }
  }
  const base = lower.split('-')[0] as Exclude<CommitLanguage, 'auto'>
  if (base in LANGUAGE_INSTRUCTIONS) {
    return { code: base, instruction: LANGUAGE_INSTRUCTIONS[base] }
  }
  return {
    code: normalized,
    instruction: `Write the commit message in clear, natural language matching BCP-47 locale "${normalized}".`
  }
}

export function buildCommitPrompt(params: {
  context: CommitDiffContext
  language: CommitLanguage
  clientLocale?: string
  style: CommitStyle
  extraPrompt?: string
}): string {
  const { context, language, clientLocale, style, extraPrompt } = params
  const resolvedLang = resolveEffectiveLanguage(language, clientLocale)
  const langInstruction = resolvedLang.instruction

  let styleInstruction = ''
  if (style === 'conventional') {
    styleInstruction =
      'Use Conventional Commits format: `<type>(<scope>): <short summary>` (keep type in English: feat, fix, refactor, docs, style, test, chore, perf, build, ci; write the summary and optional body in the requested language). If there are multiple notable changes, add a blank line followed by up to 3 concise bullet points.'
  } else if (style === 'concise') {
    styleInstruction =
      'Output a single concise subject line (max 72 characters) summarizing the core change in the requested language.'
  } else {
    styleInstruction =
      'Write a 1-line summary (max 72 characters), followed by a blank line and 2 to 5 bullet points describing the key changes in the requested language.'
  }

  const recentBlock =
    context.recentCommits.length > 0
      ? `Recent commits in this repository:\n${context.recentCommits.map((c) => `- ${c}`).join('\n')}`
      : ''

  const extraBlock = extraPrompt?.trim() ? `Additional user instructions:\n${extraPrompt.trim()}` : ''

  return [
    'You are an assistant that writes accurate Git commit messages based on the actual diff.',
    langInstruction,
    styleInstruction,
    'Strict rules: output ONLY the raw plain-text commit message. Do not wrap in markdown code fences (```), do not add any preamble or explanation, and do not use emojis or decorative symbols.',
    extraBlock,
    `Repository: ${context.repoName} | Branch: ${context.branch} | Scope: ${context.scope === 'staged' ? 'Staged changes' : 'Working tree'} (${context.fileCount} files)`,
    recentBlock,
    `Changed files:\n${context.fileSummary}`,
    `Diff:\n${context.diffText}`
  ]
    .filter(Boolean)
    .join('\n\n')
}

export function sanitizeCommitMessage(raw: string): string {
  let text = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()

  const fenceMatch = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/m.exec(text)
  if (fenceMatch && text.startsWith('```') && text.endsWith('```')) {
    text = fenceMatch[1].trim()
  }

  const lines = text.split(/\r?\n/)
  while (
    lines.length > 1 &&
    /^(here is|here's|suggested commit|commit message|nội dung commit|gợi ý commit)/i.test(
      lines[0].trim()
    )
  ) {
    lines.shift()
    while (lines.length > 0 && !lines[0].trim()) lines.shift()
  }
  text = lines.join('\n').trim()

  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim()
  }

  return text
}

export function validateModelName(model: string): string {
  const trimmed = model.trim()
  if (!trimmed) return ''
  if (!SAFE_MODEL_RE.test(trimmed)) {
    throw new GitCommandError(
      'Model name contains invalid characters. Allowed characters: letters, digits, and . _ : @ / -'
    )
  }
  return trimmed
}

export function validateEffortLevel(effort: string): string {
  const trimmed = effort.trim().toLowerCase()
  if (!trimmed) return ''
  if (!AGENT_EFFORT_LEVEL_RE.test(trimmed)) {
    throw new GitCommandError(
      'Reasoning effort level is invalid. Use lowercase letters, digits, or hyphens (e.g., low, medium, high, xhigh, max, ultra).'
    )
  }
  return trimmed
}

export function resolveEffortForAgent(
  agentId: ConcreteAgentId,
  effort: CommitEffort | undefined,
  modelId?: string
): string | null {
  const normalized = validateEffortLevel(effort || '')
  if (!normalized) return null
  const def = AGENT_DEFS.find((d) => d.id === agentId)
  if (!def || !def.supportsEffortFlag) return null

  if (modelId && cachedAgentOptions) {
    const cachedAgent = cachedAgentOptions.agents.find((a) => a.id === agentId)
    const matchedModel = cachedAgent?.suggestedModels.find((m) => m.id === modelId)
    if (matchedModel?.efforts && matchedModel.efforts.length > 0) {
      const supported = matchedModel.efforts.some((e) => e.id === normalized)
      if (!supported) return null
    }
  }
  return normalized
}

async function runAgentPrompt(params: {
  agent: CommitAgentId
  model: string
  effort?: CommitEffort
  prompt: string
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<{ rawOutput: string; agentUsed: ConcreteAgentId; modelUsed: string; effortUsed: string | null }> {
  const model = validateModelName(params.model || '')
  const timeoutMs = params.timeoutMs ?? 90_000

  let chosenId: ConcreteAgentId | null = null
  if (params.agent === 'auto') {
    for (const def of AGENT_DEFS) {
      if (await findInPath(def.command)) {
        chosenId = def.id
        break
      }
    }
    if (!chosenId) {
      throw new GitCommandError(
        'No supported CLI agent found in PATH (claude, codex, agy, codewhale, gemini, opencode).'
      )
    }
  } else {
    chosenId = params.agent
  }

  const def = AGENT_DEFS.find((d) => d.id === chosenId)
  if (!def) {
    throw new GitCommandError(`Unsupported agent: ${params.agent}`)
  }

  const resolved = await resolveCommandForSpawn(def.command)
  if (!resolved) {
    throw new GitCommandError(
      `Command "${def.command}" was not found in PATH. Install it or choose another agent in AI Settings.`
    )
  }

  const effectiveEffort = resolveEffortForAgent(chosenId, params.effort, model)
  const prompt = params.prompt
  let rawOutput = ''

  // Run prompt-only AI CLIs inside an empty temporary directory so untrusted diffs
  // cannot persuade tool-enabled CLIs to read workspace secrets (e.g., .env) or mutate repo files.
  const isolatedCwd = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-multi-scm-ai-cwd-'))
  try {
    if (chosenId === 'claude') {
      const args = [
        '-p',
        '--output-format',
        'text',
        '--no-session-persistence',
        '--tools',
        '',
        '--disable-slash-commands'
      ]
      if (model) args.push('--model', model)
      if (effectiveEffort) args.push('--effort', effectiveEffort)
      const res = await execProcess(resolved, args, {
        cwd: isolatedCwd,
        stdin: prompt,
        timeoutMs,
        signal: params.signal
      })
      if (res.exitCode !== 0) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `claude exited with code ${res.exitCode}`)
      }
      rawOutput = res.stdout
    } else if (chosenId === 'codex') {
      const outFile = path.join(isolatedCwd, 'codex-out.txt')
      const args = [
        'exec',
        '--ephemeral',
        '--sandbox',
        'read-only',
        '--skip-git-repo-check',
        '-o',
        outFile
      ]
      if (model) args.push('--model', model)
      if (effectiveEffort) args.push('-c', `model_reasoning_effort=${effectiveEffort}`)
      args.push('-')
      const res = await execProcess(resolved, args, {
        cwd: isolatedCwd,
        stdin: prompt,
        timeoutMs,
        signal: params.signal
      })
      if (res.exitCode !== 0) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `codex exited with code ${res.exitCode}`)
      }
      const fileContent = await fs.readFile(outFile, 'utf8').catch(() => '')
      rawOutput = fileContent.trim() || res.stdout
    } else if (chosenId === 'agy') {
      const args = ['--output-format', 'text', '--disable-slash-commands']
      if (model) args.push('--model', model)
      if (effectiveEffort) args.push('--effort', effectiveEffort)
      args.push('--print', prompt)
      const res = await execProcess(resolved, args, { cwd: isolatedCwd, timeoutMs, signal: params.signal })
      if (res.exitCode !== 0) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `agy exited with code ${res.exitCode}`)
      }
      rawOutput = res.stdout
    } else if (chosenId === 'codewhale') {
      const args = ['exec', '--output-format', 'text']
      if (model) args.push('--model', model)
      args.push('--', prompt)
      const res = await execProcess(resolved, args, { cwd: isolatedCwd, timeoutMs, signal: params.signal })
      if (res.exitCode !== 0) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `codewhale exited with code ${res.exitCode}`)
      }
      rawOutput = res.stdout
    } else if (chosenId === 'gemini') {
      const args: string[] = ['--sandbox']
      if (model) args.push('--model', model)
      args.push('-p', prompt)
      const res = await execProcess(resolved, args, { cwd: isolatedCwd, timeoutMs, signal: params.signal })
      if (res.exitCode !== 0) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `gemini exited with code ${res.exitCode}`)
      }
      rawOutput = res.stdout
    } else if (chosenId === 'opencode') {
      const args = ['run']
      if (model) args.push('--model', model)
      if (effectiveEffort) args.push('--variant', effectiveEffort)
      args.push(prompt)
      const res = await execProcess(resolved, args, { cwd: isolatedCwd, timeoutMs, signal: params.signal })
      if (res.exitCode !== 0) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `opencode exited with code ${res.exitCode}`)
      }
      rawOutput = res.stdout
    }
  } finally {
    await fs.rm(isolatedCwd, { recursive: true, force: true }).catch(() => undefined)
  }

  return {
    rawOutput,
    agentUsed: chosenId,
    modelUsed: model || 'default',
    effortUsed: effectiveEffort
  }
}

export async function generateCommitMessage(params: {
  agent: CommitAgentId
  model: string
  effort?: CommitEffort
  context: CommitDiffContext
  language: CommitLanguage
  clientLocale?: string
  style: CommitStyle
  extraPrompt?: string
  cwd: string
  timeoutMs?: number
  signal?: AbortSignal
}): Promise<CommitSuggestionResult> {
  const prompt = buildCommitPrompt({
    context: params.context,
    language: params.language,
    clientLocale: params.clientLocale,
    style: params.style,
    extraPrompt: params.extraPrompt
  })

  const run = await runAgentPrompt({
    agent: params.agent,
    model: params.model,
    effort: params.effort,
    prompt,
    cwd: params.cwd,
    timeoutMs: params.timeoutMs,
    signal: params.signal
  })

  const cleaned = sanitizeCommitMessage(run.rawOutput)
  if (!cleaned) {
    throw new GitCommandError(`Agent ${run.agentUsed} returned an empty commit message.`)
  }

  return {
    message: cleaned,
    agentUsed: run.agentUsed,
    modelUsed: run.modelUsed,
    effortUsed: run.effortUsed,
    scope: params.context.scope,
    fileCount: params.context.fileCount
  }
}

function extractJsonBlock(raw: string): unknown {
  const cleaned = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(cleaned)
  const candidate = fenced ? fenced[1].trim() : cleaned
  try {
    return JSON.parse(candidate)
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(candidate.slice(start, end + 1))
      } catch {
        return null
      }
    }
    return null
  }
}

export function parseMrDraftOutput(raw: string, fallbackTitle: string): { title: string; description: string } {
  const parsed = extractJsonBlock(raw)
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { title?: unknown; description?: unknown }
    const title = typeof obj.title === 'string' && obj.title.trim() ? obj.title.trim() : fallbackTitle
    const description = typeof obj.description === 'string' ? obj.description.trim() : ''
    if (title || description) {
      return { title, description }
    }
  }
  const clean = sanitizeCommitMessage(raw)
  const lines = clean.split(/\r?\n/)
  const firstLine = (lines.shift() || '').replace(/^#+\s*/, '').replace(/^title\s*:\s*/i, '').trim()
  const rest = lines.join('\n').trim()
  return {
    title: firstLine || fallbackTitle,
    description: rest
  }
}

export function parseMrReviewOutput(raw: string): {
  summary: string
  findings: AiReviewFinding[]
  rawFallback: string | null
} {
  const parsed = extractJsonBlock(raw)
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { summary?: unknown; findings?: unknown[] }
    const summary = typeof obj.summary === 'string' ? obj.summary.trim() : ''
    const rawFindings = Array.isArray(obj.findings) ? obj.findings : []
    const findings: AiReviewFinding[] = []
    for (const item of rawFindings) {
      if (!item || typeof item !== 'object') continue
      const f = item as {
        severity?: unknown
        file?: unknown
        line?: unknown
        newLine?: unknown
        title?: unknown
        body?: unknown
        summary?: unknown
      }
      const sevRaw = String(f.severity || 'info').toLowerCase()
      const severity: AiReviewFinding['severity'] =
        sevRaw === 'high' || sevRaw === 'critical'
          ? 'high'
          : sevRaw === 'medium'
            ? 'medium'
            : sevRaw === 'low'
              ? 'low'
              : 'info'
      const lineVal = typeof f.line === 'number' ? f.line : typeof f.newLine === 'number' ? f.newLine : null
      const title = typeof f.title === 'string' ? f.title.trim() : typeof f.summary === 'string' ? f.summary.trim() : ''
      const body = typeof f.body === 'string' ? f.body.trim() : title
      if (!body) continue
      findings.push({
        severity,
        file: typeof f.file === 'string' && f.file.trim() ? f.file.trim() : null,
        line: lineVal && lineVal > 0 ? lineVal : null,
        title: title || body.slice(0, 80),
        body
      })
    }
    if (summary || findings.length > 0) {
      return {
        summary: summary || (findings.length === 0 ? 'No significant issues found in this diff.' : `Found ${findings.length} review item(s).`),
        findings,
        rawFallback: null
      }
    }
  }
  const clean = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()
  return {
    summary: clean ? 'AI review completed (free-form output).' : 'No review output returned.',
    findings: [],
    rawFallback: clean || null
  }
}

export async function generateMrDraft(params: {
  agent: CommitAgentId
  model: string
  effort?: CommitEffort
  context: BranchCompareContext
  templateContent?: string
  language: CommitLanguage
  clientLocale?: string
  extraPrompt?: string
  cwd: string
  signal?: AbortSignal
}): Promise<AiMrDraftResult> {
  const resolvedLang = resolveEffectiveLanguage(params.language, params.clientLocale)
  const commitsBlock =
    params.context.commitSubjects.length > 0
      ? `Commits (${params.context.sourceBranch} vs ${params.context.targetBranch}):\n${params.context.commitSubjects.map((c) => `- ${c}`).join('\n')}`
      : 'Commits: (no commit delta detected locally)'
  const templateBlock = params.templateContent?.trim()
    ? `Project MR/PR template (preserve its structure and fill in all relevant sections):\n${params.templateContent.trim()}`
    : 'Write a concise markdown description with "## Summary", "## Changes", and "## Testing" sections.'
  const extraBlock = params.extraPrompt?.trim()
    ? `Additional team instructions:\n${params.extraPrompt.trim()}`
    : ''

  const prompt = [
    'You are an assistant that writes accurate Merge Request / Pull Request titles and descriptions from actual Git commits and diffs.',
    resolvedLang.instruction.replace(/commit message/gi, 'MR/PR title and description'),
    'Return ONLY a single valid JSON object with two string fields: {"title": "...", "description": "..."}. Do not wrap in extra commentary and do not use emojis or decorative symbols.',
    templateBlock,
    extraBlock,
    `Repository: ${params.context.repoName} | Source: ${params.context.sourceBranch} -> Target: ${params.context.targetBranch}`,
    commitsBlock,
    `Changed files (${params.context.fileCount}):\n${params.context.fileSummary}`,
    `Diff:\n${params.context.diffText}`
  ]
    .filter(Boolean)
    .join('\n\n')

  const run = await runAgentPrompt({
    agent: params.agent,
    model: params.model,
    effort: params.effort,
    prompt,
    cwd: params.cwd,
    timeoutMs: 110_000,
    signal: params.signal
  })

  const fallbackTitle =
    params.context.commitSubjects[0] || `Merge ${params.context.sourceBranch} into ${params.context.targetBranch}`
  const parsed = parseMrDraftOutput(run.rawOutput, fallbackTitle)

  return {
    title: parsed.title,
    description: parsed.description,
    agentUsed: run.agentUsed,
    modelUsed: run.modelUsed,
    effortUsed: run.effortUsed,
    commitCount: params.context.commitSubjects.length,
    fileCount: params.context.fileCount
  }
}

const REVIEW_LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'composer.lock',
  'gemfile.lock',
  'flake.lock',
  'mix.lock',
  'pubspec.lock',
  'gradle.lockfile',
  'packages.lock.json'
])

export async function generateMrReview(params: {
  agent: CommitAgentId
  model: string
  effort?: CommitEffort
  detail: MrDetail
  language: CommitLanguage
  clientLocale?: string
  extraPrompt?: string
  cwd: string
  signal?: AbortSignal
}): Promise<AiMrReviewResult> {
  const resolvedLang = resolveEffectiveLanguage(params.language, params.clientLocale)
  const diffChunks: string[] = []
  let totalChars = 0
  const maxChars = 18_000
  const eligibleFiles = params.detail.files.filter(
    (f) => !f.binary && !REVIEW_LOCKFILES.has(path.basename(f.path).toLowerCase())
  )
  const perFileCap =
    eligibleFiles.length > 0 ? Math.max(2_000, Math.floor(maxChars / Math.min(eligibleFiles.length, 6))) : maxChars

  for (const file of eligibleFiles) {
    if (totalChars >= maxChars) break

    const renderedLines = file.lines
      .filter((l) => l.type !== 'meta')
      .map((l) => {
        if (l.type === 'hunk') return l.text
        const ln = l.newLine ?? l.oldLine ?? ''
        const sign = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' '
        return `[L${ln}] ${sign}${l.text}`
      })
      .join('\n')
    const fullBlock = `### File: ${file.path} (+${file.additions}/-${file.deletions})\n${renderedLines}`
    const remaining = maxChars - totalChars
    const allowed = Math.min(perFileCap, remaining)
    if (fullBlock.length > allowed) {
      const truncatedBlock = `${fullBlock.slice(0, Math.max(0, allowed - 20))}\n... (file truncated)`
      diffChunks.push(truncatedBlock)
      totalChars += truncatedBlock.length
      continue
    }
    diffChunks.push(fullBlock)
    totalChars += fullBlock.length
  }

  const prompt = [
    'You are a senior code reviewer performing a focused, high-signal review of a Merge Request / Pull Request diff.',
    resolvedLang.instruction.replace(/commit message/gi, 'code review summary and findings'),
    'Focus on real bugs, logic/race conditions, security issues, error handling gaps, and API contract regressions. Skip trivial formatting nitpicks.',
    'Return ONLY a single valid JSON object matching this exact schema:',
    '{"summary": "short overall assessment", "findings": [{"severity": "high|medium|low|info", "file": "exact/file/path.ts", "line": 42, "title": "short title", "body": "clear explanation and suggested fix"}]}',
    'Use the [L<number>] line numbers from the diff for "line" whenever a finding maps to a specific changed line. Do not use emojis or decorative symbols.',
    params.extraPrompt?.trim() ? `Additional instructions:\n${params.extraPrompt.trim()}` : '',
    `MR/PR: ${params.detail.displayId} ${params.detail.title} (${params.detail.sourceBranch} -> ${params.detail.targetBranch})`,
    params.detail.description ? `Description:\n${params.detail.description.slice(0, 1500)}` : '',
    `Diff:\n${diffChunks.join('\n\n') || '(No text diff available)'}`
  ]
    .filter(Boolean)
    .join('\n\n')

  const run = await runAgentPrompt({
    agent: params.agent,
    model: params.model,
    effort: params.effort,
    prompt,
    cwd: params.cwd,
    timeoutMs: 120_000,
    signal: params.signal
  })

  const parsed = parseMrReviewOutput(run.rawOutput)
  return {
    summary: parsed.summary,
    findings: parsed.findings,
    rawFallback: parsed.rawFallback,
    agentUsed: run.agentUsed,
    modelUsed: run.modelUsed,
    effortUsed: run.effortUsed
  }
}
