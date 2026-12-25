import * as fs from 'node:fs/promises'
import * as http from 'node:http'
import * as https from 'node:https'
import * as os from 'node:os'
import { execProcess, findInPath, redactSecrets, resolveCommandForSpawn } from './exec.ts'
import { GitCommandError, parseUnifiedDiff } from './git.ts'
import type {
  CreateMrInput,
  HostAuthConfig,
  HostAuthStatus,
  HostingProvider,
  MergeStrategy,
  MrCiCheckItem,
  MrCiStatus,
  MrCommentItem,
  MrCommitItem,
  MrDetail,
  MrDiffFile,
  MrDiscussionThread,
  MrListResult,
  MrPerson,
  MrReviewerStatus,
  MrScopeFilter,
  MrStateFilter,
  MrSummary,
  NeedsReviewSummary,
  RepoSnapshot
} from './protocol.ts'

export type ResolvedHostContext = {
  config: HostAuthConfig
  token: string | null
  cliAvailable: boolean
  cliAuthenticated: boolean
  cliUser: string | null
  effectiveMode: 'cli' | 'pat' | 'none'
  effectiveUser: string | null
  caPem: string | null
}

type ApiRequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  path: string
  query?: Record<string, string | number | boolean | undefined | null>
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  etag?: string
}

type ApiResponse<T = unknown> = {
  status: number
  data: T
  etag: string | null
  notModified: boolean
}

const CLI_AUTH_CACHE_TTL_MS = 120_000
const cliAuthCache = new Map<
  string,
  { checkedAt: number; available: boolean; authenticated: boolean; user: string | null }
>()

const needsReviewCache = new Map<
  string,
  { fetchedAt: number; etag: string | null; items: MrSummary[] }
>()
const needsReviewGenByKey = new Map<string, number>()

export function normalizeHostKey(host: string): string {
  return host.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
}

export function maskSecretToken(token: string | null | undefined): string | null {
  if (!token) return null
  const trimmed = token.trim()
  if (trimmed.length <= 4) return '****'
  return `****${trimmed.slice(-4)}`
}

export function defaultApiBaseUrl(host: string, provider: HostingProvider): string {
  const cleanHost = normalizeHostKey(host)
  if (provider === 'github') {
    if (cleanHost === 'github.com') return 'https://api.github.com'
    return `https://${cleanHost}/api/v3`
  }
  return `https://${cleanHost}/api/v4`
}

export function buildGitLabInlinePosition(params: {
  filePath: string
  oldPath: string
  lineType: 'add' | 'del' | 'context'
  oldLine: number | null
  newLine: number | null
  headSha: string
  baseSha: string | null
  startSha: string | null
}): Record<string, unknown> {
  if (!params.baseSha || !params.startSha || !params.headSha) {
    throw new GitCommandError(
      'GitLab diff refs are not ready for this Merge Request yet. Refresh and try again.'
    )
  }

  const position: Record<string, unknown> = {
    position_type: 'text',
    base_sha: params.baseSha,
    start_sha: params.startSha,
    head_sha: params.headSha,
    old_path: params.oldPath || params.filePath,
    new_path: params.filePath
  }

  if (params.lineType === 'add') {
    if (!params.newLine || params.newLine <= 0) {
      throw new GitCommandError('Cannot attach inline comment: missing new line number.')
    }
    position.new_line = params.newLine
  } else if (params.lineType === 'del') {
    if (!params.oldLine || params.oldLine <= 0) {
      throw new GitCommandError('Cannot attach inline comment: missing old line number.')
    }
    position.old_line = params.oldLine
  } else {
    // GitLab requires BOTH old_line and new_line for unchanged context lines.
    if (!params.oldLine || params.oldLine <= 0 || !params.newLine || params.newLine <= 0) {
      throw new GitCommandError(
        'Cannot attach inline comment on context line: both old and new line numbers are required.'
      )
    }
    position.old_line = params.oldLine
    position.new_line = params.newLine
  }

  return position
}

export function buildGitHubInlinePayload(params: {
  filePath: string
  lineType: 'add' | 'del' | 'context'
  oldLine: number | null
  newLine: number | null
  headSha: string
  body: string
}): Record<string, unknown> {
  if (!params.headSha) {
    throw new GitCommandError('Missing head commit SHA for inline Pull Request comment.')
  }
  const side = params.lineType === 'del' ? 'LEFT' : 'RIGHT'
  const line = side === 'LEFT' ? params.oldLine : params.newLine
  if (!line || line <= 0) {
    throw new GitCommandError('Cannot attach inline comment: invalid diff line number.')
  }
  return {
    body: params.body,
    commit_id: params.headSha,
    path: params.filePath,
    subject_type: 'line',
    side,
    line
  }
}

export function mapGitLabCiStatus(raw: unknown): MrCiStatus {
  const s = String(raw || '').toLowerCase()
  if (s === 'success' || s === 'passed') return 'passed'
  if (s === 'failed' || s === 'canceled' || s === 'cancelled') return 'failed'
  if (s === 'running' || s === 'preparing') return 'running'
  if (s === 'pending' || s === 'created' || s === 'waiting_for_resource' || s === 'manual') return 'pending'
  return 'none'
}

export function mapGitHubCheckStatus(status: unknown, conclusion: unknown): MrCiStatus {
  const st = String(status || '').toLowerCase()
  const conc = String(conclusion || '').toLowerCase()
  if (st === 'in_progress') return 'running'
  if (st === 'queued' || st === 'pending' || st === 'waiting') return 'pending'
  if (conc === 'success' || conc === 'neutral' || conc === 'skipped') return 'passed'
  if (
    conc === 'failure' ||
    conc === 'timed_out' ||
    conc === 'cancelled' ||
    conc === 'action_required' ||
    conc === 'startup_failure'
  ) {
    return 'failed'
  }
  return 'none'
}

export function aggregateCiStatuses(statuses: MrCiStatus[]): MrCiStatus {
  if (statuses.length === 0) return 'none'
  if (statuses.includes('failed')) return 'failed'
  if (statuses.includes('running')) return 'running'
  if (statuses.includes('pending')) return 'pending'
  if (statuses.includes('passed')) return 'passed'
  return 'none'
}

async function checkCliAuth(
  provider: HostingProvider,
  host: string,
  forceRefresh = false
): Promise<{ available: boolean; authenticated: boolean; user: string | null }> {
  const cleanHost = normalizeHostKey(host)
  const cacheKey = `${provider}:${cleanHost}`
  const cached = cliAuthCache.get(cacheKey)
  if (!forceRefresh && cached && Date.now() - cached.checkedAt < CLI_AUTH_CACHE_TTL_MS) {
    return {
      available: cached.available,
      authenticated: cached.authenticated,
      user: cached.user
    }
  }

  const cliName = provider === 'gitlab' ? 'glab' : 'gh'
  const found = await findInPath(cliName)
  if (!found) {
    const res = { available: false, authenticated: false, user: null }
    cliAuthCache.set(cacheKey, { checkedAt: Date.now(), ...res })
    return res
  }

  const resolved = await resolveCommandForSpawn(cliName)
  if (!resolved) {
    const res = { available: false, authenticated: false, user: null }
    cliAuthCache.set(cacheKey, { checkedAt: Date.now(), ...res })
    return res
  }

  try {
    if (provider === 'github') {
      const proc = await execProcess(resolved, ['auth', 'status', '--hostname', cleanHost], {
        cwd: os.tmpdir(),
        timeoutMs: 8_000
      })
      const combined = `${proc.stdout}\n${proc.stderr}`
      const authenticated = proc.exitCode === 0
      const userMatch = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(combined)
      const res = {
        available: true,
        authenticated,
        user: userMatch ? userMatch[1].trim() : null
      }
      cliAuthCache.set(cacheKey, { checkedAt: Date.now(), ...res })
      return res
    }

    const proc = await execProcess(resolved, ['auth', 'status', '--hostname', cleanHost], {
      cwd: os.tmpdir(),
      timeoutMs: 8_000,
      env: { GITLAB_HOST: cleanHost }
    })
    const combined = `${proc.stdout}\n${proc.stderr}`
    const authenticated = proc.exitCode === 0 && !/not logged in|invalid token/i.test(combined)
    const userMatch = /Logged in to [^\s]+ as ([^\s(]+)/i.exec(combined)
    const res = {
      available: true,
      authenticated,
      user: userMatch ? userMatch[1].trim() : null
    }
    cliAuthCache.set(cacheKey, { checkedAt: Date.now(), ...res })
    return res
  } catch {
    const res = { available: true, authenticated: false, user: null }
    cliAuthCache.set(cacheKey, { checkedAt: Date.now(), ...res })
    return res
  }
}

export function clearHostCaches(host?: string): void {
  if (!host) {
    cliAuthCache.clear()
    needsReviewCache.clear()
    return
  }
  const clean = normalizeHostKey(host)
  cliAuthCache.delete(`gitlab:${clean}`)
  cliAuthCache.delete(`github:${clean}`)
  for (const key of needsReviewCache.keys()) {
    if (key.includes(clean)) needsReviewCache.delete(key)
  }
}

export async function resolveHostContext(params: {
  config: HostAuthConfig
  token: string | null
  gitCaFilePath?: string | null
  forceRefreshCli?: boolean
}): Promise<ResolvedHostContext> {
  const { config, token } = params
  const cliInfo =
    config.authMode === 'pat'
      ? {
          available: Boolean(await findInPath(config.provider === 'gitlab' ? 'glab' : 'gh')),
          authenticated: false,
          user: null
        }
      : await checkCliAuth(config.provider, config.host, Boolean(params.forceRefreshCli))

  let effectiveMode: 'cli' | 'pat' | 'none' = 'none'
  let effectiveUser: string | null = null

  if (config.authMode === 'cli') {
    if (cliInfo.authenticated) {
      effectiveMode = 'cli'
      effectiveUser = cliInfo.user
    }
  } else if (config.authMode === 'pat') {
    if (token) effectiveMode = 'pat'
  } else {
    if (cliInfo.authenticated) {
      effectiveMode = 'cli'
      effectiveUser = cliInfo.user
    } else if (token) {
      effectiveMode = 'pat'
    }
  }

  let caPem: string | null = null
  const caPath = config.caFilePath?.trim() || params.gitCaFilePath?.trim() || ''
  if (caPath) {
    try {
      caPem = await fs.readFile(caPath, 'utf8')
    } catch {
      caPem = null
    }
  }

  return {
    config,
    token,
    cliAvailable: cliInfo.available,
    cliAuthenticated: cliInfo.authenticated,
    cliUser: cliInfo.user,
    effectiveMode,
    effectiveUser,
    caPem
  }
}

function appendQuery(pathStr: string, query?: ApiRequestOptions['query']): string {
  if (!query) return pathStr
  const params = new URLSearchParams()
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue
    params.set(k, String(v))
  }
  const qs = params.toString()
  if (!qs) return pathStr
  return pathStr.includes('?') ? `${pathStr}&${qs}` : `${pathStr}?${qs}`
}

