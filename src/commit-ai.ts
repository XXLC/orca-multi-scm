import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import { createRequire } from 'node:module'
import * as os from 'node:os'
import * as path from 'node:path'
import { GitCommandError, type CommitDiffContext } from './git.ts'
import type {
  AgentOption,
  CommitAgentId,
  CommitEffort,
  CommitLanguage,
  CommitStyle,
  CommitSuggestionResult,
  EffortOption,
  ModelOption
} from './protocol.ts'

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

export type ResolvedCommand = {
  command: string
  prefixArgs: string[]
}

async function isFileExecutable(filePath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(filePath)
    return stat.isFile()
  } catch {
    return false
  }
}

export async function findInPath(cmdName: string): Promise<string | null> {
  const envPath = process.env.PATH || process.env.Path || ''
  const dirs = envPath.split(path.delimiter).filter(Boolean)

  if (process.platform === 'win32') {
    const exts = ['.exe', '.cmd', '.bat', '.com']
    for (const dir of dirs) {
      for (const ext of exts) {
        const candidate = path.join(dir, `${cmdName}${ext}`)
        if (await isFileExecutable(candidate)) return candidate
      }
    }
    return null
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, cmdName)
    if (await isFileExecutable(candidate)) return candidate
  }
  return null
}

/**
 * Resolves Windows npm .cmd shims directly to `node <script.js>` so arguments
 * with newlines/quotes never pass through cmd.exe escaping.
 */
export async function resolveCommandForSpawn(cmdName: string): Promise<ResolvedCommand | null> {
  const found = await findInPath(cmdName)
  if (!found) return null

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(found)) {
    try {
      const content = await fs.readFile(found, 'utf8')
      const match = /"%dp0%\\([^"]+\.js)"/i.exec(content)
      if (match) {
        const jsPath = path.resolve(path.dirname(found), match[1])
        if (await isFileExecutable(jsPath)) {
          const bundledNode = path.join(path.dirname(found), 'node.exe')
          const nodeExe = (await isFileExecutable(bundledNode)) ? bundledNode : process.execPath
          return { command: nodeExe, prefixArgs: [jsPath] }
        }
      }
    } catch {
      // Fall through to cmd.exe wrapper
    }
    return { command: process.env.ComSpec || 'cmd.exe', prefixArgs: ['/d', '/c', found] }
  }

  return { command: found, prefixArgs: [] }
}

