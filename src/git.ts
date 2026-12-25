import { spawn } from 'node:child_process'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type {
  BranchInfo,
  CommitDetail,
  CommitEntry,
  DiffLine,
  DiffResult,
  FileChange,
  FileChangeStatus,
  GitProvider,
  HostingProvider,
  MrTemplateOption,
  RemoteInfo,
  RepoOperationState,
  RepoSnapshot,
  StashEntry
} from './protocol.ts'

const MAX_DIFF_CHARS = 220_000
const MAX_DIFF_LINES = 2_500
const MAX_SCAN_DIRS = 4_000

const BASE_GIT_ARGS = [
  '-c',
  'core.quotepath=false',
  '-c',
  'i18n.logOutputEncoding=utf-8',
  '-c',
  'i18n.commitEncoding=utf-8'
]

export type GitExecResult = {
  stdout: string
  stderr: string
  exitCode: number
}

export class GitCommandError extends Error {
  code = 'action_failed'
  stderr: string

  constructor(message: string, stderr = '') {
    super(message)
    this.name = 'GitCommandError'
    this.stderr = stderr
  }
}

export function normalizeFsPath(inputPath: string): string {
  const resolved = path.resolve(inputPath)
  if (process.platform === 'win32' && /^[a-z]:/.test(resolved)) {
    return resolved[0].toUpperCase() + resolved.slice(1)
  }
  return resolved
}

export function pathKey(inputPath: string): string {
  const normalized = normalizeFsPath(inputPath)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function toPosixPath(inputPath: string): string {
  return inputPath.replace(/\\/g, '/')
}

export function isPathInsideDir(rootDir: string, candidatePath: string): boolean {
  const rel = path.relative(normalizeFsPath(rootDir), normalizeFsPath(candidatePath))
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

export function toLiteralPathspec(filePath: string): string {
  return `:(literal)${filePath}`
}

async function readRepoFileBounded(
  repoPath: string,
  relFilePath: string,
  maxBytes: number
): Promise<{ buffer: Buffer; totalSize: number; truncated: boolean }> {
  const repoNormalized = normalizeFsPath(repoPath)
  const absPath = path.resolve(repoNormalized, relFilePath)
  if (!isPathInsideDir(repoNormalized, absPath)) {
    throw new GitCommandError('File path is outside the Git repository.')
  }

  const [realRepo, realTarget] = await Promise.all([
    fs.realpath(repoNormalized),
    fs.realpath(absPath)
  ])
  if (!isPathInsideDir(realRepo, realTarget)) {
    throw new GitCommandError('Symlink target resolves outside the Git repository.')
  }

  const stat = await fs.stat(realTarget)
  if (!stat.isFile()) {
    throw new GitCommandError('Target path is not a regular file.')
  }

  const toRead = Math.min(stat.size, maxBytes)
  const fh = await fs.open(realTarget, 'r')
  try {
    const buf = Buffer.alloc(toRead)
    let offset = 0
    while (offset < toRead) {
      const { bytesRead } = await fh.read(buf, offset, toRead - offset, offset)
      if (bytesRead <= 0) break
      offset += bytesRead
    }
    return {
      buffer: offset < toRead ? buf.subarray(0, offset) : buf,
      totalSize: stat.size,
      truncated: stat.size > maxBytes
    }
  } finally {
    await fh.close()
  }
}

export async function runGit(
  cwd: string,
  args: string[],
  options?: { stdin?: string; timeoutMs?: number; allowFailure?: boolean }
): Promise<GitExecResult> {
  const timeoutMs = options?.timeoutMs ?? 25_000
  const allowFailure = options?.allowFailure ?? false

  return new Promise<GitExecResult>((resolve, reject) => {
    const child = spawn('git', [...BASE_GIT_ARGS, ...args], {
      cwd,
      windowsHide: true,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C.UTF-8'
      }
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let stdoutTruncated = false
    const maxBytes = 12 * 1024 * 1024
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new GitCommandError(`Git command timed out (${Math.round(timeoutMs / 1000)}s): git ${args[0] ?? ''}`))
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes < maxBytes) {
        const remaining = maxBytes - stdoutBytes
        stdoutChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        stdoutBytes += Math.min(chunk.length, remaining)
        if (chunk.length > remaining) stdoutTruncated = true
      } else {
        stdoutTruncated = true
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < maxBytes) {
        const remaining = maxBytes - stderrBytes
        stderrChunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk)
        stderrBytes += Math.min(chunk.length, remaining)
      }
    })

    child.stdin.on('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') {
        return
      }
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.kill()
      reject(new GitCommandError(`Failed writing stdin to git: ${err.message}`))
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err.code === 'ENOENT') {
        reject(new GitCommandError('Git executable not found in system PATH.'))
        return
      }
      reject(new GitCommandError(`Failed to run git: ${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (stdoutTruncated && !allowFailure) {
        reject(
          new GitCommandError(
            `Git command output exceeded maximum buffer limit (${Math.round(maxBytes / (1024 * 1024))} MB): git ${args[0] ?? ''}`
          )
        )
        return
      }
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const exitCode = code ?? 1
      if (exitCode !== 0 && !allowFailure) {
        const cleanErr = stderr.trim() || stdout.trim() || `git exited with code ${exitCode}`
        reject(new GitCommandError(cleanErr, stderr))
        return
      }
      resolve({ stdout, stderr, exitCode })
    })

    if (options?.stdin !== undefined) {
      child.stdin.write(options.stdin, 'utf8')
      child.stdin.end()
    } else {
      child.stdin.end()
    }
  })
}

export function detectProvider(
  host: string,
  overrides?: Record<string, HostingProvider>
): GitProvider {
  const lower = host.trim().toLowerCase()
  if (overrides) {
    const exact = overrides[lower]
    if (exact) return exact
    const withoutPort = lower.replace(/:\d+$/, '')
    if (overrides[withoutPort]) return overrides[withoutPort]
  }
  if (lower === 'github.com' || lower.endsWith('.github.com') || lower.includes('github')) {
    return 'github'
  }
  if (
    lower === 'gitlab.com' ||
    lower.endsWith('.gitlab.com') ||
    lower.includes('gitlab') ||
    lower.startsWith('scm-')
  ) {
    return 'gitlab'
  }
  if (lower === 'bitbucket.org' || lower.includes('bitbucket')) {
    return 'bitbucket'
  }
  if (lower === 'dev.azure.com' || lower.endsWith('.visualstudio.com')) {
    return 'azure'
  }
  return 'git'
}

export function parseRemoteUrl(
  rawUrl: string,
  overrides?: Record<string, HostingProvider>
): {
  provider: GitProvider
  host: string
  repoSlug: string
  webUrl: string | null
} {
  const trimmed = rawUrl.trim()
  if (!trimmed) {
    return { provider: 'git', host: '', repoSlug: '', webUrl: null }
  }

  // SCP-style SSH URL: git@host:group/subgroup/repo.git
  const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed)
  if (scpMatch && !/^[a-zA-Z]+:\/\//.test(trimmed) && !/^[a-zA-Z]:[\\/]/.test(trimmed)) {
    const host = scpMatch[1]
    const repoPath = scpMatch[2].replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
    const provider = detectProvider(host, overrides)
    return {
      provider,
      host,
      repoSlug: repoPath,
      webUrl: repoPath ? `https://${host}/${repoPath}` : null
    }
  }

  // Standard URL: https://..., http://..., ssh://git@host:port/group/repo.git
  if (/^(https?|ssh|git):\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed)
      const isHttp = parsed.protocol === 'http:' || parsed.protocol === 'https:'
      const hasCustomHttpPort =
        isHttp &&
        Boolean(parsed.port) &&
        !((parsed.protocol === 'https:' && parsed.port === '443') ||
          (parsed.protocol === 'http:' && parsed.port === '80'))
      const host = hasCustomHttpPort ? `${parsed.hostname}:${parsed.port}` : parsed.hostname
      const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
      const provider = detectProvider(host, overrides)
      const protocol = parsed.protocol === 'http:' ? 'http:' : 'https:'
      return {
        provider,
        host,
        repoSlug: repoPath,
        webUrl: host && repoPath ? `${protocol}//${host}/${repoPath}` : null
      }
    } catch {
      return { provider: 'git', host: '', repoSlug: trimmed, webUrl: null }
    }
  }

  return { provider: 'git', host: '', repoSlug: trimmed, webUrl: null }
}

