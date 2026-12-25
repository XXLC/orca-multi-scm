import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { GitCommandError, type CommitDiffContext } from './git.ts'
import type {
  AgentOption,
  CommitAgentId,
  CommitLanguage,
  CommitStyle,
  CommitSuggestionResult
} from './protocol.ts'

export type ConcreteAgentId = Exclude<CommitAgentId, 'auto'>

const SAFE_MODEL_RE = /^[a-zA-Z0-9._:@/-]{1,120}$/

const AGENT_DEFS: readonly {
  id: ConcreteAgentId
  label: string
  command: string
  defaultModels: { id: string; label: string }[]
}[] = [
  {
    id: 'claude',
    label: 'Claude Code (claude)',
    command: 'claude',
    defaultModels: [
      { id: 'haiku', label: 'Haiku (fast)' },
      { id: 'sonnet', label: 'Sonnet (balanced)' },
      { id: 'opus', label: 'Opus' }
    ]
  },
  {
    id: 'codex',
    label: 'Codex (codex)',
    command: 'codex',
    defaultModels: [
      { id: 'gpt-5.4-mini', label: 'gpt-5.4-mini (fast)' },
      { id: 'gpt-5.4', label: 'gpt-5.4' },
      { id: 'o4-mini', label: 'o4-mini' }
    ]
  },
  {
    id: 'agy',
    label: 'Antigravity (agy)',
    command: 'agy',
    defaultModels: [
      { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' },
      { id: 'gemini-4-neon-medium', label: 'Gemini Neon (Medium)' },
      { id: 'gemini-4-neon-high', label: 'Gemini Neon (High)' },
      { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' }
    ]
  },
  {
    id: 'codewhale',
    label: 'CodeWhale / DeepSeek (codewhale)',
    command: 'codewhale',
    defaultModels: [
      { id: 'deepseek-flash', label: 'deepseek-flash (fast)' },
      { id: 'deepseek-v4-pro', label: 'deepseek-v4-pro' }
    ]
  },
  {
    id: 'gemini',
    label: 'Gemini CLI (gemini)',
    command: 'gemini',
    defaultModels: [
      { id: 'gemini-2.5-flash', label: 'gemini-2.5-flash' },
      { id: 'gemini-2.5-pro', label: 'gemini-2.5-pro' }
    ]
  },
  {
    id: 'opencode',
    label: 'OpenCode (opencode)',
    command: 'opencode',
    defaultModels: []
  }
]

let cachedAgyModels: { fetchedAt: number; models: { id: string; label: string }[] } | null = null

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
  options: { cwd: string; stdin?: string; timeoutMs: number }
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
    const maxBytes = 2 * 1024 * 1024
    let settled = false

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
        exitCode: code ?? 1
      })
    })

    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf8')
    }
    child.stdin.end()
  })
}

export function parseAgyModelsOutput(stdout: string): { id: string; label: string }[] {
  const models: { id: string; label: string }[] = []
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

async function fetchAgyModels(forceRefresh = false): Promise<{ id: string; label: string }[] | null> {
  if (!forceRefresh && cachedAgyModels && Date.now() - cachedAgyModels.fetchedAt < 5 * 60_000) {
    return cachedAgyModels.models
  }
  const resolved = await resolveCommandForSpawn('agy')
  if (!resolved) return null
  try {
    const res = await execProcess(resolved, ['models'], { cwd: os.tmpdir(), timeoutMs: 8_000 })
    if (res.exitCode !== 0) return null
    const parsed = parseAgyModelsOutput(res.stdout)
    if (parsed.length > 0) {
      cachedAgyModels = { fetchedAt: Date.now(), models: parsed }
      return parsed
    }
  } catch {
    return null
  }
  return null
}

export async function detectAvailableAgents(options?: {
  refreshModels?: boolean
}): Promise<AgentOption[]> {
  const list = await Promise.all(
    AGENT_DEFS.map(async (def) => {
      const found = await findInPath(def.command)
      let suggestedModels = [...def.defaultModels]
      if (def.id === 'agy' && found) {
        const liveModels = await fetchAgyModels(Boolean(options?.refreshModels))
        if (liveModels && liveModels.length > 0) {
          suggestedModels = liveModels
        }
      }
      return {
        id: def.id,
        label: def.label,
        available: Boolean(found),
        suggestedModels
      }
    })
  )
  return list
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
  // Strip ANSI escape codes
  let text = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').trim()

  // Extract fenced block if the model wrapped the whole output in ```...```
  const fenceMatch = /^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```$/m.exec(text)
  if (fenceMatch && text.startsWith('```') && text.endsWith('```')) {
    text = fenceMatch[1].trim()
  }

  // Strip common chatty preamble lines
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

  // Unwrap matching single/double quotes around the entire message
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

export async function generateCommitMessage(params: {
  agent: CommitAgentId
  model: string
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
    scope: params.context.scope,
    fileCount: params.context.fileCount
  }
}