function execProcess(
  resolved: ResolvedCommand,
  args: string[],
  options: { cwd: string; stdin?: string; timeoutMs: number; stopOnOutput?: string }
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return new Promise((resolve, reject) => {
    const child = spawn(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd: options.cwd,
      windowsHide: true,
      shell: false,
      env: {
        ...process.env,
        NO_COLOR: '1',
        FORCE_COLOR: '0'
      }
    })

    const outChunks: Buffer[] = []
    const errChunks: Buffer[] = []
    let outBytes = 0
    let errBytes = 0
    let outTextSoFar = ''
    const maxBytes = 2 * 1024 * 1024
    let settled = false
    let earlyStopped = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(
        new GitCommandError(
          `Agent timed out after ${Math.round(options.timeoutMs / 1000)} seconds.`
        )
      )
    }, options.timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (outBytes < maxBytes) {
        outChunks.push(chunk)
        outBytes += chunk.length
      }
      if (options.stopOnOutput && !earlyStopped) {
        outTextSoFar += chunk.toString('utf8')
        if (outTextSoFar.includes(options.stopOnOutput)) {
          earlyStopped = true
          child.kill()
        }
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (errBytes < maxBytes) {
        errChunks.push(chunk)
        errBytes += chunk.length
      }
    })

    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new GitCommandError(`Failed to start agent: ${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        exitCode: earlyStopped ? 0 : (code ?? 1)
      })
    })

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf8')
    }
    if (!options.stopOnOutput) {
      child.stdin.end()
    }
  })
}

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
    if (!(await isFileExecutable(specPath))) continue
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

  cachedAgentOptions = { fetchedAt: Date.now(), agents }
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
  const lower = raw.toLowerCase()
  if (lower.startsWith('zh-hant') || lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo') {
    return { code: 'zh-Hant', instruction: LANGUAGE_INSTRUCTIONS['zh-Hant'] }
  }
  const base = lower.split('-')[0] as Exclude<CommitLanguage, 'auto'>
  if (base in LANGUAGE_INSTRUCTIONS) {
    return { code: base, instruction: LANGUAGE_INSTRUCTIONS[base] }
  }
  return {
    code: raw,
    instruction: `Write the commit message in clear, natural language matching BCP-47 locale "${raw}".`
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
  effort: CommitEffort | undefined
): string | null {
  const normalized = validateEffortLevel(effort || '')
  if (!normalized) return null
  const def = AGENT_DEFS.find((d) => d.id === agentId)
  if (!def || !def.supportsEffortFlag) return null
  return normalized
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
}): Promise<CommitSuggestionResult> {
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
      `Command "${def.command}" was not found in PATH. Install it or choose another agent in AI Commit Settings.`
    )
  }

  const effectiveEffort = resolveEffortForAgent(chosenId, params.effort)

  const prompt = buildCommitPrompt({
    context: params.context,
    language: params.language,
    clientLocale: params.clientLocale,
    style: params.style,
    extraPrompt: params.extraPrompt
  })

  let rawOutput = ''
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
    const res = await execProcess(resolved, args, { cwd: params.cwd, stdin: prompt, timeoutMs })
    if (res.exitCode !== 0) {
      throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `claude exited with code ${res.exitCode}`)
    }
    rawOutput = res.stdout
  } else if (chosenId === 'codex') {
    const outFile = path.join(os.tmpdir(), `orca-multi-scm-codex-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`)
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
    try {
      const res = await execProcess(resolved, args, { cwd: params.cwd, stdin: prompt, timeoutMs })
      const fileContent = await fs.readFile(outFile, 'utf8').catch(() => '')
      if (res.exitCode !== 0 && !fileContent.trim()) {
        throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `codex exited with code ${res.exitCode}`)
      }
      rawOutput = fileContent.trim() || res.stdout
    } finally {
      await fs.rm(outFile, { force: true }).catch(() => undefined)
    }
  } else if (chosenId === 'agy') {
    const args = ['--output-format', 'text', '--disable-slash-commands']
    if (model) args.push('--model', model)
    if (effectiveEffort) args.push('--effort', effectiveEffort)
    args.push('--print', prompt)
    const res = await execProcess(resolved, args, { cwd: params.cwd, timeoutMs })
    if (res.exitCode !== 0) {
      throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `agy exited with code ${res.exitCode}`)
    }
    rawOutput = res.stdout
  } else if (chosenId === 'codewhale') {
    const args = ['exec', '--output-format', 'text']
    if (model) args.push('--model', model)
    args.push('--', prompt)
    const res = await execProcess(resolved, args, { cwd: params.cwd, timeoutMs })
    if (res.exitCode !== 0) {
      throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `codewhale exited with code ${res.exitCode}`)
    }
    rawOutput = res.stdout
  } else if (chosenId === 'gemini') {
    const args: string[] = []
    if (model) args.push('--model', model)
    args.push('-p', prompt)
    const res = await execProcess(resolved, args, { cwd: params.cwd, timeoutMs })
    if (res.exitCode !== 0) {
      throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `gemini exited with code ${res.exitCode}`)
    }
    rawOutput = res.stdout
  } else if (chosenId === 'opencode') {
    const args = ['run']
    if (model) args.push('--model', model)
    if (effectiveEffort) args.push('--variant', effectiveEffort)
    args.push(prompt)
    const res = await execProcess(resolved, args, { cwd: params.cwd, timeoutMs })
    if (res.exitCode !== 0) {
      throw new GitCommandError(res.stderr.trim() || res.stdout.trim() || `opencode exited with code ${res.exitCode}`)
    }
    rawOutput = res.stdout
  }

  const cleaned = sanitizeCommitMessage(rawOutput)
  if (!cleaned) {
    throw new GitCommandError(`Agent ${chosenId} returned an empty commit message.`)
  }

  return {
    message: cleaned,
    agentUsed: chosenId,
    modelUsed: model || 'default',
    effortUsed: effectiveEffort,
    scope: params.context.scope,
    fileCount: params.context.fileCount
  }
}