export function buildCommitWebUrl(remote: RemoteInfo | undefined, hash: string): string | null {
  if (!remote?.webUrl || !hash) return null
  if (remote.provider === 'gitlab') {
    return `${remote.webUrl}/-/commit/${encodeURIComponent(hash)}`
  }
  if (remote.provider === 'bitbucket') {
    return `${remote.webUrl}/commits/${encodeURIComponent(hash)}`
  }
  return `${remote.webUrl}/commit/${encodeURIComponent(hash)}`
}

export function buildNewMrUrl(remote: RemoteInfo | undefined, branch: string): string | null {
  if (!remote?.webUrl || !branch || branch === '(detached)') return null
  if (remote.provider === 'gitlab') {
    return `${remote.webUrl}/-/merge_requests/new?merge_request[source_branch]=${encodeURIComponent(branch)}`
  }
  if (remote.provider === 'github') {
    return `${remote.webUrl}/compare/${encodeURIComponent(branch)}?expand=1`
  }
  if (remote.provider === 'bitbucket') {
    return `${remote.webUrl}/pull-requests/new?source=${encodeURIComponent(branch)}`
  }
  return null
}

export function pickPrimaryRemote(remotes: RemoteInfo[]): RemoteInfo | undefined {
  if (remotes.length === 0) return undefined
  return remotes.find((r) => r.name === 'origin') ?? remotes[0]
}

export function pickHostingRemote(
  remotes: RemoteInfo[],
  preferredRemoteName?: string
): RemoteInfo | undefined {
  const hostingRemotes = remotes.filter((r) => r.provider === 'gitlab' || r.provider === 'github')
  if (hostingRemotes.length === 0) return undefined
  if (preferredRemoteName) {
    const exact = hostingRemotes.find((r) => r.name === preferredRemoteName)
    if (exact) return exact
  }
  return (
    hostingRemotes.find((r) => r.name === 'upstream') ??
    hostingRemotes.find((r) => r.name === 'origin') ??
    hostingRemotes[0]
  )
}

export function parseRemotesOutput(
  stdout: string,
  overrides?: Record<string, HostingProvider>
): RemoteInfo[] {
  const map = new Map<string, { fetchUrl: string; pushUrl: string }>()
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^(\S+)\s+(.+?)\s+\((fetch|push)\)$/.exec(line.trim())
    if (!match) continue
    const [, name, url, kind] = match
    const entry = map.get(name) ?? { fetchUrl: '', pushUrl: '' }
    if (kind === 'fetch') entry.fetchUrl = url
    if (kind === 'push') entry.pushUrl = url
    map.set(name, entry)
  }

  const remotes: RemoteInfo[] = []
  for (const [name, urls] of map.entries()) {
    const effectiveUrl = urls.fetchUrl || urls.pushUrl
    const parsed = parseRemoteUrl(effectiveUrl, overrides)
    remotes.push({
      name,
      fetchUrl: sanitizeRemoteForDisplay(urls.fetchUrl || effectiveUrl),
      pushUrl: sanitizeRemoteForDisplay(urls.pushUrl || effectiveUrl),
      provider: parsed.provider,
      host: parsed.host,
      repoSlug: parsed.repoSlug,
      webUrl: parsed.webUrl
    })
  }
  return remotes
}

function sanitizeRemoteForDisplay(rawUrl: string): string {
  if (/^(https?|ssh|git):\/\//i.test(rawUrl)) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.password) {
        parsed.password = ''
      }
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        parsed.username = ''
      }
      return parsed.toString()
    } catch {
      return rawUrl
    }
  }
  return rawUrl
}

function mapStatusChar(ch: string): FileChangeStatus {
  if (ch === 'M' || ch === 'A' || ch === 'D' || ch === 'R' || ch === 'C' || ch === 'T') {
    return ch
  }
  return 'M'
}

function splitTailAfterSpaces(line: string, spaceCount: number): string {
  let idx = 0
  for (let count = 0; count < spaceCount; count++) {
    const next = line.indexOf(' ', idx)
    if (next === -1) return ''
    idx = next + 1
  }
  return line.slice(idx)
}

export type ParsedStatus = {
  oid: string | null
  unborn: boolean
  branch: string
  detached: boolean
  upstream: string | null
  ahead: number
  behind: number
  staged: FileChange[]
  unstaged: FileChange[]
  untracked: FileChange[]
  conflicts: FileChange[]
}

export function parsePorcelainV2(stdout: string): ParsedStatus {
  const result: ParsedStatus = {
    oid: null,
    unborn: false,
    branch: 'HEAD',
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicts: []
  }

  const tokens = stdout.split('\0')
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]
    if (!token) continue

    if (token.startsWith('# ')) {
      if (token.startsWith('# branch.oid ')) {
        const oid = token.slice('# branch.oid '.length).trim()
        if (oid === '(initial)') {
          result.unborn = true
          result.oid = null
        } else {
          result.oid = oid
        }
      } else if (token.startsWith('# branch.head ')) {
        const head = token.slice('# branch.head '.length).trim()
        if (head === '(detached)') {
          result.detached = true
          result.branch = '(detached)'
        } else {
          result.branch = head
        }
      } else if (token.startsWith('# branch.upstream ')) {
        result.upstream = token.slice('# branch.upstream '.length).trim()
      } else if (token.startsWith('# branch.ab ')) {
        const ab = token.slice('# branch.ab '.length).trim()
        const match = /^\+(\d+)\s+-(\d+)$/.exec(ab)
        if (match) {
          result.ahead = Number.parseInt(match[1], 10)
          result.behind = Number.parseInt(match[2], 10)
        }
      }
      continue
    }

    if (token.startsWith('1 ')) {
      const xy = token.slice(2, 4)
      const filePath = splitTailAfterSpaces(token, 8)
      if (!filePath) continue
      const x = xy[0]
      const y = xy[1]
      if (x && x !== '.') {
        result.staged.push({ path: filePath, status: mapStatusChar(x), section: 'staged', xy })
      }
      if (y && y !== '.') {
        result.unstaged.push({ path: filePath, status: mapStatusChar(y), section: 'unstaged', xy })
      }
      continue
    }

    if (token.startsWith('2 ')) {
      const xy = token.slice(2, 4)
      const filePath = splitTailAfterSpaces(token, 9)
      const origPath = tokens[i + 1] ?? ''
      i += 1
      if (!filePath) continue
      const x = xy[0]
      const y = xy[1]
      if (x && x !== '.') {
        result.staged.push({
          path: filePath,
          ...(origPath ? { origPath } : {}),
          status: mapStatusChar(x),
          section: 'staged',
          xy
        })
      }
      if (y && y !== '.') {
        result.unstaged.push({
          path: filePath,
          ...(origPath ? { origPath } : {}),
          status: mapStatusChar(y),
          section: 'unstaged',
          xy
        })
      }
      continue
    }

    if (token.startsWith('u ')) {
      const xy = token.slice(2, 4)
      const filePath = splitTailAfterSpaces(token, 10)
      if (!filePath) continue
      result.conflicts.push({ path: filePath, status: 'C', section: 'conflict', xy })
      continue
    }

    if (token.startsWith('? ')) {
      const filePath = token.slice(2)
      if (!filePath) continue
      result.untracked.push({ path: filePath, status: 'U', section: 'untracked', xy: '??' })
    }
  }

  return result
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function resolveGitDir(repoPath: string): Promise<string | null> {
  const dotGit = path.join(repoPath, '.git')
  try {
    const stat = await fs.stat(dotGit)
    if (stat.isDirectory()) return dotGit
    if (stat.isFile()) {
      const text = await fs.readFile(dotGit, 'utf8')
      const match = /^gitdir:\s*(.+)$/m.exec(text)
      if (match) {
        return path.resolve(repoPath, match[1].trim())
      }
    }
  } catch {
    return null
  }
  return null
}