async function performHttpJsonRequest<T>(
  ctx: ResolvedHostContext,
  opts: ApiRequestOptions & { fullUrl?: string }
): Promise<ApiResponse<T>> {
  const baseUrl = (ctx.config.apiBaseUrl || defaultApiBaseUrl(ctx.config.host, ctx.config.provider)).replace(
    /\/+$/,
    ''
  )
  const targetUrl = opts.fullUrl
    ? opts.fullUrl
    : `${baseUrl}/${appendQuery(opts.path.replace(/^\/+/, ''), opts.query)}`

  const parsed = new URL(targetUrl)
  const isHttps = parsed.protocol === 'https:'
  if (ctx.token && !isHttps) {
    throw new GitCommandError(
      `Refusing to send Personal Access Token over plaintext HTTP (${parsed.origin}). Configure an HTTPS API URL.`
    )
  }

  const method = opts.method ?? 'GET'
  const bodyStr = opts.body !== undefined ? JSON.stringify(opts.body) : undefined

  const headers: Record<string, string> = {
    Accept: ctx.config.provider === 'github' ? 'application/vnd.github+json' : 'application/json',
    'User-Agent': 'orca-multi-scm/1.5.0'
  }
  if (ctx.config.provider === 'github') {
    headers['X-GitHub-Api-Version'] = '2022-11-28'
    if (ctx.token) headers.Authorization = `Bearer ${ctx.token}`
  } else {
    if (ctx.token) headers['PRIVATE-TOKEN'] = ctx.token
  }
  if (opts.etag) {
    headers['If-None-Match'] = opts.etag
  }
  if (bodyStr !== undefined) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(Buffer.byteLength(bodyStr, 'utf8'))
  }

  const agent = isHttps
    ? new https.Agent({
        rejectUnauthorized: !ctx.config.insecureTls,
        ...(ctx.caPem ? { ca: ctx.caPem } : {})
      })
    : undefined

  return new Promise<ApiResponse<T>>((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new GitCommandError('Operation cancelled.'))
      return
    }

    const reqFn = isHttps ? https.request : http.request
    const req = reqFn(
      parsed,
      {
        method,
        headers,
        agent,
        timeout: opts.timeoutMs ?? 25_000
      },
      (res) => {
        const chunks: Buffer[] = []
        let bytes = 0
        let tooLarge = false
        const maxBytes = 6 * 1024 * 1024
        res.on('data', (chunk: Buffer) => {
          if (tooLarge) return
          if (bytes + chunk.length > maxBytes) {
            tooLarge = true
            req.destroy()
            cleanup()
            reject(
              new GitCommandError(
                `API response from ${ctx.config.host} exceeded maximum allowed size (${Math.round(maxBytes / (1024 * 1024))} MiB).`
              )
            )
            return
          }
          chunks.push(chunk)
          bytes += chunk.length
        })
        res.on('end', () => {
          if (tooLarge) return
          cleanup()
          const status = res.statusCode ?? 0
          const etagHeader = typeof res.headers.etag === 'string' ? res.headers.etag : null
          if (status === 304) {
            resolve({ status, data: null as T, etag: etagHeader, notModified: true })
            return
          }
          const rawText = Buffer.concat(chunks).toString('utf8')
          let parsedBody: unknown = null
          if (rawText.trim()) {
            try {
              parsedBody = JSON.parse(rawText)
            } catch {
              parsedBody = rawText
            }
          }
          if (status < 200 || status >= 300) {
            const serverMsg = extractApiErrorMessage(parsedBody, rawText)
            const cleanMsg = redactSecrets(
              `HTTP ${status} (${ctx.config.host}): ${serverMsg}`,
              [ctx.token]
            )
            const err = new GitCommandError(cleanMsg)
            if (status === 409) err.code = 'conflict'
            reject(err)
            return
          }
          resolve({ status, data: parsedBody as T, etag: etagHeader, notModified: false })
        })
      }
    )

    const onAbort = () => {
      req.destroy()
      reject(new GitCommandError('Operation cancelled.'))
    }

    const cleanup = () => {
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort)
    }

    if (opts.signal) {
      opts.signal.addEventListener('abort', onAbort, { once: true })
    }

    req.on('timeout', () => {
      req.destroy()
      cleanup()
      reject(new GitCommandError(`Request to ${ctx.config.host} timed out.`))
    })

    req.on('error', (err) => {
      cleanup()
      reject(
        new GitCommandError(
          redactSecrets(`Network error talking to ${ctx.config.host}: ${err.message}`, [ctx.token])
        )
      )
    })

    if (bodyStr !== undefined) {
      req.write(bodyStr)
    }
    req.end()
  })
}

async function performCliApiRequest<T>(
  ctx: ResolvedHostContext,
  opts: ApiRequestOptions & { graphql?: { query: string; variables?: Record<string, unknown> } }
): Promise<ApiResponse<T>> {
  const cliName = ctx.config.provider === 'gitlab' ? 'glab' : 'gh'
  const resolved = await resolveCommandForSpawn(cliName)
  if (!resolved) {
    throw new GitCommandError(`CLI "${cliName}" was not found in PATH.`)
  }

  const method = opts.method ?? (opts.graphql ? 'POST' : 'GET')
  let args: string[] = []
  let stdinPayload: string | undefined

  if (ctx.config.provider === 'github') {
    args = ['api', '--hostname', normalizeHostKey(ctx.config.host)]
    if (opts.graphql) {
      args.push('graphql', '--input', '-')
      stdinPayload = JSON.stringify({
        query: opts.graphql.query,
        variables: opts.graphql.variables ?? {}
      })
    } else {
      const endpoint = appendQuery(opts.path.replace(/^\/+/, ''), opts.query)
      args.push('-X', method, endpoint)
      if (opts.body !== undefined) {
        args.push('--input', '-')
        stdinPayload = JSON.stringify(opts.body)
      }
    }
  } else {
    const endpoint = appendQuery(opts.path.replace(/^\/+/, ''), opts.query)
    args = ['api', '--hostname', normalizeHostKey(ctx.config.host), '-X', method, endpoint]
    if (opts.body !== undefined) {
      args.push('--header', 'Content-Type: application/json', '--input', '-')
      stdinPayload = JSON.stringify(opts.body)
    }
  }

  const proc = await execProcess(resolved, args, {
    cwd: os.tmpdir(),
    stdin: stdinPayload,
    timeoutMs: opts.timeoutMs ?? 25_000,
    signal: opts.signal,
    env: ctx.config.provider === 'gitlab' ? { GITLAB_HOST: normalizeHostKey(ctx.config.host) } : undefined
  })

  if (proc.exitCode !== 0) {
    const rawErr = proc.stderr.trim() || proc.stdout.trim() || `${cliName} api exited with code ${proc.exitCode}`
    const cleanErr = redactSecrets(rawErr, [ctx.token])
    const err = new GitCommandError(cleanErr)
    if (/\b409\b|conflict|head branch was modified/i.test(cleanErr)) {
      err.code = 'conflict'
    }
    throw err
  }

  let data: unknown = null
  if (proc.stdout.trim()) {
    try {
      data = JSON.parse(proc.stdout)
    } catch {
      data = proc.stdout
    }
  }
  return { status: 200, data: data as T, etag: null, notModified: false }
}

async function apiRequest<T>(
  ctx: ResolvedHostContext,
  opts: ApiRequestOptions
): Promise<ApiResponse<T>> {
  if (ctx.effectiveMode === 'none') {
    throw new GitCommandError(
      `Authentication is not configured for ${ctx.config.host}. Open Host Auth settings to authenticate with ${ctx.config.provider === 'gitlab' ? 'glab' : 'gh'} CLI or a Personal Access Token.`
    )
  }
  if (ctx.effectiveMode === 'cli') {
    return performCliApiRequest<T>(ctx, opts)
  }
  return performHttpJsonRequest<T>(ctx, opts)
}

export function resolveGitHubGraphqlUrl(ctx: ResolvedHostContext): string {
  const configured = ctx.config.apiBaseUrl?.trim()
  if (configured) {
    const trimmed = configured.replace(/\/+$/, '')
    if (/\/graphql$/i.test(trimmed)) return trimmed
    if (/\/api\/v3$/i.test(trimmed)) return `${trimmed.slice(0, -3)}/graphql`
    return `${trimmed}/graphql`
  }
  const cleanHost = normalizeHostKey(ctx.config.host)
  return cleanHost === 'github.com'
    ? 'https://api.github.com/graphql'
    : `https://${cleanHost}/api/graphql`
}

