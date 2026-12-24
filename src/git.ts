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
    const maxBytes = 12 * 1024 * 1024
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill()
      reject(new GitCommandError(`Lệnh git quá thời gian chờ (${Math.round(timeoutMs / 1000)} giây): git ${args[0] ?? ''}`))
    }, timeoutMs)

    child.stdout.on('data', (chunk: Buffer) => {
      if (stdoutBytes < maxBytes) {
        stdoutChunks.push(chunk)
        stdoutBytes += chunk.length
      }
    })

    child.stderr.on('data', (chunk: Buffer) => {
      if (stderrBytes < maxBytes) {
        stderrChunks.push(chunk)
        stderrBytes += chunk.length
      }
    })

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err.code === 'ENOENT') {
        reject(new GitCommandError('Không tìm thấy lệnh git trong PATH của hệ thống.'))
        return
      }
      reject(new GitCommandError(`Không thể chạy git: ${err.message}`))
    })

    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      const stderr = Buffer.concat(stderrChunks).toString('utf8')
      const exitCode = code ?? 1
      if (exitCode !== 0 && !allowFailure) {
        const cleanErr = stderr.trim() || stdout.trim() || `git thoát với mã lỗi ${exitCode}`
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

export function detectProvider(host: string): GitProvider {
  const lower = host.toLowerCase()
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

export function parseRemoteUrl(rawUrl: string): {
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
    const provider = detectProvider(host)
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
      const host = parsed.hostname
      const repoPath = parsed.pathname.replace(/^\/+/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
      const provider = detectProvider(host)
      const protocol = parsed.protocol === 'http:' ? 'http:' : 'https:'
      const portPart =
        parsed.protocol === 'http:' || parsed.protocol === 'https:'
          ? parsed.port
            ? `:${parsed.port}`
            : ''
          : ''
      return {
        provider,
        host,
        repoSlug: repoPath,
        webUrl: host && repoPath ? `${protocol}//${host}${portPart}/${repoPath}` : null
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

export function parseRemotesOutput(stdout: string): RemoteInfo[] {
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
    const parsed = parseRemoteUrl(effectiveUrl)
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
  if (!/^https?:\/\//i.test(rawUrl)) return rawUrl
  try {
    const parsed = new URL(rawUrl)
    parsed.username = ''
    parsed.password = ''
    return parsed.toString()
  } catch {
    return rawUrl
  }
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
  options: { maxDepth: number; ignoredDirs: Set<string> }
): Promise<string[]> {
  const normalizedRoot = normalizeFsPath(rootDir)
  const found: string[] = []
  const seen = new Set<string>()
  let visitedDirs = 0

  async function walk(dir: string, depth: number): Promise<void> {
    if (visitedDirs >= MAX_SCAN_DIRS) return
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
    throw new GitCommandError(`Thư mục không tồn tại: ${inputPath}`)
  }
  const { stdout } = await runGit(normalized, ['rev-parse', '--show-toplevel'])
  const root = stdout.trim()
  if (!root) {
    throw new GitCommandError(`Thư mục này không phải là kho Git: ${inputPath}`)
  }
  return normalizeFsPath(root)
}

export async function getRepoSnapshot(
  repoPath: string,
  workspaceRoot: string | null,
  pinned: boolean
): Promise<RepoSnapshot> {
  const normalized = normalizeFsPath(repoPath)
  const name = path.basename(normalized) || normalized
  let relativePath = name
  if (workspaceRoot) {
    const rel = path.relative(normalizeFsPath(workspaceRoot), normalized)
    if (rel === '') {
      relativePath = '.'
    } else if (!rel.startsWith('..') && !path.isAbsolute(rel)) {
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
    const remotes = parseRemotesOutput(remotesRes.stdout)
    const primary = pickPrimaryRemote(remotes)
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
      webUrl: primary?.webUrl ?? null,
      newMrUrl: buildNewMrUrl(primary, parsed.branch),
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
  await runGit(repoPath, ['add', '--', ...paths])
}

export async function unstageFiles(repoPath: string, paths: string[]): Promise<void> {
  if (paths.length === 0) return
  const headCheck = await runGit(repoPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })
  if (headCheck.exitCode === 0) {
    await runGit(repoPath, ['restore', '--staged', '--', ...paths])
  } else {
    await runGit(repoPath, ['rm', '--cached', '-r', '--', ...paths])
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
  if (tracked.length > 0) {
    await runGit(repoPath, ['checkout', '--', ...tracked])
  }
  if (untracked.length > 0) {
    await runGit(repoPath, ['clean', '-fd', '--', ...untracked])
  }
}

export async function commitChanges(
  repoPath: string,
  message: string,
  options?: { amend?: boolean }
): Promise<string> {
  const trimmed = message.trim()
  if (!trimmed) {
    throw new GitCommandError('Vui lòng nhập nội dung commit trước khi thực hiện.')
  }
  const args = ['commit', '-F', '-']
  if (options?.amend) {
    args.push('--amend')
  }
  const res = await runGit(repoPath, args, { stdin: `${trimmed}\n`, timeoutMs: 30_000 })
  return res.stdout.trim() || 'Đã commit thành công.'
}

export async function pullRepo(repoPath: string, rebase = false): Promise<string> {
  const args = rebase ? ['pull', '--rebase'] : ['pull']
  const res = await runGit(repoPath, args, { timeoutMs: 60_000 })
  return res.stdout.trim() || res.stderr.trim() || 'Đã kéo thay đổi mới nhất.'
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
      throw new GitCommandError('Kho Git này chưa cấu hình remote để đẩy lên.')
    }
    args.push('-u', remote, branch)
  }
  const res = await runGit(repoPath, args, { timeoutMs: 60_000 })
  return res.stderr.trim() || res.stdout.trim() || 'Đã đẩy thay đổi lên remote.'
}

export async function fetchRepo(repoPath: string): Promise<string> {
  const res = await runGit(repoPath, ['fetch', '--all', '--prune'], { timeoutMs: 60_000 })
  return res.stderr.trim() || res.stdout.trim() || 'Đã fetch tất cả remote.'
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

    if (line.startsWith('@@ ')) {
      const hunkMatch = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
      if (hunkMatch) {
        oldLine = Number.parseInt(hunkMatch[1], 10)
        newLine = Number.parseInt(hunkMatch[2], 10)
      }
      lines.push({ type: 'hunk', text: line, oldLine: null, newLine: null })
      continue
    }

    if (
      line.startsWith('diff --git ') ||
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

    if (oldLine !== null && newLine !== null) {
      if (line.startsWith('+')) {
        additions += 1
        lines.push({ type: 'add', text: line.slice(1), oldLine: null, newLine })
        newLine += 1
      } else if (line.startsWith('-')) {
        deletions += 1
        lines.push({ type: 'del', text: line.slice(1), oldLine, newLine: null })
        oldLine += 1
      } else if (line.startsWith(' ')) {
        lines.push({ type: 'context', text: line.slice(1), oldLine, newLine })
        oldLine += 1
        newLine += 1
      } else if (line.startsWith('\\')) {
        lines.push({ type: 'meta', text: line, oldLine: null, newLine: null })
      }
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
    const absPath = path.resolve(repoPath, filePath)
    const repoNormalized = normalizeFsPath(repoPath)
    const relCheck = path.relative(repoNormalized, absPath)
    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
      throw new GitCommandError('Đường dẫn tệp không nằm trong kho Git.')
    }

    const buf = await fs.readFile(absPath)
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
        lines: [{ type: 'meta', text: 'Tệp nhị phân mới (chưa theo dõi).', oldLine: null, newLine: null }]
      }
    }

    let truncated = buf.length > MAX_DIFF_CHARS
    const text = buf.subarray(0, MAX_DIFF_CHARS).toString('utf8')
    const fileLines = text.split(/\r?\n/)
    const lines: DiffLine[] = [
      { type: 'meta', text: `Tệp mới chưa theo dõi: ${filePath}`, oldLine: null, newLine: null },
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
  args.push('--', filePath)

  const res = await runGit(repoPath, args, { allowFailure: true })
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
    ['for-each-ref', '--sort=-committerdate', `--format=${format}`, 'refs/heads', 'refs/remotes'],
    { allowFailure: true }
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
      return `Đã chuyển sang nhánh ${localName}.`
    }
    await runGit(repoPath, ['switch', '-c', localName, '--track', name])
    return `Đã tạo và chuyển sang nhánh ${localName} theo dõi ${name}.`
  }
  await runGit(repoPath, ['switch', name])
  return `Đã chuyển sang nhánh ${name}.`
}

export async function createBranch(repoPath: string, name: string, startPoint?: string): Promise<string> {
  const cleanName = name.trim()
  if (!cleanName) {
    throw new GitCommandError('Tên nhánh không được để trống.')
  }
  const args = ['switch', '-c', cleanName]
  if (startPoint?.trim()) args.push(startPoint.trim())
  await runGit(repoPath, args)
  return `Đã tạo và chuyển sang nhánh ${cleanName}.`
}

export async function deleteBranch(repoPath: string, name: string, force = false): Promise<string> {
  await runGit(repoPath, ['branch', force ? '-D' : '-d', name])
  return `Đã xóa nhánh ${name}.`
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
  return res.stdout.trim() || 'Đã lưu stash.'
}

export async function applyStash(repoPath: string, ref: string, pop: boolean): Promise<string> {
  const res = await runGit(repoPath, ['stash', pop ? 'pop' : 'apply', ref])
  return res.stdout.trim() || (pop ? `Đã pop ${ref}.` : `Đã áp dụng ${ref}.`)
}

export async function dropStash(repoPath: string, ref: string): Promise<string> {
  await runGit(repoPath, ['stash', 'drop', ref])
  return `Đã xóa ${ref}.`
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

  const primary = pickPrimaryRemote(parseRemotesOutput(remotesRes.stdout))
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
  const [metaRes, numstatRes, patchRes, remotesRes] = await Promise.all([
    runGit(repoPath, ['show', '-s', `--format=%H${sep}%h${sep}%an${sep}%ae${sep}%ai${sep}%s${sep}%b`, hash]),
    runGit(repoPath, ['show', '--numstat', '--format=', hash], { allowFailure: true }),
    runGit(repoPath, ['show', '--format=', '--unified=3', '--no-color', hash], { allowFailure: true }),
    runGit(repoPath, ['remote', '-v'], { allowFailure: true })
  ])

  const [fullHash, shortHash, author, authorEmail, date, subject, ...bodyParts] = metaRes.stdout.split(sep)
  const files: { path: string; status: string; additions: number; deletions: number }[] = []
  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue
    const match = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(line)
    if (!match) continue
    const additions = match[1] === '-' ? 0 : Number.parseInt(match[1], 10)
    const deletions = match[2] === '-' ? 0 : Number.parseInt(match[2], 10)
    files.push({ path: match[3], status: 'M', additions, deletions })
  }

  const parsedPatch = parseUnifiedDiff(patchRes.stdout)
  const primary = pickPrimaryRemote(parseRemotesOutput(remotesRes.stdout))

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
    throw new GitCommandError('Kho Git này chưa có thay đổi nào để gợi ý nội dung commit.')
  }

  const recentRes = await runGit(normalized, ['log', '-n', '5', '--format=%s'], { allowFailure: true })
  const recentCommits = recentRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)

  const fileSummaryLines = activeFiles.slice(0, 60).map((f) => {
    const renamePart = f.origPath ? ` (đổi tên từ ${f.origPath})` : ''
    return `- [${f.status}] ${f.path}${renamePart}`
  })
  if (activeFiles.length > 60) {
    fileSummaryLines.push(`- ... và ${activeFiles.length - 60} tệp khác`)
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
      const absFile = path.resolve(normalized, f.path)
      try {
        const buf = await fs.readFile(absFile)
        const sample = buf.subarray(0, 2048)
        let isBinary = false
        for (let i = 0; i < sample.length; i++) {
          if (sample[i] === 0) {
            isBinary = true
            break
          }
        }
        if (isBinary) {
          snippets.push(`+++ ${f.path} (tệp nhị phân mới)`)
        } else {
          snippets.push(`+++ ${f.path} (tệp mới)\n${sample.toString('utf8')}`)
        }
      } catch {
        // Ignore unreadable untracked files
      }
    }
    if (snippets.length > 0) {
      diffText = `${diffText}\n${snippets.join('\n\n')}`.trim()
    }
  }

  if (diffText.length > maxDiffChars) {
    diffText = `${diffText.slice(0, maxDiffChars)}\n... (đã rút gọn diff do quá dài)`
  }

  return {
    repoName,
    branch: parsed.branch,
    scope,
    fileCount: activeFiles.length,
    recentCommits,
    fileSummary: fileSummaryLines.join('\n'),
    diffText: diffText || '(Không có nội dung diff văn bản; chỉ có thay đổi tệp nhị phân hoặc tên tệp.)'
  }
}