async function detectRepoOperationState(repoPath: string): Promise<RepoOperationState> {
  const gitDir = await resolveGitDir(repoPath)
  if (!gitDir) return 'clean'
  if (await pathExists(path.join(gitDir, 'MERGE_HEAD'))) return 'merging'
  if (
    (await pathExists(path.join(gitDir, 'rebase-merge'))) ||
    (await pathExists(path.join(gitDir, 'rebase-apply')))
  ) {
    return 'rebasing'
  }
  if (await pathExists(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-picking'
  if (await pathExists(path.join(gitDir, 'REVERT_HEAD'))) return 'reverting'
  return 'clean'
}

export function parseIgnoredDirs(raw: string): Set<string> {
  const set = new Set<string>()
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed) set.add(trimmed.toLowerCase())
  }
  set.add('.git')
  return set
}

export async function discoverGitRepos(
  rootDir: string,
  options: { maxDepth: number; ignoredDirs: Set<string>; onTruncated?: (limit: number) => void }
): Promise<string[]> {
  const normalizedRoot = normalizeFsPath(rootDir)
  const found: string[] = []
  const seen = new Set<string>()
  let visitedDirs = 0
  let truncatedNotified = false

  async function walk(dir: string, depth: number): Promise<void> {
    if (visitedDirs >= MAX_SCAN_DIRS) {
      if (!truncatedNotified) {
        truncatedNotified = true
        options.onTruncated?.(MAX_SCAN_DIRS)
      }
      return
    }
    visitedDirs += 1

    const dotGit = path.join(dir, '.git')
    if (await pathExists(dotGit)) {
      const key = pathKey(dir)
      if (!seen.has(key)) {
        seen.add(key)
        found.push(normalizeFsPath(dir))
      }
    }

    if (depth >= options.maxDepth) return

    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }

    for (const entry of entries) {
      if (visitedDirs >= MAX_SCAN_DIRS) break
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const lowerName = entry.name.toLowerCase()
      if (options.ignoredDirs.has(lowerName)) continue
      if (entry.name.startsWith('.')) continue
      await walk(path.join(dir, entry.name), depth + 1)
    }
  }

  await walk(normalizedRoot, 0)

  found.sort((a, b) => {
    if (pathKey(a) === pathKey(normalizedRoot)) return -1
    if (pathKey(b) === pathKey(normalizedRoot)) return 1
    return a.localeCompare(b)
  })
  return found
}

export async function resolveRepoRoot(inputPath: string): Promise<string> {
  const normalized = normalizeFsPath(inputPath)
  const stat = await fs.stat(normalized).catch(() => null)
  if (!stat || !stat.isDirectory()) {
    throw new GitCommandError(`Directory does not exist: ${inputPath}`)
  }
  const { stdout } = await runGit(normalized, ['rev-parse', '--show-toplevel'])
  const root = stdout.trim()
  if (!root) {
    throw new GitCommandError(`Not a Git repository: ${inputPath}`)
  }
  return normalizeFsPath(root)
}

export async function getRepoSnapshot(
  repoPath: string,
  workspaceRoot: string | null,
  pinned: boolean,
  hostProviderOverrides?: Record<string, HostingProvider>
): Promise<RepoSnapshot> {
  const normalized = normalizeFsPath(repoPath)
  const name = path.basename(normalized) || normalized
  let relativePath = name
  if (workspaceRoot) {
    const rel = path.relative(normalizeFsPath(workspaceRoot), normalized)
    if (rel === '') {
      relativePath = '.'
    } else if (isPathInsideDir(workspaceRoot, normalized)) {
      relativePath = toPosixPath(rel)
    } else {
      relativePath = normalized
    }
  } else {
    relativePath = normalized
  }

  try {
    const [statusRes, remotesRes, opState] = await Promise.all([
      runGit(normalized, ['status', '--porcelain=v2', '--branch', '-uall', '-z']),
      runGit(normalized, ['remote', '-v'], { allowFailure: true }),
      detectRepoOperationState(normalized)
    ])

    const parsed = parsePorcelainV2(statusRes.stdout)
    const remotes = parseRemotesOutput(remotesRes.stdout, hostProviderOverrides)
    const primary = pickPrimaryRemote(remotes)
    const hostingRemote = pickHostingRemote(remotes) ?? primary
    const primaryProvider: GitProvider = primary?.provider ?? 'git'
    const totalChanges =
      parsed.staged.length + parsed.unstaged.length + parsed.untracked.length + parsed.conflicts.length

    return {
      id: pathKey(normalized),
      name,
      path: normalized,
      relativePath,
      pinned,
      branch: parsed.branch,
      detached: parsed.detached,
      unborn: parsed.unborn,
      oid: parsed.oid ? parsed.oid.slice(0, 7) : null,
      upstream: parsed.upstream,
      ahead: parsed.ahead,
      behind: parsed.behind,
      state: opState,
      remotes,
      primaryProvider,
      webUrl: hostingRemote?.webUrl ?? primary?.webUrl ?? null,
      newMrUrl: buildNewMrUrl(hostingRemote, parsed.branch),
      staged: parsed.staged,
      unstaged: parsed.unstaged,
      untracked: parsed.untracked,
      conflicts: parsed.conflicts,
      totalChanges
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    return {
      id: pathKey(normalized),
      name,
      path: normalized,
      relativePath,
      pinned,
      branch: '?',
      detached: false,
      unborn: false,
      oid: null,
      upstream: null,
      ahead: 0,
      behind: 0,
      state: 'clean',
      remotes: [],
      primaryProvider: 'git',
      webUrl: null,
      newMrUrl: null,
      staged: [],
      unstaged: [],
      untracked: [],
      conflicts: [],
      totalChanges: 0,
      error: message
    }
  }
}

export async function runWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length)
  let nextIndex = 0

  async function runner(): Promise<void> {
    while (nextIndex < items.length) {
      const idx = nextIndex++
      results[idx] = await worker(items[idx])
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runner())
  await Promise.all(workers)
  return results
}