async function githubGraphql<T>(
  ctx: ResolvedHostContext,
  query: string,
  variables?: Record<string, unknown>,
  signal?: AbortSignal
): Promise<T> {
  if (ctx.effectiveMode === 'none') {
    throw new GitCommandError(`Authentication is not configured for ${ctx.config.host}.`)
  }
  let res: ApiResponse<unknown>
  if (ctx.effectiveMode === 'cli') {
    res = await performCliApiRequest(ctx, { path: 'graphql', graphql: { query, variables }, signal })
  } else {
    const gqlUrl = resolveGitHubGraphqlUrl(ctx)
    res = await performHttpJsonRequest(ctx, {
      method: 'POST',
      path: 'graphql',
      fullUrl: gqlUrl,
      body: { query, variables },
      signal
    })
  }
  const payload = res.data as { data?: T; errors?: { message?: string }[] } | null
  if (payload?.errors && payload.errors.length > 0) {
    throw new GitCommandError(
      payload.errors.map((e) => e.message || 'GraphQL error').join('; ')
    )
  }
  if (payload && typeof payload === 'object' && 'data' in payload && payload.data !== undefined) {
    return payload.data
  }
  return (payload ?? {}) as T
}

function extractApiErrorMessage(parsed: unknown, rawText: string): string {
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as { message?: unknown; error?: unknown; errors?: unknown }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      if (Array.isArray(obj.errors) && obj.errors.length > 0) {
        const extra = obj.errors
          .map((e) => (typeof e === 'string' ? e : (e as { message?: string })?.message || ''))
          .filter(Boolean)
          .join('; ')
        return extra ? `${obj.message} (${extra})` : obj.message
      }
      return obj.message
    }
    if (Array.isArray(obj.message)) {
      return obj.message.map(String).join('; ')
    }
    if (typeof obj.error === 'string' && obj.error.trim()) return obj.error
  }
  const trimmed = rawText.trim()
  return trimmed ? trimmed.slice(0, 260) : 'Request failed'
}

export async function testHostConnection(
  ctx: ResolvedHostContext,
  signal?: AbortSignal
): Promise<{ ok: boolean; user: string | null; mode: 'cli' | 'pat' | 'none'; message: string }> {
  if (ctx.effectiveMode === 'none') {
    return {
      ok: false,
      user: null,
      mode: 'none',
      message: `No CLI login or PAT configured for ${ctx.config.host}.`
    }
  }
  try {
    if (ctx.config.provider === 'gitlab') {
      const res = await apiRequest<{ username?: string; name?: string }>(ctx, {
        path: '/user',
        signal,
        timeoutMs: 12_000
      })
      const user = res.data?.username || res.data?.name || ctx.effectiveUser
      return {
        ok: true,
        user: user || null,
        mode: ctx.effectiveMode,
        message: `Connected to ${ctx.config.host} as ${user || 'authenticated user'} (${ctx.effectiveMode}).`
      }
    }
    const res = await apiRequest<{ login?: string; name?: string }>(ctx, {
      path: '/user',
      signal,
      timeoutMs: 12_000
    })
    const user = res.data?.login || res.data?.name || ctx.effectiveUser
    return {
      ok: true,
      user: user || null,
      mode: ctx.effectiveMode,
      message: `Connected to ${ctx.config.host} as ${user || 'authenticated user'} (${ctx.effectiveMode}).`
    }
  } catch (err) {
    return {
      ok: false,
      user: null,
      mode: ctx.effectiveMode,
      message: err instanceof Error ? err.message : String(err)
    }
  }
}

async function resolveCurrentUsername(
  ctx: ResolvedHostContext,
  signal?: AbortSignal
): Promise<string | null> {
  if (ctx.effectiveUser) return ctx.effectiveUser
  if (ctx.effectiveMode === 'none') return null
  try {
    const res = await apiRequest<{ username?: string; login?: string }>(ctx, {
      path: '/user',
      signal,
      timeoutMs: 10_000
    })
    return res.data?.username || res.data?.login || null
  } catch {
    return null
  }
}

function normalizeGitLabMrSummary(
  raw: Record<string, unknown>,
  host: string,
  repoSlug: string,
  currentUser: string | null
): MrSummary {
  const iid = Number(raw.iid ?? 0)
  const stateRaw = String(raw.state || 'opened').toLowerCase()
  const state: MrSummary['state'] =
    stateRaw === 'merged' ? 'merged' : stateRaw === 'closed' ? 'closed' : 'open'
  const authorObj = (raw.author ?? {}) as { username?: string }
  const assigneesArr = Array.isArray(raw.assignees) ? raw.assignees : []
  const reviewersArr = Array.isArray(raw.reviewers) ? raw.reviewers : []
  const milestoneObj = raw.milestone as { title?: string } | null | undefined
  const labelsArr = Array.isArray(raw.labels) ? raw.labels.map(String) : []
  const headPipeline = raw.head_pipeline as { status?: string } | null | undefined
  const pipeline = (raw.pipeline ?? headPipeline) as { status?: string } | null | undefined
  const diffRefs = raw.diff_refs as { head_sha?: string } | null | undefined
  const detailedStatus = String(raw.detailed_merge_status || raw.merge_status || '')
  const hasConflicts = Boolean(raw.has_conflicts) || detailedStatus === 'conflict'
  const sourceProjectId = raw.source_project_id
  const targetProjectId = raw.target_project_id
  const isCrossFork =
    sourceProjectId !== undefined &&
    targetProjectId !== undefined &&
    sourceProjectId !== targetProjectId

  return {
    id: String(raw.id ?? iid),
    number: iid,
    displayId: `!${iid}`,
    provider: 'gitlab',
    host,
    repoSlug,
    title: String(raw.title || ''),
    state,
    draft: Boolean(raw.draft || raw.work_in_progress),
    sourceBranch: String(raw.source_branch || ''),
    targetBranch: String(raw.target_branch || ''),
    sourceRepoSlug: null,
    isCrossFork,
    author: authorObj.username || '',
    assignees: assigneesArr
      .map((a) => String((a as { username?: string })?.username || ''))
      .filter(Boolean),
    reviewers: reviewersArr
      .map((r) => String((r as { username?: string })?.username || ''))
      .filter(Boolean),
    milestone: milestoneObj?.title ? String(milestoneObj.title) : null,
    labels: labelsArr,
    webUrl: String(raw.web_url || ''),
    createdAt: String(raw.created_at || ''),
    updatedAt: String(raw.updated_at || ''),
    ciStatus: mapGitLabCiStatus(pipeline?.status),
    approvalsCount: 0,
    approvalsRequired: 0,
    approvedByMe: false,
    unresolvedCount:
      typeof raw.unresolved_discussions_count === 'number'
        ? raw.unresolved_discussions_count
        : Number(raw.user_notes_count ?? 0) > 0 && raw.blocking_discussions_resolved === false
          ? 1
          : 0,
    hasConflicts,
    mergeable:
      state === 'open' &&
      !hasConflicts &&
      !Boolean(raw.draft || raw.work_in_progress) &&
      (detailedStatus === 'mergeable' || (!detailedStatus && raw.merge_status === 'can_be_merged')),
    mergeStatusText: detailedStatus || String(raw.merge_status || (hasConflicts ? 'conflict' : 'checking')),
    headSha: String(raw.sha || diffRefs?.head_sha || '')
  }
}

function normalizeGitHubPrSummary(
  raw: Record<string, unknown>,
  host: string,
  repoSlug: string
): MrSummary {
  const num = Number(raw.number ?? 0)
  const merged = Boolean(raw.merged_at || raw.merged)
  const stateRaw = String(raw.state || 'open').toLowerCase()
  const state: MrSummary['state'] = merged ? 'merged' : stateRaw === 'closed' ? 'closed' : 'open'
  const userObj = (raw.user ?? {}) as { login?: string }
  const headObj = (raw.head ?? {}) as { ref?: string; sha?: string; repo?: { full_name?: string } | null }
  const baseObj = (raw.base ?? {}) as { ref?: string; repo?: { full_name?: string } | null }
  const assigneesArr = Array.isArray(raw.assignees) ? raw.assignees : []
  const reviewersArr = Array.isArray(raw.requested_reviewers) ? raw.requested_reviewers : []
  const milestoneObj = raw.milestone as { title?: string } | null | undefined
  const labelsArr = Array.isArray(raw.labels)
    ? raw.labels.map((l) => (typeof l === 'string' ? l : String((l as { name?: string })?.name || ''))).filter(Boolean)
    : []
  const sourceSlug = headObj.repo?.full_name || null
  const targetSlug = baseObj.repo?.full_name || repoSlug
  // If head.repo is missing/deleted, treat as cross-fork so merge never deletes a same-named base branch
  const isCrossFork = !sourceSlug || sourceSlug.toLowerCase() !== targetSlug.toLowerCase()
  const mergeableState = String(raw.mergeable_state || '').toLowerCase()
  const hasConflicts = raw.mergeable === false || mergeableState === 'dirty'
  const confirmedMergeable =
    state === 'open' &&
    !Boolean(raw.draft) &&
    raw.mergeable === true &&
    (mergeableState === 'clean' || mergeableState === 'has_hooks' || mergeableState === 'unstable' || mergeableState === '')

  return {
    id: String(raw.id ?? num),
    number: num,
    displayId: `#${num}`,
    provider: 'github',
    host,
    repoSlug,
    title: String(raw.title || ''),
    state,
    draft: Boolean(raw.draft),
    sourceBranch: String(headObj.ref || ''),
    targetBranch: String(baseObj.ref || ''),
    sourceRepoSlug: sourceSlug,
    isCrossFork,
    author: userObj.login || '',
    assignees: assigneesArr
      .map((a) => String((a as { login?: string })?.login || ''))
      .filter(Boolean),
    reviewers: reviewersArr
      .map((r) => String((r as { login?: string })?.login || ''))
      .filter(Boolean),
    milestone: milestoneObj?.title ? String(milestoneObj.title) : null,
    labels: labelsArr,
    webUrl: String(raw.html_url || ''),
    createdAt: String(raw.created_at || ''),
    updatedAt: String(raw.updated_at || ''),
    ciStatus: 'none',
    approvalsCount: 0,
    approvalsRequired: 0,
    approvedByMe: false,
    unresolvedCount: 0,
    hasConflicts,
    mergeable: confirmedMergeable,
    mergeStatusText: mergeableState || (hasConflicts ? 'dirty' : raw.mergeable === true ? 'clean' : 'unknown'),
    headSha: String(headObj.sha || '')
  }
}

async function fetchPaginatedArray(
  ctx: ResolvedHostContext,
  opts: Omit<ApiRequestOptions, 'query'> & {
    query?: Record<string, string | number | boolean | undefined | null>
    maxPages?: number
    perPage?: number
  }
): Promise<Record<string, unknown>[]> {
  const maxPages = opts.maxPages ?? 3
  const perPage = opts.perPage ?? 50
  const all: Record<string, unknown>[] = []
  for (let page = 1; page <= maxPages; page++) {
    const res = await apiRequest<Record<string, unknown>[]>(ctx, {
      ...opts,
      query: { ...(opts.query ?? {}), per_page: perPage, page }
    })
    const batch = Array.isArray(res.data) ? res.data : []
    all.push(...batch)
    if (batch.length < perPage) break
  }
  return all
}

export async function listMergeRequests(
  ctx: ResolvedHostContext,
  params: {
    remoteName: string
    repoSlug: string
    state?: MrStateFilter
    scope?: MrScopeFilter
    assignee?: string
    milestone?: string
    search?: string
    signal?: AbortSignal
  }
): Promise<MrListResult> {
  const stateFilter = params.state ?? 'open'
  const scopeFilter = params.scope ?? 'all'
  const currentUser = await resolveCurrentUsername(ctx, params.signal)

  if (
    (scopeFilter === 'review_requested' ||
      (ctx.config.provider === 'github' &&
        (scopeFilter === 'assigned_to_me' || scopeFilter === 'created_by_me'))) &&
    !currentUser
  ) {
    throw new GitCommandError(
      `Could not determine the authenticated username on ${ctx.config.host} to apply the "${scopeFilter}" filter. Check Host Auth settings.`
    )
  }

  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    const glState =
      stateFilter === 'open'
        ? 'opened'
        : stateFilter === 'merged'
          ? 'merged'
          : stateFilter === 'closed'
            ? 'closed'
            : 'all'

    const query: Record<string, string | number | undefined> = {
      state: glState,
      order_by: 'updated_at',
      sort: 'desc',
      search: params.search?.trim() || undefined,
      assignee_username: params.assignee?.trim() || undefined,
      milestone: params.milestone?.trim() || undefined
    }
    if (scopeFilter === 'assigned_to_me') query.scope = 'assigned_to_me'
    else if (scopeFilter === 'created_by_me') query.scope = 'created_by_me'
    else if (scopeFilter === 'review_requested' && currentUser) {
      query.reviewer_username = currentUser
    }

    const rows = await fetchPaginatedArray(ctx, {
      path: `/projects/${projectId}/merge_requests`,
      query,
      perPage: 50,
      maxPages: 3,
      signal: params.signal
    })
    const items = rows.map((r) => normalizeGitLabMrSummary(r, ctx.config.host, params.repoSlug, currentUser))

    const assignees = Array.from(new Set(items.flatMap((i) => i.assignees))).sort()
    const milestones = Array.from(new Set(items.map((i) => i.milestone).filter((m): m is string => Boolean(m)))).sort()

    return {
      provider: 'gitlab',
      host: ctx.config.host,
      remoteName: params.remoteName,
      repoSlug: params.repoSlug,
      authMode: ctx.effectiveMode,
      currentUser,
      items,
      assignees,
      milestones
    }
  }

  // GitHub
  const ghState = stateFilter === 'open' ? 'open' : stateFilter === 'all' ? 'all' : 'closed'
  const rows = await fetchPaginatedArray(ctx, {
    path: `/repos/${params.repoSlug}/pulls`,
    query: { state: ghState, sort: 'updated', direction: 'desc' },
    perPage: 50,
    maxPages: 3,
    signal: params.signal
  })
  let items = rows.map((r) => normalizeGitHubPrSummary(r, ctx.config.host, params.repoSlug))

  if (stateFilter === 'merged') {
    items = items.filter((i) => i.state === 'merged')
  } else if (stateFilter === 'closed') {
    items = items.filter((i) => i.state === 'closed')
  }

  const allAssignees = Array.from(new Set(items.flatMap((i) => i.assignees))).sort()
  const allMilestones = Array.from(
    new Set(items.map((i) => i.milestone).filter((m): m is string => Boolean(m)))
  ).sort()

  if (scopeFilter === 'assigned_to_me' && currentUser) {
    items = items.filter((i) => i.assignees.some((a) => a.toLowerCase() === currentUser.toLowerCase()))
  } else if (scopeFilter === 'created_by_me' && currentUser) {
    items = items.filter((i) => i.author.toLowerCase() === currentUser.toLowerCase())
  } else if (scopeFilter === 'review_requested' && currentUser) {
    items = items.filter((i) => i.reviewers.some((r) => r.toLowerCase() === currentUser.toLowerCase()))
  }

  if (params.assignee?.trim()) {
    const target = params.assignee.trim().toLowerCase()
    items = items.filter((i) => i.assignees.some((a) => a.toLowerCase() === target))
  }
  if (params.milestone?.trim()) {
    const target = params.milestone.trim().toLowerCase()
    items = items.filter((i) => (i.milestone || '').toLowerCase() === target)
  }
  if (params.search?.trim()) {
    const q = params.search.trim().toLowerCase()
    items = items.filter(
      (i) =>
        i.title.toLowerCase().includes(q) ||
        i.displayId.toLowerCase().includes(q) ||
        i.sourceBranch.toLowerCase().includes(q) ||
        i.author.toLowerCase().includes(q)
    )
  }

  return {
    provider: 'github',
    host: ctx.config.host,
    remoteName: params.remoteName,
    repoSlug: params.repoSlug,
    authMode: ctx.effectiveMode,
    currentUser,
    items,
    assignees: allAssignees,
    milestones: allMilestones
  }
}