export async function stageFiles(repoPath: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  await runGit(repoPath, ['add', '--', ...paths.map(toLiteralPathspec)])
}

export async function unstageFiles(repoPath: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  const literalPaths = paths.map(toLiteralPathspec)
  const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
  if (headCheck.exitCode === 0) {
    await runGit(repoPath, ['restore', '--staged', '--', ...literalPaths])
  } else {
    await runGit(repoPath, ['rm', '--cached', '-r', '--', ...literalPaths])
  }
}

export async function stageAll(repoPath: string): Promise<void> {
  await runGit(repoPath, ['add', '-A'])
}

export async function unstageAll(repoPath: string): Promise<void> {
  const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
  if (headCheck.exitCode === 0) {
    await runGit(repoPath, ['reset', 'HEAD'])
  } else {
    await runGit(repoPath, ['rm', '--cached', '-r', '.'])
  }
}

export async function discardFiles(
  repoPath: string,
  entries: { path: string; untracked: boolean }[]
): Promise<void> {
  const tracked = entries.filter((e) => !e.untracked).map((e) => e.path)
  const untracked = entries.filter((e) => e.untracked).map((e) => e.path)
  const trackedSpecs = tracked.map(toLiteralPathspec)
  const untrackedSpecs = untracked.map(toLiteralPathspec)

  if (tracked.length > 0 && untracked.length > 0) {
    // Back up tracked working-tree/index state before running mixed destructive operations
    const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
    const backupPatch =
      headCheck.exitCode === 0
        ? await runGit(repoPath, ['diff', '--binary', 'HEAD', '--', ...trackedSpecs], {
            allowFailure: true
          })
        : null
    if (headCheck.exitCode === 0) {
      await runGit(repoPath, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...trackedSpecs])
    } else {
      await runGit(repoPath, ['rm', '--cached', '-r', '-f', '--', ...trackedSpecs])
    }
    try {
      await runGit(repoPath, ['clean', '-fd', '--', ...untrackedSpecs])
    } catch (cleanErr) {
      if (backupPatch?.exitCode === 0 && backupPatch.stdout) {
        await runGit(repoPath, ['apply', '--whitespace=nowarn'], {
          stdin: backupPatch.stdout,
          allowFailure: true
        })
      }
      throw cleanErr
    }
    return
  }

  if (tracked.length > 0) {
    const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
    if (headCheck.exitCode === 0) {
      await runGit(repoPath, ['restore', '--source=HEAD', '--staged', '--worktree', '--', ...trackedSpecs])
    } else {
      await runGit(repoPath, ['rm', '--cached', '-r', '-f', '--', ...trackedSpecs])
    }
  }
  if (untracked.length > 0) {
    await runGit(repoPath, ['clean', '-fd', '--', ...untrackedSpecs])
  }
}

export async function commitChanges(
  repoPath: string,
  message: string,
  options?: { amend?: boolean }
): Promise<string> {
  const trimmed = message.trim()
  if (!trimmed) {
    throw new GitCommandError('Please enter a commit message first.')
  }
  const args = ['commit', '-F', '-']
  if (options?.amend) {
    args.push('--amend')
  }
  const res = await runGit(repoPath, args, { stdin: `${trimmed}\n`, timeoutMs: 30_000 })
  return res.stdout.trim() || 'Commit created.'
}

export async function pullRepo(repoPath: string, rebase = false): Promise<string> {
  const args = rebase ? ['pull', '--rebase'] : ['pull']
  const res = await runGit(repoPath, args, { timeoutMs: 60_000 })
  return res.stdout.trim() || res.stderr.trim() || 'Pulled latest changes.'
}

export async function pushRepo(repoPath: string, setUpstream = false): Promise<string> {
  const args = ['push']
  if (setUpstream) {
    const branchRes = await runGit(repoPath, ['symbolic-ref', '--short', 'HEAD'])
    const branch = branchRes.stdout.trim()
    const remotesRes = await runGit(repoPath, ['remote'])
    const remotes = remotesRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    const remote = remotes.includes('origin') ? 'origin' : remotes[0]
    if (!remote) {
      throw new GitCommandError('No remote is configured for this repository.')
    }
    args.push('-u', remote, branch)
  }
  const res = await runGit(repoPath, args, { timeoutMs: 60_000 })
  return res.stderr.trim() || res.stdout.trim() || 'Pushed changes to remote.'
}

export async function fetchRepo(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ['fetch', '--all', '--prune'], { timeoutMs: 60_000 })
  return res.stderr.trim() || res.stdout.trim() || 'Fetched all remotes.'
}

export function parseUnifiedDiff(rawText: string): {
  lines: DiffLine[]
  additions: number
  deletions: number
  binary: boolean
  truncated: boolean
} {
  let text = rawText
  let truncated = false
  if (text.length > MAX_DIFF_CHARS) {
    text = text.slice(0, MAX_DIFF_CHARS)
    truncated = true
  }

  const rawLines = text.split(/\r?\n/)
  const lines: DiffLine[] = []
  let additions = 0
  let deletions = 0
  let binary = false
  let oldLine: number | null = null
  let newLine: number | null = null

  for (const line of rawLines) {
    if (lines.length >= MAX_DIFF_LINES) {
      truncated = true
      break
    }

    if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      binary = true
      lines.push({ type: 'meta', text: line, oldLine: null, newLine: null })
      continue
    }

    if (line.startsWith('diff --git ')) {
      oldLine = null
      newLine = null
      lines.push({ type: 'meta', text: line, oldLine: null, newLine: null })
      continue
    }

    if (line.startsWith('@@ ')) {
      const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (hunkMatch) {
        oldLine = Number.parseInt(hunkMatch[1], 10)
        newLine = Number.parseInt(hunkMatch[2], 10)
      }
      lines.push({ type: 'hunk', text: line, oldLine: null, newLine: null })
      continue
    }

    if (oldLine !== null && newLine !== null) {
      if (line.startsWith('+')) {
        additions += 1
        lines.push({ type: 'add', text: line.slice(1), oldLine: null, newLine })
        newLine += 1
        continue
      }
      if (line.startsWith('-')) {
        deletions += 1
        lines.push({ type: 'del', text: line.slice(1), oldLine, newLine: null })
        oldLine += 1
        continue
      }
      if (line.startsWith(' ')) {
        lines.push({ type: 'context', text: line.slice(1), oldLine, newLine })
        oldLine += 1
        newLine += 1
        continue
      }
      if (line.startsWith('\\')) {
        lines.push({ type: 'meta', text: line, oldLine: null, newLine: null })
        continue
      }
    }

    if (
      line.startsWith('index ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('new file mode ') ||
      line.startsWith('deleted file mode ') ||
      line.startsWith('rename from ') ||
      line.startsWith('rename to ') ||
      line.startsWith('similarity index ')
    ) {
      lines.push({ type: 'meta', text: line, oldLine: null, newLine: null })
      continue
    }
  }

  return { lines, additions, deletions, binary, truncated }
}