export async function getMergeRequestDetail(
  ctx: ResolvedHostContext,
  params: { repoSlug: string; number: number; signal?: AbortSignal }
): Promise<MrDetail> {
  const currentUser = await resolveCurrentUsername(ctx, params.signal)

  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    const iid = params.number

    const [mrRes, approvalsRes, discussionsRes, diffsRes, commitsRes] = await Promise.all([
      apiRequest<Record<string, unknown>>(ctx, {
        path: `/projects/${projectId}/merge_requests/${iid}`,
        signal: params.signal
      }),
      apiRequest<Record<string, unknown>>(ctx, {
        path: `/projects/${projectId}/merge_requests/${iid}/approvals`,
        signal: params.signal
      }).catch(() => ({ data: {} as Record<string, unknown> })),
      apiRequest<Record<string, unknown>[]>(ctx, {
        path: `/projects/${projectId}/merge_requests/${iid}/discussions`,
        query: { per_page: 100 },
        signal: params.signal
      }).catch(() => ({ data: [] as Record<string, unknown>[] })),
      apiRequest<Record<string, unknown>[]>(ctx, {
        path: `/projects/${projectId}/merge_requests/${iid}/diffs`,
        query: { per_page: 100 },
        signal: params.signal
      }).catch(async () => {
        const ch = await apiRequest<{ changes?: Record<string, unknown>[] }>(ctx, {
          path: `/projects/${projectId}/merge_requests/${iid}/changes`,
          signal: params.signal
        }).catch(() => ({ data: { changes: [] } }))
        return { data: Array.isArray(ch.data?.changes) ? ch.data.changes : [] }
      }),
      apiRequest<Record<string, unknown>[]>(ctx, {
        path: `/projects/${projectId}/merge_requests/${iid}/commits`,
        query: { per_page: 50 },
        signal: params.signal
      }).catch(() => ({ data: [] as Record<string, unknown>[] }))
    ])

    const rawMr = mrRes.data || {}
    const base = normalizeGitLabMrSummary(rawMr, ctx.config.host, params.repoSlug, currentUser)
    const diffRefs = (rawMr.diff_refs ?? {}) as {
      base_sha?: string
      start_sha?: string
      head_sha?: string
    }

    // Approvals
    const apprData = approvalsRes.data || {}
    const approvedByArr = Array.isArray(apprData.approved_by) ? apprData.approved_by : []
    const approvedUsers = new Set<string>()
    const reviewerMap = new Map<string, MrReviewerStatus>()
    for (const r of Array.isArray(rawMr.reviewers) ? rawMr.reviewers : []) {
      const u = r as { username?: string; name?: string }
      if (!u.username) continue
      reviewerMap.set(u.username, {
        username: u.username,
        name: u.name || u.username,
        state: 'pending',
        isMe: Boolean(currentUser && u.username.toLowerCase() === currentUser.toLowerCase())
      })
    }
    for (const item of approvedByArr) {
      const u = (item as { user?: { username?: string; name?: string } })?.user
      if (!u?.username) continue
      approvedUsers.add(u.username.toLowerCase())
      reviewerMap.set(u.username, {
        username: u.username,
        name: u.name || u.username,
        state: 'approved',
        isMe: Boolean(currentUser && u.username.toLowerCase() === currentUser.toLowerCase())
      })
    }

    const approvedByMe = Boolean(currentUser && approvedUsers.has(currentUser.toLowerCase()))
    const approvalsCount = approvedUsers.size
    const approvalsLeft = Number(apprData.approvals_left ?? 0)
    const approvalsRequired =
      typeof apprData.approvals_required === 'number'
        ? apprData.approvals_required
        : approvalsCount + Math.max(0, approvalsLeft)

    // Discussions
    const discussions: MrDiscussionThread[] = []
    for (const d of Array.isArray(discussionsRes.data) ? discussionsRes.data : []) {
      const notesRaw = Array.isArray(d.notes) ? d.notes : []
      const comments: MrCommentItem[] = []
      let firstNote: Record<string, unknown> | null = null
      for (const n of notesRaw) {
        const note = n as Record<string, unknown>
        if (note.system) continue
        if (!firstNote) firstNote = note
        const author = (note.author ?? {}) as { username?: string }
        comments.push({
          id: String(note.id ?? ''),
          author: author.username || 'user',
          body: String(note.body || ''),
          createdAt: String(note.created_at || ''),
          isSystem: false
        })
      }
      if (comments.length === 0 || !firstNote) continue
      const pos = firstNote.position as {
        new_path?: string
        old_path?: string
        new_line?: number | null
        old_line?: number | null
      } | null
      const resolvable = Boolean(firstNote.resolvable)
      const resolved = Boolean(firstNote.resolved)
      discussions.push({
        id: String(d.id ?? ''),
        resolvable,
        resolved,
        isInline: Boolean(pos && (pos.new_path || pos.old_path)),
        filePath: pos?.new_path || pos?.old_path || null,
        oldPath: pos?.old_path || null,
        oldLine: typeof pos?.old_line === 'number' ? pos.old_line : null,
        newLine: typeof pos?.new_line === 'number' ? pos.new_line : null,
        comments
      })
    }

    const unresolvedCount = discussions.filter((d) => d.resolvable && !d.resolved).length

    // Diff files
    const files: MrDiffFile[] = []
    for (const f of Array.isArray(diffsRes.data) ? diffsRes.data : []) {
      const newPath = String(f.new_path || f.old_path || '')
      const oldPath = String(f.old_path || newPath)
      const status: MrDiffFile['status'] = f.new_file
        ? 'A'
        : f.deleted_file
          ? 'D'
          : f.renamed_file
            ? 'R'
            : 'M'
      const parsed = parseUnifiedDiff(String(f.diff || ''))
      files.push({
        path: newPath,
        oldPath,
        status,
        additions: parsed.additions,
        deletions: parsed.deletions,
        binary: parsed.binary || Boolean(f.generated_file && parsed.lines.length === 0),
        truncated: parsed.truncated || Boolean(f.too_large || f.collapsed),
        lines: parsed.lines
      })
    }

    // Commits
    const commits: MrCommitItem[] = (Array.isArray(commitsRes.data) ? commitsRes.data : []).map((c) => ({
      sha: String(c.id || ''),
      shortSha: String(c.short_id || String(c.id || '').slice(0, 7)),
      subject: String(c.title || ''),
      author: String(c.author_name || ''),
      createdAt: String(c.created_at || '')
    }))

    // CI checks
    const ciChecks: MrCiCheckItem[] = []
    const headPipeline = rawMr.head_pipeline as { id?: number; status?: string; web_url?: string } | null
    if (headPipeline?.status) {
      ciChecks.push({
        name: `Pipeline #${headPipeline.id ?? ''}`.trim(),
        status: mapGitLabCiStatus(headPipeline.status),
        webUrl: headPipeline.web_url ? String(headPipeline.web_url) : null
      })
    }

    return {
      ...base,
      description: String(rawMr.description || ''),
      baseSha: diffRefs.base_sha || null,
      startSha: diffRefs.start_sha || null,
      headSha: diffRefs.head_sha || base.headSha,
      currentUser,
      canApprove: base.state === 'open',
      approvalsCount,
      approvalsRequired,
      approvedByMe,
      unresolvedCount,
      reviewerStatuses: Array.from(reviewerMap.values()),
      ciChecks,
      discussions,
      files,
      commits
    }
  }

  // GitHub
  const num = params.number
  const [prRes, filesRes, commitsRes, reviewsRes, issueCommentsRes] = await Promise.all([
    apiRequest<Record<string, unknown>>(ctx, {
      path: `/repos/${params.repoSlug}/pulls/${num}`,
      signal: params.signal
    }),
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/pulls/${num}/files`,
      query: { per_page: 100 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] })),
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/pulls/${num}/commits`,
      query: { per_page: 50 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] })),
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/pulls/${num}/reviews`,
      query: { per_page: 100 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] })),
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/issues/${num}/comments`,
      query: { per_page: 100 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] }))
  ])

  const rawPr = prRes.data || {}
  const base = normalizeGitHubPrSummary(rawPr, ctx.config.host, params.repoSlug)
  const baseObj = (rawPr.base ?? {}) as { sha?: string }
  const headSha = base.headSha

  // CI check-runs + legacy commit statuses + GraphQL reviewThreads in parallel
  const [owner, repoName] = params.repoSlug.split('/')
  const [checksRes, commitStatusRes, threadsData] = await Promise.all([
    headSha
      ? apiRequest<{ check_runs?: Record<string, unknown>[] }>(ctx, {
          path: `/repos/${params.repoSlug}/commits/${headSha}/check-runs`,
          query: { per_page: 50 },
          signal: params.signal
        }).catch(() => ({ data: { check_runs: [] } }))
      : Promise.resolve({ data: { check_runs: [] } }),
    headSha
      ? apiRequest<{ statuses?: Record<string, unknown>[] }>(ctx, {
          path: `/repos/${params.repoSlug}/commits/${headSha}/status`,
          signal: params.signal
        }).catch(() => ({ data: { statuses: [] } }))
      : Promise.resolve({ data: { statuses: [] } }),
    owner && repoName
      ? githubGraphql<{
          repository?: {
            pullRequest?: {
              reviewThreads?: {
                nodes?: {
                  id: string
                  isResolved: boolean
                  path: string
                  line: number | null
                  originalLine: number | null
                  diffSide: string | null
                  comments?: {
                    nodes?: {
                      databaseId: number
                      body: string
                      createdAt: string
                      author?: { login?: string } | null
                    }[]
                  }
                }[]
              }
            }
          }
        }>(
          ctx,
          `query($owner:String!, $name:String!, $number:Int!) {
            repository(owner:$owner, name:$name) {
              pullRequest(number:$number) {
                reviewThreads(first: 80) {
                  nodes {
                    id
                    isResolved
                    path
                    line
                    originalLine
                    diffSide
                    comments(first: 30) {
                      nodes {
                        databaseId
                        body
                        createdAt
                        author { login }
                      }
                    }
                  }
                }
              }
            }
          }`,
          { owner, name: repoName, number: num },
          params.signal
        ).catch(() => ({}))
      : Promise.resolve({})
  ])

  const ciChecks: MrCiCheckItem[] = (Array.isArray(checksRes.data?.check_runs) ? checksRes.data.check_runs : []).map(
    (cr) => ({
      name: String(cr.name || 'check'),
      status: mapGitHubCheckStatus(cr.status, cr.conclusion),
      webUrl: cr.html_url ? String(cr.html_url) : null
    })
  )
  for (const st of Array.isArray(commitStatusRes.data?.statuses) ? commitStatusRes.data.statuses : []) {
    const rawState = String(st.state || '').toLowerCase()
    const mapped: MrCiStatus =
      rawState === 'success'
        ? 'passed'
        : rawState === 'failure' || rawState === 'error'
          ? 'failed'
          : rawState === 'pending'
            ? 'pending'
            : 'none'
    ciChecks.push({
      name: String(st.context || 'status'),
      status: mapped,
      webUrl: st.target_url ? String(st.target_url) : null
    })
  }
  const ciStatus = aggregateCiStatuses(ciChecks.map((c) => c.status))

  // Reviewer states (latest decisive review per user, including DISMISSED)
  const reviewerMap = new Map<string, MrReviewerStatus>()
  for (const r of Array.isArray(rawPr.requested_reviewers) ? rawPr.requested_reviewers : []) {
    const u = r as { login?: string }
    if (!u.login) continue
    reviewerMap.set(u.login, {
      username: u.login,
      name: u.login,
      state: 'pending',
      isMe: Boolean(currentUser && u.login.toLowerCase() === currentUser.toLowerCase())
    })
  }
  for (const rev of Array.isArray(reviewsRes.data) ? reviewsRes.data : []) {
    const u = (rev.user ?? {}) as { login?: string }
    const st = String(rev.state || '').toUpperCase()
    if (!u.login) continue
    if (st === 'APPROVED' || st === 'CHANGES_REQUESTED' || st === 'DISMISSED') {
      reviewerMap.set(u.login, {
        username: u.login,
        name: u.login,
        state: st === 'APPROVED' ? 'approved' : st === 'CHANGES_REQUESTED' ? 'changes_requested' : 'pending',
        isMe: Boolean(currentUser && u.login.toLowerCase() === currentUser.toLowerCase())
      })
    }
  }
  const reviewerStatuses = Array.from(reviewerMap.values())
  const approvalsCount = reviewerStatuses.filter((r) => r.state === 'approved').length
  const approvedByMe = reviewerStatuses.some((r) => r.isMe && r.state === 'approved')

  // Discussions: issue comments + GraphQL reviewThreads
  const discussions: MrDiscussionThread[] = []
  for (const ic of Array.isArray(issueCommentsRes.data) ? issueCommentsRes.data : []) {
    const u = (ic.user ?? {}) as { login?: string }
    discussions.push({
      id: `issue:${String(ic.id ?? '')}`,
      resolvable: false,
      resolved: false,
      isInline: false,
      filePath: null,
      oldPath: null,
      oldLine: null,
      newLine: null,
      comments: [
        {
          id: String(ic.id ?? ''),
          author: u.login || 'user',
          body: String(ic.body || ''),
          createdAt: String(ic.created_at || ''),
          isSystem: false
        }
      ]
    })
  }

  const gqlThreads = threadsData?.repository?.pullRequest?.reviewThreads?.nodes ?? []
  for (const th of gqlThreads) {
    const nodes = th.comments?.nodes ?? []
    if (nodes.length === 0) continue
    const isLeft = th.diffSide === 'LEFT'
    const lineNum = th.line ?? th.originalLine ?? null
    discussions.push({
      id: th.id,
      resolvable: true,
      resolved: Boolean(th.isResolved),
      isInline: true,
      filePath: th.path || null,
      oldPath: th.path || null,
      oldLine: isLeft ? lineNum : null,
      newLine: isLeft ? null : lineNum,
      comments: nodes.map((c) => ({
        id: String(c.databaseId ?? ''),
        author: c.author?.login || 'user',
        body: c.body || '',
        createdAt: c.createdAt || '',
        isSystem: false
      }))
    })
  }

  const unresolvedCount = discussions.filter((d) => d.resolvable && !d.resolved).length

  // Files
  const files: MrDiffFile[] = (Array.isArray(filesRes.data) ? filesRes.data : []).map((f) => {
    const filename = String(f.filename || '')
    const oldPath = String(f.previous_filename || filename)
    const stRaw = String(f.status || 'modified')
    const status: MrDiffFile['status'] =
      stRaw === 'added' ? 'A' : stRaw === 'removed' ? 'D' : stRaw === 'renamed' ? 'R' : 'M'
    const parsed = parseUnifiedDiff(String(f.patch || ''))
    return {
      path: filename,
      oldPath,
      status,
      additions: Number(f.additions ?? parsed.additions),
      deletions: Number(f.deletions ?? parsed.deletions),
      binary: !f.patch && Number(f.changes ?? 0) > 0,
      truncated: parsed.truncated,
      lines: parsed.lines
    }
  })

  // Commits
  const commits: MrCommitItem[] = (Array.isArray(commitsRes.data) ? commitsRes.data : []).map((c) => {
    const commitObj = (c.commit ?? {}) as {
      message?: string
      author?: { name?: string; date?: string }
    }
    const sha = String(c.sha || '')
    const msg = String(commitObj.message || '').split(/\r?\n/)[0] || ''
    return {
      sha,
      shortSha: sha.slice(0, 7),
      subject: msg,
      author: String(commitObj.author?.name || ''),
      createdAt: String(commitObj.author?.date || '')
    }
  })

  const isSelfPr = Boolean(currentUser && base.author.toLowerCase() === currentUser.toLowerCase())

  return {
    ...base,
    description: String(rawPr.body || ''),
    baseSha: baseObj.sha || null,
    startSha: null,
    currentUser,
    canApprove: base.state === 'open' && !isSelfPr,
    ciStatus,
    approvalsCount,
    approvalsRequired: 1,
    approvedByMe,
    unresolvedCount,
    reviewerStatuses,
    ciChecks,
    discussions,
    files,
    commits
  }
}

export async function fetchHostingMeta(
  ctx: ResolvedHostContext,
  params: { repoSlug: string; signal?: AbortSignal }
): Promise<{
  members: MrPerson[]
  milestones: { id: string; title: string }[]
  labels: string[]
  currentUser: string | null
}> {
  if (ctx.effectiveMode === 'none') {
    return { members: [], milestones: [], labels: [], currentUser: null }
  }
  const currentUser = await resolveCurrentUsername(ctx, params.signal)

  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    const [membersRes, milestonesRes, labelsRes] = await Promise.all([
      apiRequest<Record<string, unknown>[]>(ctx, {
        path: `/projects/${projectId}/members/all`,
        query: { per_page: 50 },
        signal: params.signal
      }).catch(() => ({ data: [] as Record<string, unknown>[] })),
      apiRequest<Record<string, unknown>[]>(ctx, {
        path: `/projects/${projectId}/milestones`,
        query: { state: 'active', per_page: 50 },
        signal: params.signal
      }).catch(() => ({ data: [] as Record<string, unknown>[] })),
      apiRequest<Record<string, unknown>[]>(ctx, {
        path: `/projects/${projectId}/labels`,
        query: { per_page: 50 },
        signal: params.signal
      }).catch(() => ({ data: [] as Record<string, unknown>[] }))
    ])

    const seenMembers = new Set<string>()
    const members: MrPerson[] = []
    for (const m of Array.isArray(membersRes.data) ? membersRes.data : []) {
      const username = String(m.username || '')
      if (!username || seenMembers.has(username)) continue
      seenMembers.add(username)
      members.push({ id: String(m.id ?? username), username, name: String(m.name || username) })
    }
    const milestones = (Array.isArray(milestonesRes.data) ? milestonesRes.data : [])
      .map((m) => ({ id: String(m.id ?? ''), title: String(m.title || '') }))
      .filter((m) => m.title)
    const labels = (Array.isArray(labelsRes.data) ? labelsRes.data : [])
      .map((l) => String(l.name || ''))
      .filter(Boolean)

    return { members, milestones, labels, currentUser }
  }

  // GitHub
  const [collabsRes, milestonesRes, labelsRes] = await Promise.all([
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/collaborators`,
      query: { per_page: 50 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] })),
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/milestones`,
      query: { state: 'open', per_page: 50 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] })),
    apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/labels`,
      query: { per_page: 50 },
      signal: params.signal
    }).catch(() => ({ data: [] as Record<string, unknown>[] }))
  ])

  const members: MrPerson[] = (Array.isArray(collabsRes.data) ? collabsRes.data : [])
    .map((c) => {
      const login = String(c.login || '')
      return { id: String(c.id ?? login), username: login, name: login }
    })
    .filter((m) => m.username)
  const milestones = (Array.isArray(milestonesRes.data) ? milestonesRes.data : [])
    .map((m) => ({ id: String(m.number ?? ''), title: String(m.title || '') }))
    .filter((m) => m.title)
  const labels = (Array.isArray(labelsRes.data) ? labelsRes.data : [])
    .map((l) => String(l.name || ''))
    .filter(Boolean)

  return { members, milestones, labels, currentUser }
}

export async function createMergeRequest(
  ctx: ResolvedHostContext,
  params: { repoSlug: string; input: CreateMrInput; signal?: AbortSignal }
): Promise<MrSummary> {
  const { input } = params
  const currentUser = await resolveCurrentUsername(ctx, params.signal)

  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    const meta = await fetchHostingMeta(ctx, { repoSlug: params.repoSlug, signal: params.signal })
    const userIdByName = new Map(meta.members.map((m) => [m.username.toLowerCase(), Number(m.id)]))

    const title =
      input.draft && !/^draft:/i.test(input.title.trim())
        ? `Draft: ${input.title.trim()}`
        : input.title.trim()

    const body: Record<string, unknown> = {
      source_branch: input.sourceBranch,
      target_branch: input.targetBranch,
      title,
      description: input.description || '',
      squash: Boolean(input.squash),
      remove_source_branch: Boolean(input.deleteSourceBranch)
    }

    const reviewerIds = (input.reviewerUsernames ?? [])
      .map((u) => userIdByName.get(u.toLowerCase()))
      .filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
    if (reviewerIds.length > 0) body.reviewer_ids = reviewerIds

    const assigneeIds = (input.assigneeUsernames ?? [])
      .map((u) => userIdByName.get(u.toLowerCase()))
      .filter((id): id is number => typeof id === 'number' && Number.isFinite(id))
    if (assigneeIds.length > 0) body.assignee_ids = assigneeIds

    if (input.milestone) {
      const matched = meta.milestones.find(
        (m) => m.id === input.milestone || m.title === input.milestone
      )
      if (matched && Number.isFinite(Number(matched.id))) {
        body.milestone_id = Number(matched.id)
      }
    }
    if (input.labels && input.labels.length > 0) {
      body.labels = input.labels.join(',')
    }

    const res = await apiRequest<Record<string, unknown>>(ctx, {
      method: 'POST',
      path: `/projects/${projectId}/merge_requests`,
      body,
      signal: params.signal
    })
    return normalizeGitLabMrSummary(res.data, ctx.config.host, params.repoSlug, currentUser)
  }

  // GitHub
  const createRes = await apiRequest<Record<string, unknown>>(ctx, {
    method: 'POST',
    path: `/repos/${params.repoSlug}/pulls`,
    body: {
      title: input.title.trim(),
      body: input.description || '',
      head: input.sourceBranch,
      base: input.targetBranch,
      draft: Boolean(input.draft)
    },
    signal: params.signal
  })

  const pr = normalizeGitHubPrSummary(createRes.data, ctx.config.host, params.repoSlug)

  // Post-creation metadata (reviewers, assignees, labels, milestone)
  const metaErrors: string[] = []
  let updatedAnyMeta = false
  if (input.reviewerUsernames && input.reviewerUsernames.length > 0) {
    updatedAnyMeta = true
    try {
      await apiRequest(ctx, {
        method: 'POST',
        path: `/repos/${params.repoSlug}/pulls/${pr.number}/requested_reviewers`,
        body: { reviewers: input.reviewerUsernames },
        signal: params.signal
      })
    } catch (err) {
      metaErrors.push(`reviewers: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  const issuePatch: Record<string, unknown> = {}
  if (input.assigneeUsernames && input.assigneeUsernames.length > 0) {
    issuePatch.assignees = input.assigneeUsernames
  }
  if (input.labels && input.labels.length > 0) {
    issuePatch.labels = input.labels
  }
  if (input.milestone && Number.isFinite(Number(input.milestone))) {
    issuePatch.milestone = Number(input.milestone)
  }
  if (Object.keys(issuePatch).length > 0) {
    updatedAnyMeta = true
    try {
      await apiRequest(ctx, {
        method: 'PATCH',
        path: `/repos/${params.repoSlug}/issues/${pr.number}`,
        body: issuePatch,
        signal: params.signal
      })
    } catch (err) {
      metaErrors.push(`metadata: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  if (metaErrors.length > 0) {
    throw new GitCommandError(
      `Created Pull Request #${pr.number}, but applying metadata failed (${metaErrors.join('; ')}).`
    )
  }
  if (updatedAnyMeta) {
    const refreshed = await apiRequest<Record<string, unknown>>(ctx, {
      path: `/repos/${params.repoSlug}/pulls/${pr.number}`,
      signal: params.signal
    }).catch(() => null)
    if (refreshed?.data) {
      return normalizeGitHubPrSummary(refreshed.data, ctx.config.host, params.repoSlug)
    }
  }
  return pr
}