export async function getFileDiff(
  repoPath: string,
  filePath: string,
  options: { staged: boolean; untracked?: boolean }
): Promise<DiffResult> {
  if (options.untracked && !options.staged) {
    const repoNormalized = normalizeFsPath(repoPath)
    const { buffer: buf, truncated: sizeTruncated } = await readRepoFileBounded(
      repoNormalized,
      filePath,
      MAX_DIFF_CHARS
    )
    const sampleLen = Math.min(buf.length, 4096)
    let isBinary = false
    for (let i = 0; i < sampleLen; i++) {
      if (buf[i] === 0) {
        isBinary = true
        break
      }
    }

    if (isBinary) {
      return {
        repoPath: repoNormalized,
        filePath,
        staged: false,
        binary: true,
        truncated: false,
        isEmpty: false,
        additions: 0,
        deletions: 0,
        lines: [{ type: 'meta', text: 'New untracked binary file.', oldLine: null, newLine: null }]
      }
    }

    let truncated = sizeTruncated
    const rawText = buf.toString('utf8')
    const normalizedText = rawText.endsWith('\r\n')
      ? rawText.slice(0, -2)
      : rawText.endsWith('\n')
        ? rawText.slice(0, -1)
        : rawText
    const fileLines = rawText.length === 0 ? [] : normalizedText.split(/\r?\n/)
    const lines: DiffLine[] =
      fileLines.length === 0
        ? [{ type: 'meta', text: `New empty untracked file: ${filePath}`, oldLine: null, newLine: null }]
        : [
            { type: 'meta', text: `New untracked file: ${filePath}`, oldLine: null, newLine: null },
            { type: 'hunk', text: `@@ -0,0 +1,${fileLines.length} @@`, oldLine: null, newLine: null }
          ]
    let additions = 0
    for (let i = 0; i < fileLines.length; i++) {
      if (lines.length >= MAX_DIFF_LINES) {
        truncated = true
        break
      }
      additions += 1
      lines.push({ type: 'add', text: fileLines[i], oldLine: null, newLine: i + 1 })
    }

    return {
      repoPath: repoNormalized,
      filePath,
      staged: false,
      binary: false,
      truncated,
      isEmpty: fileLines.length === 0,
      additions,
      deletions: 0,
      lines
    }
  }

  const args = ['diff', '--unified=3', '--no-color']
  if (options.staged) args.push('--cached')
  args.push('--', toLiteralPathspec(filePath))

  const res = await runGit(repoPath, args)
  const parsed = parseUnifiedDiff(res.stdout)
  return {
    repoPath: normalizeFsPath(repoPath),
    filePath,
    staged: options.staged,
    binary: parsed.binary,
    truncated: parsed.truncated,
    isEmpty: parsed.lines.length === 0,
    additions: parsed.additions,
    deletions: parsed.deletions,
    lines: parsed.lines
  }
}

export async function listBranches(repoPath: string): Promise<BranchInfo[]> {
  const sep = '\x1f'
  const format = [
    '%(refname)',
    '%(refname:short)',
    '%(HEAD)',
    '%(upstream:short)',
    '%(upstream:track)',
    '%(objectname:short)',
    '%(subject)',
    '%(committerdate:relative)'
  ].join(sep)

  const res = await runGit(
    repoPath,
    ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads', 'refs/remotes']
  )

  const branches: BranchInfo[] = []
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split(sep)
    if (parts.length < 8) continue
    const [refname, shortName, headMark, upstream, track, commitHash, commitSubject, commitDate] = parts
    if (shortName.endsWith('/HEAD')) continue
    const isRemote = refname.startsWith('refs/remotes/')
    const remoteName = isRemote ? (shortName.split('/')[0] || null) : null
    let ahead = 0
    let behind = 0
    const aheadMatch = /ahead (\d+)/.exec(track)
    const behindMatch = /behind (\d+)/.exec(track)
    if (aheadMatch) ahead = Number.parseInt(aheadMatch[1], 10)
    if (behindMatch) behind = Number.parseInt(behindMatch[1], 10)

    branches.push({
      name: shortName,
      shortName: isRemote && remoteName ? shortName.slice(remoteName.length + 1) : shortName,
      isCurrent: headMark.trim() === '*',
      isRemote,
      remoteName,
      upstream: upstream || null,
      ahead,
      behind,
      commitHash,
      commitSubject,
      commitDate
    })
  }

  branches.sort((a, b) => {
    if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
    if (a.isRemote !== b.isRemote) return a.isRemote ? 1 : -1
    return 0
  })
  return branches.slice(0, 500)
}

export async function switchBranch(repoPath: string, name: string, isRemote = false): Promise<string> {
  if (isRemote) {
    const slashIdx = name.indexOf('/')
    const localName = slashIdx > 0 ? name.slice(slashIdx + 1) : name
    const localCheck = await runGit(repoPath, ['show-ref', '--verify', `refs/heads/${localName}`], {
      allowFailure: true
    })
    if (localCheck.exitCode === 0) {
      await runGit(repoPath, ['switch', localName])
      return `Switched to branch ${localName}.`
    }
    await runGit(repoPath, ['switch', '-c', localName, '--track', name])
    return `Created and switched to branch ${localName} tracking ${name}.`
  }
  await runGit(repoPath, ['switch', name])
  return `Switched to branch ${name}.`
}

export async function createBranch(repoPath: string, name: string, startPoint?: string): Promise<string> {
  const cleanName = name.trim()
  if (!cleanName) {
    throw new GitCommandError('Branch name cannot be empty.')
  }
  const args = ['switch', '-c', cleanName]
  if (startPoint?.trim()) args.push(startPoint.trim())
  await runGit(repoPath, args)
  return `Created and switched to branch ${cleanName}.`
}

export async function deleteBranch(repoPath: string, name: string, force = false): Promise<string> {
  await runGit(repoPath, ['branch', force ? '-D' : '-d', name])
  return `Deleted branch ${name}.`
}

export async function listStashes(repoPath: string): Promise<StashEntry[]> {
  const sep = '\x1f'
  const res = await runGit(repoPath, ['stash', 'list', `--format=%gd${sep}%gs${sep}%cr`], {
    allowFailure: true
  })
  const stashes: StashEntry[] = []
  for (const line of res.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [ref, message, relativeDate] = line.split(sep)
    if (!ref) continue
    stashes.push({ ref, message: message ?? '', relativeDate: relativeDate ?? '' })
  }
  return stashes
}

export async function createStash(
  repoPath: string,
  message?: string,
  includeUntracked = true
): Promise<string> {
  const args = ['stash', 'push']
  if (includeUntracked) args.push('-u')
  if (message?.trim()) args.push('-m', message.trim())
  const res = await runGit(repoPath, args)
  return res.stdout.trim() || 'Saved stash.'
}

export async function applyStash(repoPath: string, ref: string, pop: boolean): Promise<string> {
  const res = await runGit(repoPath, ['stash', pop ? 'pop' : 'apply', ref])
  return res.stdout.trim() || (pop ? `Popped ${ref}.` : `Applied ${ref}.`)
}

export async function dropStash(repoPath: string, ref: string): Promise<string> {
  await runGit(repoPath, ['stash', 'drop', ref])
  return `Dropped ${ref}.`
}

export async function listCommits(repoPath: string, limit = 30): Promise<CommitEntry[]> {
  const safeLimit = Math.max(1, Math.min(100, limit))
  const sep = '\x1f'
  const [logRes, remotesRes] = await Promise.all([
    runGit(repoPath, ['log', '-n', String(safeLimit), `--format=%H${sep}%h${sep}%an${sep}%ar${sep}%s${sep}%D`], {
      allowFailure: true
    }),
    runGit(repoPath, ['remote', '-v'], { allowFailure: true })
  ])

  const parsedRemotes = parseRemotesOutput(remotesRes.stdout)
  const primary = pickHostingRemote(parsedRemotes) ?? pickPrimaryRemote(parsedRemotes)
  const commits: CommitEntry[] = []
  for (const line of logRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const [hash, shortHash, author, relativeDate, subject, rawRefs] = line.split(sep)
    if (!hash) continue
    const refs = (rawRefs ?? '')
      .split(',')
      .map((r) => r.trim())
      .filter(Boolean)
    commits.push({
      hash,
      shortHash: shortHash ?? hash.slice(0, 7),
      author: author ?? '',
      relativeDate: relativeDate ?? '',
      subject: subject ?? '',
      refs,
      webUrl: buildCommitWebUrl(primary, hash)
    })
  }
  return commits
}

export async function getCommitDetail(repoPath: string, hash: string): Promise<CommitDetail> {
  const sep = '\x1f'
  const [metaRes, numstatRes, nameStatusRes, patchRes, remotesRes] = await Promise.all([
    runGit(repoPath, ['show', '-s', `--format=%H${sep}%h${sep}%an${sep}%ae${sep}%ai${sep}%s${sep}%b`, hash]),
    runGit(repoPath, ['show', '--numstat', '--format=', hash], { allowFailure: true }),
    runGit(repoPath, ['show', '--name-status', '--format=', hash], { allowFailure: true }),
    runGit(repoPath, ['show', '--format=', '--unified=3', '--no-color', hash], { allowFailure: true }),
    runGit(repoPath, ['remote', '-v'], { allowFailure: true })
  ])

  const statusByPath = new Map<string, string>()
  for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length >= 2) {
      const st = parts[0][0] || 'M'
      const p = parts[parts.length - 1]
      statusByPath.set(p, st)
    }
  }

  const [fullHash, shortHash, author, authorEmail, date, subject, ...bodyParts] = metaRes.stdout.split(sep)
  const files: { path: string; status: string; additions: number; deletions: number }[] = []
  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
    if (!match) continue
    const additions = match[1] === '-' ? 0 : Number.parseInt(match[1], 10)
    const deletions = match[2] === '-' ? 0 : Number.parseInt(match[2], 10)
    const filePath = match[3]
    files.push({ path: filePath, status: statusByPath.get(filePath) ?? 'M', additions, deletions })
  }

  const parsedPatch = parseUnifiedDiff(patchRes.stdout)
  const parsedRemotes = parseRemotesOutput(remotesRes.stdout)
  const primary = pickHostingRemote(parsedRemotes) ?? pickPrimaryRemote(parsedRemotes)

  return {
    hash: fullHash?.trim() || hash,
    shortHash: shortHash?.trim() || hash.slice(0, 7),
    author: author ?? '',
    authorEmail: authorEmail ?? '',
    date: date ?? '',
    subject: subject ?? '',
    body: bodyParts.join(sep).trim(),
    files,
    diffLines: parsedPatch.lines,
    truncated: parsedPatch.truncated,
    webUrl: buildCommitWebUrl(primary, fullHash?.trim() || hash)
  }
}

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'cargo.lock',
  'go.sum',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock'
])

export type CommitDiffContext = {
  repoName: string
  branch: string
  scope: 'staged' | 'working'
  fileCount: number
  recentCommits: string[]
  fileSummary: string
  diffText: string
}

export async function getCommitDiffContext(
  repoPath: string,
  maxDiffChars = 14_000
): Promise<CommitDiffContext> {
  const normalized = normalizeFsPath(repoPath)
  const repoName = path.basename(normalized) || normalized
  const statusRes = await runGit(normalized, ['status', '--porcelain=v2', '--branch', '-uall', '-z'])
  const parsed = parsePorcelainV2(statusRes.stdout)

  const hasStaged = parsed.staged.length > 0
  const scope: 'staged' | 'working' = hasStaged ? 'staged' : 'working'
  const activeFiles = hasStaged
    ? parsed.staged
    : [...parsed.conflicts, ...parsed.unstaged, ...parsed.untracked]

  if (activeFiles.length === 0) {
    throw new GitCommandError('No uncommitted changes found in this repository to suggest a commit message.')
  }

  const recentRes = await runGit(normalized, ['log', '-n', '5', '--format=%s'], { allowFailure: true })
  const recentCommits = recentRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const fileSummaryLines = activeFiles.slice(0, 60).map((f) => {
    const renamePart = f.origPath ? ` (renamed from ${f.origPath})` : ''
    return `- [${f.status}] ${f.path}${renamePart}`
  })
  if (activeFiles.length > 60) {
    fileSummaryLines.push(`- ... and ${activeFiles.length - 60} more files`)
  }

  const diffTargets = activeFiles
    .filter((f) => f.section !== 'untracked')
    .filter((f) => !LOCKFILE_NAMES.has(path.basename(f.path).toLowerCase()))
    .slice(0, 40)
    .map((f) => f.path)

  let diffText = ''
  if (diffTargets.length > 0) {
    const diffArgs = ['diff', '--unified=2', '--no-color']
    if (hasStaged) diffArgs.push('--cached')
    diffArgs.push('--', ...diffTargets)
    const diffRes = await runGit(normalized, diffArgs, { allowFailure: true })
    diffText = diffRes.stdout
  }

  // Include short preview of untracked text files when using working-tree scope
  if (!hasStaged && parsed.untracked.length > 0 && diffText.length < maxDiffChars) {
    const snippets: string[] = []
    for (const f of parsed.untracked.slice(0, 6)) {
      if (LOCKFILE_NAMES.has(path.basename(f.path).toLowerCase())) continue
      try {
        const { buffer: sample } = await readRepoFileBounded(normalized, f.path, 2048)
        let isBinary = false
        for (let i = 0; i < sample.length; i++) {
          if (sample[i] === 0) {
            isBinary = true
            break
          }
        }
        if (isBinary) {
          snippets.push(`+++ ${f.path} (new binary file)`)
        } else {
          snippets.push(`+++ ${f.path} (new file)\n${sample.toString('utf8')}`)
        }
      } catch {
        // Ignore unreadable or outside-repo symlinked untracked files
      }
    }
    if (snippets.length > 0) {
      diffText = `${diffText}\n${snippets.join('\n\n')}`.trim()
    }
  }

  if (diffText.length > maxDiffChars) {
    diffText = `${diffText.slice(0, maxDiffChars)}\n... (diff truncated due to size)`
  }

  return {
    repoName,
    branch: parsed.branch,
    scope,
    fileCount: activeFiles.length,
    recentCommits,
    fileSummary: fileSummaryLines.join('\n'),
    diffText: diffText || '(No text diff available; only binary or path-only changes.)'
  }
}