export async function postMergeRequestComment(
  ctx: ResolvedHostContext,
  params: {
    repoSlug: string
    number: number
    body: string
    discussionId?: string
    inline?: {
      filePath: string
      oldPath: string
      lineType: 'add' | 'del' | 'context'
      oldLine: number | null
      newLine: number | null
      headSha: string
      baseSha: string | null
      startSha: string | null
    }
    signal?: AbortSignal
  }
): Promise<void> {
  const cleanBody = params.body.trim()
  if (!cleanBody) {
    throw new GitCommandError('Comment body cannot be empty.')
  }

  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    if (params.discussionId) {
      await apiRequest(ctx, {
        method: 'POST',
        path: `/projects/${projectId}/merge_requests/${params.number}/discussions/${encodeURIComponent(params.discussionId)}/notes`,
        body: { body: cleanBody },
        signal: params.signal
      })
      return
    }
    if (params.inline) {
      const position = buildGitLabInlinePosition(params.inline)
      await apiRequest(ctx, {
        method: 'POST',
        path: `/projects/${projectId}/merge_requests/${params.number}/discussions`,
        body: { body: cleanBody, position },
        signal: params.signal
      })
      return
    }
    await apiRequest(ctx, {
      method: 'POST',
      path: `/projects/${projectId}/merge_requests/${params.number}/discussions`,
      body: { body: cleanBody },
      signal: params.signal
    })
    return
  }

  // GitHub
  if (params.discussionId && !params.discussionId.startsWith('issue:')) {
    await githubGraphql(
      ctx,
      `mutation($threadId:ID!, $body:String!) {
        addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$threadId, body:$body}) {
          comment { id }
        }
      }`,
      { threadId: params.discussionId, body: cleanBody },
      params.signal
    )
    return
  }
  if (params.inline) {
    const payload = buildGitHubInlinePayload({ ...params.inline, body: cleanBody })
    await apiRequest(ctx, {
      method: 'POST',
      path: `/repos/${params.repoSlug}/pulls/${params.number}/comments`,
      body: payload,
      signal: params.signal
    })
    return
  }
  await apiRequest(ctx, {
    method: 'POST',
    path: `/repos/${params.repoSlug}/issues/${params.number}/comments`,
    body: { body: cleanBody },
    signal: params.signal
  })
}

export async function resolveMergeRequestDiscussion(
  ctx: ResolvedHostContext,
  params: {
    repoSlug: string
    number: number
    discussionId: string
    resolved: boolean
    signal?: AbortSignal
  }
): Promise<void> {
  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    await apiRequest(ctx, {
      method: 'PUT',
      path: `/projects/${projectId}/merge_requests/${params.number}/discussions/${encodeURIComponent(params.discussionId)}`,
      body: { resolved: params.resolved },
      signal: params.signal
    })
    return
  }

  // GitHub GraphQL
  const mutation = params.resolved
    ? `mutation($threadId:ID!) { resolveReviewThread(input:{threadId:$threadId}) { thread { isResolved } } }`
    : `mutation($threadId:ID!) { unresolveReviewThread(input:{threadId:$threadId}) { thread { isResolved } } }`
  await githubGraphql(ctx, mutation, { threadId: params.discussionId }, params.signal)
}

export async function approveMergeRequest(
  ctx: ResolvedHostContext,
  params: { repoSlug: string; number: number; revoke?: boolean; signal?: AbortSignal }
): Promise<string> {
  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    const action = params.revoke ? 'unapprove' : 'approve'
    await apiRequest(ctx, {
      method: 'POST',
      path: `/projects/${projectId}/merge_requests/${params.number}/${action}`,
      signal: params.signal
    })
    return params.revoke ? 'Revoked approval on Merge Request.' : 'Approved Merge Request.'
  }

  if (params.revoke) {
    const currentUser = await resolveCurrentUsername(ctx, params.signal)
    const reviewsRes = await apiRequest<Record<string, unknown>[]>(ctx, {
      path: `/repos/${params.repoSlug}/pulls/${params.number}/reviews`,
      signal: params.signal
    })
    const myDecisiveReviews = (Array.isArray(reviewsRes.data) ? reviewsRes.data : []).filter((r) => {
      const st = String(r.state || '').toUpperCase()
      return (
        (st === 'APPROVED' || st === 'CHANGES_REQUESTED' || st === 'DISMISSED') &&
        currentUser &&
        String((r.user as { login?: string })?.login || '').toLowerCase() === currentUser.toLowerCase()
      )
    })
    const latestReview = myDecisiveReviews[myDecisiveReviews.length - 1]
    if (!latestReview?.id || String(latestReview.state || '').toUpperCase() !== 'APPROVED') {
      throw new GitCommandError('No active approval review found to dismiss.')
    }
    await apiRequest(ctx, {
      method: 'PUT',
      path: `/repos/${params.repoSlug}/pulls/${params.number}/reviews/${latestReview.id}/dismissals`,
      body: { message: 'Approval revoked from Multi SCM' },
      signal: params.signal
    })
    return 'Dismissed Pull Request approval.'
  }

  try {
    await apiRequest(ctx, {
      method: 'POST',
      path: `/repos/${params.repoSlug}/pulls/${params.number}/reviews`,
      body: { event: 'APPROVE' },
      signal: params.signal
    })
    return 'Approved Pull Request.'
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/422|own pull request|approve your own/i.test(msg)) {
      throw new GitCommandError('GitHub does not allow approving your own Pull Request.')
    }
    throw err
  }
}

export async function requestChangesMergeRequest(
  ctx: ResolvedHostContext,
  params: { repoSlug: string; number: number; body: string; signal?: AbortSignal }
): Promise<string> {
  const cleanBody = params.body.trim()
  if (!cleanBody) {
    throw new GitCommandError('Please provide feedback explaining the requested changes.')
  }

  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    await apiRequest(ctx, {
      method: 'POST',
      path: `/projects/${projectId}/merge_requests/${params.number}/discussions`,
      body: { body: `[Changes Requested]\n\n${cleanBody}` },
      signal: params.signal
    })
    return 'Posted unresolved change-request discussion on GitLab Merge Request.'
  }

  try {
    await apiRequest(ctx, {
      method: 'POST',
      path: `/repos/${params.repoSlug}/pulls/${params.number}/reviews`,
      body: { event: 'REQUEST_CHANGES', body: cleanBody },
      signal: params.signal
    })
    return 'Submitted Request Changes review on GitHub Pull Request.'
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/422|own pull request/i.test(msg)) {
      throw new GitCommandError('GitHub does not allow requesting changes on your own Pull Request.')
    }
    throw err
  }
}

export async function mergeMergeRequest(
  ctx: ResolvedHostContext,
  params: {
    repoSlug: string
    number: number
    strategy: MergeStrategy
    deleteSourceBranch: boolean
    expectedHeadSha: string
    sourceBranch?: string
    isCrossFork?: boolean
    signal?: AbortSignal
  }
): Promise<string> {
  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    const body: Record<string, unknown> = {
      squash: params.strategy === 'squash',
      should_remove_source_branch: params.deleteSourceBranch
    }
    if (params.expectedHeadSha) body.sha = params.expectedHeadSha
    try {
      await apiRequest(ctx, {
        method: 'PUT',
        path: `/projects/${projectId}/merge_requests/${params.number}/merge`,
        body,
        signal: params.signal
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/409|sha does not match|head/i.test(msg)) {
        throw new GitCommandError(
          'Merge aborted (409): new commits were pushed to the source branch since you loaded this diff. Refresh and review the latest changes before merging.'
        )
      }
      throw err
    }
    return `Merged Merge Request !${params.number}.`
  }

  // GitHub
  const body: Record<string, unknown> = {
    merge_method: params.strategy
  }
  if (params.expectedHeadSha) body.sha = params.expectedHeadSha
  try {
    await apiRequest(ctx, {
      method: 'PUT',
      path: `/repos/${params.repoSlug}/pulls/${params.number}/merge`,
      body,
      signal: params.signal
    })
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/409|head branch was modified/i.test(msg)) {
      throw new GitCommandError(
        'Merge aborted (409): new commits were pushed to the Pull Request branch since you loaded this diff. Refresh and review before merging.'
      )
    }
    throw err
  }

  if (params.deleteSourceBranch && params.sourceBranch && params.isCrossFork === false) {
    try {
      await apiRequest(ctx, {
        method: 'DELETE',
        path: `/repos/${params.repoSlug}/git/refs/heads/${encodeURIComponent(params.sourceBranch)}`,
        signal: params.signal
      })
    } catch (delErr) {
      const reason = delErr instanceof Error ? delErr.message : String(delErr)
      return `Merged Pull Request #${params.number}, but deleting branch "${params.sourceBranch}" failed: ${reason}`
    }
  }

  return `Merged Pull Request #${params.number}.`
}