export async function listRepoRemotes(
  repoPath: string,
  hostProviderOverrides?: Record<string, HostingProvider>
): Promise<RemoteInfo[]> {
  const res = await runGit(repoPath, ['remote', '-v'], { allowFailure: true })
  return parseRemotesOutput(res.stdout, hostProviderOverrides)
}

export async function getDefaultBranchName(repoPath: string, remoteName = 'origin'): Promise<string> {
  const symRes = await runGit(
    repoPath,
    ['symbolic-ref', '--short', `refs/remotes/${remoteName}/HEAD`],
    { allowFailure: true }
  )
  if (symRes.exitCode === 0 && symRes.stdout.trim()) {
    const ref = symRes.stdout.trim()
    const prefix = `${remoteName}/`
    return ref.startsWith(prefix) ? ref.slice(prefix.length) : ref
  }

  const branches = await listBranches(repoPath)
  const names = new Set(branches.map((b) => b.shortName))
  for (const candidate of ['main', 'master', 'develop', 'dev']) {
    if (names.has(candidate)) return candidate
  }
  return branches.find((b) => !b.isCurrent)?.shortName || branches[0]?.shortName || 'main'
}

export async function pushBranchToRemote(
  repoPath: string,
  remoteName: string,
  branchName: string
): Promise<string> {
  const res = await runGit(repoPath, ['push', '-u', remoteName, branchName], { timeoutMs: 60_000 })
  return res.stderr.trim() || res.stdout.trim() || `Pushed ${branchName} to ${remoteName}.`
}

export async function getGitSslCaInfo(repoPath: string, baseUrl?: string): Promise<string | null> {
  if (baseUrl) {
    const specific = await runGit(repoPath, ['config', '--get', `http.${baseUrl}.sslCAInfo`], {
      allowFailure: true
    })
    if (specific.exitCode === 0 && specific.stdout.trim()) {
      return specific.stdout.trim()
    }
  }
  const general = await runGit(repoPath, ['config', '--get', 'http.sslCAInfo'], { allowFailure: true })
  if (general.exitCode === 0 && general.stdout.trim()) {
    return general.stdout.trim()
  }
  return null
}

export async function detectMrTemplates(
  repoPath: string,
  provider: HostingProvider
): Promise<MrTemplateOption[]> {
  const templates: MrTemplateOption[] = []
  const seen = new Set<string>()

  async function tryReadFile(relPath: string, displayName: string): Promise<void> {
    const full = path.join(repoPath, relPath)
    const key = pathKey(full)
    if (seen.has(key)) return
    try {
      const { buffer, truncated } = await readRepoFileBounded(repoPath, relPath, 64_000)
      if (truncated) return
      const content = buffer.toString('utf8')
      seen.add(key)
      templates.push({ name: displayName, path: toPosixPath(relPath), content })
    } catch {
      // Template does not exist or symlink escapes repo
    }
  }

  async function tryReadDir(relDir: string): Promise<void> {
    const fullDir = path.join(repoPath, relDir)
    try {
      const entries = await fs.readdir(fullDir, { withFileTypes: true })
      for (const entry of entries) {
        if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
        const name = entry.name.replace(/\.md$/i, '')
        await tryReadFile(path.join(relDir, entry.name), name)
      }
    } catch {
      // Directory does not exist
    }
  }

  if (provider === 'gitlab') {
    await tryReadDir(path.join('.gitlab', 'merge_request_templates'))
  } else {
    await tryReadFile(path.join('.github', 'pull_request_template.md'), 'Default')
    await tryReadFile(path.join('.github', 'PULL_REQUEST_TEMPLATE.md'), 'Default')
    await tryReadFile('pull_request_template.md', 'Default')
    await tryReadFile(path.join('docs', 'pull_request_template.md'), 'Default')
    await tryReadDir(path.join('.github', 'PULL_REQUEST_TEMPLATE'))
    await tryReadDir(path.join('.github', 'pull_request_template'))
  }

  return templates
}

export type BranchCompareContext = {
  repoName: string
  sourceBranch: string
  targetBranch: string
  unpushedCommits: number
  aheadOfTarget: number
  commitSubjects: string[]
  fileSummary: string
  fileCount: number
  diffText: string
}

async function resolveGitRef(repoPath: string, branch: string, remoteName: string): Promise<string> {
  const localCheck = await runGit(repoPath, ['rev-parse', '--verify', `refs/heads/${branch}`], {
    allowFailure: true
  })
  if (localCheck.exitCode === 0) return `refs/heads/${branch}`
  const remoteCheck = await runGit(
    repoPath,
    ['rev-parse', '--verify', `refs/remotes/${remoteName}/${branch}`],
    { allowFailure: true }
  )
  if (remoteCheck.exitCode === 0) return `refs/remotes/${remoteName}/${branch}`
  const directCheck = await runGit(repoPath, ['rev-parse', '--verify', `${branch}^{commit}`], {
    allowFailure: true
  })
  if (directCheck.exitCode === 0) return branch
  throw new GitCommandError(`Branch or ref "${branch}" could not be resolved locally.`)
}

export async function getBranchCompareContext(
  repoPath: string,
  params: { targetBranch: string; sourceBranch: string; remoteName?: string; maxDiffChars?: number }
): Promise<BranchCompareContext> {
  const normalized = normalizeFsPath(repoPath)
  const repoName = path.basename(normalized) || normalized
  const remoteName = params.remoteName || 'origin'
  const maxDiffChars = params.maxDiffChars ?? 16_000

  const [srcRef, tgtRef] = await Promise.all([
    resolveGitRef(normalized, params.sourceBranch, remoteName),
    resolveGitRef(normalized, params.targetBranch, remoteName)
  ])

  let unpushedCommits = 0
  const remoteSrcCheck = await runGit(
    normalized,
    ['rev-parse', '--verify', `refs/remotes/${remoteName}/${params.sourceBranch}`],
    { allowFailure: true }
  )
  if (remoteSrcCheck.exitCode === 0) {
    const cntRes = await runGit(
      normalized,
      ['rev-list', '--count', `refs/remotes/${remoteName}/${params.sourceBranch}..${srcRef}`]
    )
    unpushedCommits = Number.parseInt(cntRes.stdout.trim(), 10) || 0
  } else {
    const cntRes = await runGit(normalized, ['rev-list', '--count', `${tgtRef}..${srcRef}`])
    unpushedCommits = Number.parseInt(cntRes.stdout.trim(), 10) || 0
  }

  const [aheadRes, logRes, nameStatusRes] = await Promise.all([
    runGit(normalized, ['rev-list', '--count', `${tgtRef}..${srcRef}`]),
    runGit(normalized, ['log', '-n', '30', '--format=%s', `${tgtRef}..${srcRef}`]),
    runGit(normalized, ['diff', '--name-status', `${tgtRef}...${srcRef}`])
  ])

  const aheadOfTarget = Number.parseInt(aheadRes.stdout.trim(), 10) || 0
  const commitSubjects = logRes.stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)

  const changedFiles: { status: string; path: string }[] = []
  for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const parts = line.split('\t')
    if (parts.length >= 2) {
      const filePath = parts[parts.length - 1]
      changedFiles.push({ status: parts[0][0] || 'M', path: filePath })
    }
  }

  const diffTargets = changedFiles
    .filter((f) => !LOCKFILE_NAMES.has(path.basename(f.path).toLowerCase()))
    .slice(0, 40)
    .map((f) => toLiteralPathspec(f.path))

  let diffText = ''
  if (diffTargets.length > 0) {
    const diffRes = await runGit(
      normalized,
      ['diff', '--unified=2', '--no-color', `${tgtRef}...${srcRef}`, '--', ...diffTargets]
    )
    diffText = diffRes.stdout
  }
  if (diffText.length > maxDiffChars) {
    diffText = `${diffText.slice(0, maxDiffChars)}\n... (diff truncated due to size)`
  }

  const fileSummary = changedFiles
    .slice(0, 60)
    .map((f) => `- [${f.status}] ${f.path}`)
    .join('\n')

  return {
    repoName,
    sourceBranch: params.sourceBranch,
    targetBranch: params.targetBranch,
    unpushedCommits,
    aheadOfTarget,
    commitSubjects,
    fileSummary: fileSummary || '(No file differences detected locally)',
    fileCount: changedFiles.length,
    diffText: diffText || '(No text diff available locally.)'
  }
}

export type WorktreeEntry = {
  path: string
  branch: string | null
}

export async function listWorktrees(repoPath: string): Promise<WorktreeEntry[]> {
  const res = await runGit(repoPath, ['worktree', 'list', '--porcelain'], { allowFailure: true })
  if (res.exitCode !== 0) return []
  const entries: WorktreeEntry[] = []
  let currentPath: string | null = null
  let currentBranch: string | null = null
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) {
      if (currentPath) {
        entries.push({ path: normalizeFsPath(currentPath), branch: currentBranch })
      }
      currentPath = null
      currentBranch = null
      continue
    }
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length).trim()
    } else if (line.startsWith('branch refs/heads/')) {
      currentBranch = line.slice('branch refs/heads/'.length).trim()
    }
  }
  if (currentPath) {
    entries.push({ path: normalizeFsPath(currentPath), branch: currentBranch })
  }
  return entries
}

export async function checkoutMrBranch(
  repoPath: string,
  params: {
    provider: HostingProvider
    remoteName: string
    number: number
    sourceBranch: string
    isCrossFork: boolean
    stashFirst?: boolean
  }
): Promise<{
  status: 'checked_out' | 'dirty' | 'used_in_worktree'
  branch: string
  message: string
  worktreePath: string | null
}> {
  const normalized = normalizeFsPath(repoPath)
  const safeBranchSlug = params.sourceBranch
    .replace(/[^a-zA-Z0-9._/-]/g, '-')
    .replace(/^\/+|\/+$/g, '')
    .slice(0, 60) || 'head'
  const targetLocalBranch = params.isCrossFork
    ? `${params.provider === 'gitlab' ? 'mr' : 'pr'}/${params.number}/${safeBranchSlug}`
    : params.sourceBranch

  // Check if another worktree already holds this branch
  const worktrees = await listWorktrees(normalized)
  const conflictWt = worktrees.find(
    (wt) => wt.branch === targetLocalBranch && pathKey(wt.path) !== pathKey(normalized)
  )
  if (conflictWt) {
    return {
      status: 'used_in_worktree',
      branch: targetLocalBranch,
      worktreePath: conflictWt.path,
      message: `Branch "${targetLocalBranch}" is already checked out in another worktree: ${conflictWt.path}`
    }
  }

  // Check dirty working tree (including untracked files) before switching
  const statusRes = await runGit(normalized, ['status', '--porcelain=v2', '--branch', '-uall', '-z'])
  const parsed = parsePorcelainV2(statusRes.stdout)
  const hasDirty =
    parsed.staged.length +
      parsed.unstaged.length +
      parsed.untracked.length +
      parsed.conflicts.length >
    0
  if (hasDirty && !params.stashFirst) {
    return {
      status: 'dirty',
      branch: targetLocalBranch,
      worktreePath: null,
      message: `Working tree has uncommitted or untracked changes. Stash changes before checking out "${targetLocalBranch}"?`
    }
  }

  let createdStash = false
  if (hasDirty && params.stashFirst) {
    await createStash(normalized, `Auto-stash before checking out ${targetLocalBranch}`, true)
    createdStash = true
  }

  try {
    if (params.isCrossFork) {
      const virtualRef =
        params.provider === 'gitlab'
          ? `refs/merge-requests/${params.number}/head`
          : `pull/${params.number}/head`
      const trackingRef = `refs/remotes/${params.remoteName}/${params.provider === 'gitlab' ? 'mr' : 'pr'}-${params.number}`
      await runGit(normalized, ['fetch', params.remoteName, `+${virtualRef}:${trackingRef}`], {
        timeoutMs: 60_000
      })
      const localExists = await runGit(
        normalized,
        ['show-ref', '--verify', `refs/heads/${targetLocalBranch}`],
        { allowFailure: true }
      )
      if (localExists.exitCode === 0) {
        await runGit(normalized, ['switch', targetLocalBranch])
        const ffRes = await runGit(normalized, ['merge', '--ff-only', trackingRef], {
          allowFailure: true
        })
        if (ffRes.exitCode !== 0) {
          throw new GitCommandError(
            `Switched to "${targetLocalBranch}", but it has local commits that cannot fast-forward to ${trackingRef}. Resolve or reset manually.`
          )
        }
      } else {
        await runGit(normalized, ['switch', '-c', targetLocalBranch, trackingRef])
      }
      return {
        status: 'checked_out',
        branch: targetLocalBranch,
        worktreePath: null,
        message: `Checked out cross-fork branch "${targetLocalBranch}" from ${params.remoteName}.`
      }
    }

    await runGit(normalized, ['fetch', params.remoteName, params.sourceBranch], { timeoutMs: 60_000 })
    const localExists = await runGit(
      normalized,
      ['show-ref', '--verify', `refs/heads/${targetLocalBranch}`],
      { allowFailure: true }
    )
    if (localExists.exitCode === 0) {
      await runGit(normalized, ['switch', targetLocalBranch])
      const ffRes = await runGit(
        normalized,
        ['merge', '--ff-only', `${params.remoteName}/${params.sourceBranch}`],
        { allowFailure: true }
      )
      if (ffRes.exitCode !== 0) {
        throw new GitCommandError(
          `Switched to "${targetLocalBranch}", but it diverged from ${params.remoteName}/${params.sourceBranch} and could not fast-forward.`
        )
      }
    } else {
      await runGit(normalized, [
        'switch',
        '-c',
        targetLocalBranch,
        '--track',
        `${params.remoteName}/${params.sourceBranch}`
      ])
    }

    return {
      status: 'checked_out',
      branch: targetLocalBranch,
      worktreePath: null,
      message: `Checked out branch "${targetLocalBranch}" from ${params.remoteName}.`
    }
  } catch (err) {
    if (createdStash) {
      const popRes = await runGit(normalized, ['stash', 'pop', 'stash@{0}'], { allowFailure: true })
      const baseMsg = err instanceof Error ? err.message : String(err)
      if (popRes.exitCode !== 0) {
        throw new GitCommandError(
          `${baseMsg} Your changes remain safely stored in stash@{0}.`
        )
      }
    }
    throw err
  }
}