export async function setMergeRequestState(
  ctx: ResolvedHostContext,
  params: { repoSlug: string; number: number; state: 'closed' | 'open'; signal?: AbortSignal }
): Promise<string> {
  if (ctx.config.provider === 'gitlab') {
    const projectId = encodeURIComponent(params.repoSlug)
    await apiRequest(ctx, {
      method: 'PUT',
      path: `/projects/${projectId}/merge_requests/${params.number}`,
      body: { state_event: params.state === 'closed' ? 'close' : 'reopen' },
      signal: params.signal
    })
    return params.state === 'closed'
      ? `Closed Merge Request !${params.number}.`
      : `Reopened Merge Request !${params.number}.`
  }

  await apiRequest(ctx, {
    method: 'PATCH',
    path: `/repos/${params.repoSlug}/pulls/${params.number}`,
    body: { state: params.state },
    signal: params.signal
  })
  return params.state === 'closed'
    ? `Closed Pull Request #${params.number}.`
    : `Reopened Pull Request #${params.number}.`
}

export async function fetchNeedsReviewSummary(params: {
  repos: RepoSnapshot[]
  hostContexts: Map<string, ResolvedHostContext>
  refresh?: boolean
  signal?: AbortSignal
}): Promise<NeedsReviewSummary> {
  const byRepo: NeedsReviewSummary['byRepo'] = {}
  const errors: string[] = []
  let totalNeedsReview = 0

  // Map repoSlug -> RepoSnapshot[] per host
  const hostRepoIndex = new Map<
    string,
    { ctx: ResolvedHostContext; reposBySlug: Map<string, { repo: RepoSnapshot; remoteName: string }[]> }
  >()

  for (const repo of params.repos) {
    for (const remote of repo.remotes) {
      if (remote.provider !== 'gitlab' && remote.provider !== 'github') continue
      const hostKey = normalizeHostKey(remote.host)
      const ctx = params.hostContexts.get(hostKey)
      if (!ctx || ctx.effectiveMode === 'none') continue
      let entry = hostRepoIndex.get(hostKey)
      if (!entry) {
        entry = { ctx, reposBySlug: new Map() }
        hostRepoIndex.set(hostKey, entry)
      }
      const slugKey = remote.repoSlug.toLowerCase()
      const arr = entry.reposBySlug.get(slugKey) ?? []
      if (!arr.some((x) => x.repo.id === repo.id)) {
        arr.push({ repo, remoteName: remote.name })
      }
      entry.reposBySlug.set(slugKey, arr)
    }
  }

  const TTL_MS = 90_000
  for (const [hostKey, entry] of hostRepoIndex.entries()) {
    const accountHint = entry.ctx.effectiveUser || maskSecretToken(entry.ctx.token) || 'anon'
    const cacheKey = `needs-review:${hostKey}:${accountHint}`
    const cached = needsReviewCache.get(cacheKey)
    let openMrs: MrSummary[] = cached?.items ?? []

    if (!params.refresh && cached && Date.now() - cached.fetchedAt < TTL_MS) {
      openMrs = cached.items
    } else {
      const reqGen = (needsReviewGenByKey.get(cacheKey) ?? 0) + 1
      needsReviewGenByKey.set(cacheKey, reqGen)
      try {
        const currentUser = await resolveCurrentUsername(entry.ctx, params.signal)
        if (!currentUser) {
          throw new GitCommandError(`Could not determine authenticated username on ${hostKey}.`)
        }
        if (entry.ctx.config.provider === 'gitlab') {
          const query: Record<string, string | number | undefined> = {
            state: 'opened',
            scope: 'all',
            reviewer_username: currentUser,
            per_page: 100
          }
          const res = await apiRequest<Record<string, unknown>[]>(entry.ctx, {
            path: '/merge_requests',
            query,
            etag: cached?.etag ?? undefined,
            signal: params.signal
          })
          if (res.notModified && cached) {
            openMrs = cached.items
          } else {
            const rows = Array.isArray(res.data) ? res.data : []
            openMrs = rows.map((r) => {
              const webUrl = String(r.web_url || '')
              const slugMatch = /^https?:\/\/[^/]+\/(.+?)\/-\/merge_requests\//i.exec(webUrl)
              const slug = slugMatch ? slugMatch[1] : ''
              return normalizeGitLabMrSummary(r, hostKey, slug, currentUser)
            })
            if (needsReviewGenByKey.get(cacheKey) === reqGen) {
              needsReviewCache.set(cacheKey, {
                fetchedAt: Date.now(),
                etag: res.etag,
                items: openMrs
              })
            }
          }
        } else {
          const res = await apiRequest<{ items?: Record<string, unknown>[] }>(entry.ctx, {
            path: '/search/issues',
            query: { q: 'is:pr is:open review-requested:@me', per_page: 100 },
            etag: cached?.etag ?? undefined,
            signal: params.signal
          })
          if (res.notModified && cached) {
            openMrs = cached.items
          } else {
            const rows = Array.isArray(res.data?.items) ? res.data.items : []
            const matchedItems: MrSummary[] = []
            for (const r of rows) {
              const repoUrl = String(r.repository_url || '')
              const slugMatch = /\/repos\/([^/]+\/[^/]+)$/i.exec(repoUrl)
              const slug = slugMatch ? slugMatch[1] : ''
              const num = Number(r.number ?? 0)
              let sourceBranch = ''
              if (slug && entry.reposBySlug.has(slug.toLowerCase()) && num > 0) {
                const prDetail = await apiRequest<{ head?: { ref?: string } }>(entry.ctx, {
                  path: `/repos/${slug}/pulls/${num}`,
                  signal: params.signal
                }).catch(() => null)
                sourceBranch = String(prDetail?.data?.head?.ref || '')
              }
              matchedItems.push({
                id: String(r.id ?? num),
                number: num,
                displayId: `#${num}`,
                provider: 'github',
                host: hostKey,
                repoSlug: slug,
                title: String(r.title || ''),
                state: 'open',
                draft: Boolean(r.draft),
                sourceBranch,
                targetBranch: '',
                sourceRepoSlug: null,
                isCrossFork: true,
                author: String((r.user as { login?: string })?.login || ''),
                assignees: [],
                reviewers: [currentUser],
                milestone: null,
                labels: [],
                webUrl: String(r.html_url || ''),
                createdAt: String(r.created_at || ''),
                updatedAt: String(r.updated_at || ''),
                ciStatus: 'none',
                approvalsCount: 0,
                approvalsRequired: 0,
                approvedByMe: false,
                unresolvedCount: 0,
                hasConflicts: false,
                mergeable: false,
                mergeStatusText: 'open',
                headSha: ''
              })
            }
            openMrs = matchedItems
            if (needsReviewGenByKey.get(cacheKey) === reqGen) {
              needsReviewCache.set(cacheKey, {
                fetchedAt: Date.now(),
                etag: res.etag,
                items: openMrs
              })
            }
          }
        }
      } catch (err) {
        errors.push(`${hostKey}: ${err instanceof Error ? err.message : String(err)}`)
        // Retain cached items as fallback when refresh fails
        openMrs = cached?.items ?? []
      }
    }

    for (const mr of openMrs) {
      const matchedRepos = entry.reposBySlug.get(mr.repoSlug.toLowerCase())
      if (!matchedRepos) continue
      for (const { repo, remoteName } of matchedRepos) {
        const cur = byRepo[repo.id] ?? { needsReviewCount: 0, openCount: 0, currentBranchMr: null }
        cur.needsReviewCount += 1
        cur.openCount += 1
        totalNeedsReview += 1
        if (mr.sourceBranch && mr.sourceBranch === repo.branch && !cur.currentBranchMr) {
          cur.currentBranchMr = {
            number: mr.number,
            displayId: mr.displayId,
            title: mr.title,
            ciStatus: mr.ciStatus,
            webUrl: mr.webUrl,
            remoteName
          }
        }
        byRepo[repo.id] = cur
      }
    }
  }

  return { totalNeedsReview, byRepo, errors }
}

export function buildHostAuthStatus(
  ctx: ResolvedHostContext,
  repos: string[],
  error: string | null = null
): HostAuthStatus {
  return {
    ...ctx.config,
    cliTool: ctx.config.provider === 'gitlab' ? 'glab' : 'gh',
    cliAvailable: ctx.cliAvailable,
    cliAuthenticated: ctx.cliAuthenticated,
    cliUser: ctx.cliUser,
    hasToken: Boolean(ctx.token),
    tokenMask: maskSecretToken(ctx.token),
    effectiveMode: ctx.effectiveMode,
    effectiveUser: ctx.effectiveUser,
    repos,
    error
  }
}
