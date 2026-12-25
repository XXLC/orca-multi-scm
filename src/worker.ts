import * as path from 'node:path'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import {
  AGENT_EFFORT_LEVEL_RE,
  detectAvailableAgents,
  generateCommitMessage,
  generateMrDraft,
  generateMrReview,
  VALID_COMMIT_LANGUAGES,
  validateEffortLevel,
  validateModelName
} from './commit-ai.ts'
import { redactSecrets } from './exec.ts'
import {
  applyStash,
  checkoutMrBranch,
  commitChanges,
  createBranch,
  createStash,
  deleteBranch,
  detectMrTemplates,
  discardFiles,
  discoverGitRepos,
  dropStash,
  fetchRepo,
  getBranchCompareContext,
  getCommitDetail,
  getCommitDiffContext,
  getDefaultBranchName,
  getFileDiff,
  getGitSslCaInfo,
  getRepoSnapshot,
  GitCommandError,
  listBranches,
  listCommits,
  listRepoRemotes,
  listStashes,
  normalizeFsPath,
  parseIgnoredDirs,
  pathKey,
  pickHostingRemote,
  pullRepo,
  pushBranchToRemote,
  pushRepo,
  resolveRepoRoot,
  runWithConcurrency,
  stageAll,
  stageFiles,
  switchBranch,
  toPosixPath,
  unstageAll,
  unstageFiles
} from './git.ts'
import {
  approveMergeRequest,
  buildHostAuthStatus,
  clearHostCaches,
  createMergeRequest,
  defaultApiBaseUrl,
  fetchHostingMeta,
  fetchNeedsReviewSummary,
  getMergeRequestDetail,
  listMergeRequests,
  mergeMergeRequest,
  normalizeHostKey,
  postMergeRequestComment,
  requestChangesMergeRequest,
  resolveHostContext,
  resolveMergeRequestDiscussion,
  setMergeRequestState,
  testHostConnection,
  type ResolvedHostContext
} from './hosting.ts'
import type {
  ActionFeedback,
  CommitAgentId,
  CommitAiConfig,
  CommitEffort,
  CommitLanguage,
  CommitStyle,
  HostAuthConfig,
  HostAuthMode,
  HostAuthStatus,
  HostingProvider,
  HostsInfoResult,
  RemoteInfo,
  ScmSettings,
  ScmUiState,
  ScmWorkspaceState,
  WorkspaceInfo
} from './protocol.ts'

const STORAGE_PINNED_PREFIX = 'pinnedRepos:'
const STORAGE_UI_STATE = 'uiState'
const STORAGE_HOST_CONFIGS = 'hostAuthConfigs'
const SECRET_HOST_TOKEN_PREFIX = 'hostToken:'

const VALID_AGENTS = new Set<CommitAgentId>([
  'auto',
  'claude',
  'codex',
  'agy',
  'codewhale',
  'gemini',
  'opencode'
])

const VALID_LANGUAGES = new Set<CommitLanguage>(VALID_COMMIT_LANGUAGES)

const DEFAULT_SETTINGS: ScmSettings = {
  scanDepth: 3,
  ignoredDirs:
    'node_modules,.git,.venv,venv,dist,build,out,target,vendor,__pycache__,.next,.nuxt,.orca,backup',
  autoRefreshSeconds: 0,
  showCleanRepos: true,
  defaultViewMode: 'list',
  uiLanguage: 'auto',
  commitAgent: 'auto',
  commitModel: '',
  commitEffort: '',
  commitLanguage: 'auto',
  commitStyle: 'conventional',
  commitExtraPrompt: ''
}

let refreshTimer: ReturnType<typeof setInterval> | null = null
let cachedDiscovery: { rootKey: string; depth: number; ignoredKey: string; paths: string[] } | null = null
let latestScanGeneration = 0
let inFlightScan: Promise<ScmWorkspaceState> | null = null
const keyLocks = new Map<string, Promise<unknown>>()

async function withKeyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = keyLocks.get(key) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((r) => {
    release = r
  })
  const chained = prev.then(() => gate)
  keyLocks.set(key, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (keyLocks.get(key) === chained) {
      keyLocks.delete(key)
    }
  }
}

function clearRefreshTimer(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
}

async function readSettings(orca: OrcaWorkerApi): Promise<ScmSettings> {
  try {
    const raw = await orca.settings.get()
    const rawUiLang = typeof raw.uiLanguage === 'string' ? (raw.uiLanguage as CommitLanguage) : 'auto'
    const uiLanguage: CommitLanguage = VALID_LANGUAGES.has(rawUiLang) ? rawUiLang : 'auto'
    const rawAgent = typeof raw.commitAgent === 'string' ? (raw.commitAgent as CommitAgentId) : 'auto'
    const commitAgent: CommitAgentId = VALID_AGENTS.has(rawAgent) ? rawAgent : 'auto'
    const rawEffort = typeof raw.commitEffort === 'string' ? raw.commitEffort.trim().toLowerCase() : ''
    const commitEffort: CommitEffort = AGENT_EFFORT_LEVEL_RE.test(rawEffort) ? rawEffort : ''
    const rawLang = typeof raw.commitLanguage === 'string' ? (raw.commitLanguage as CommitLanguage) : 'auto'
    const commitLanguage: CommitLanguage = VALID_LANGUAGES.has(rawLang) ? rawLang : 'auto'
    const commitStyle: CommitStyle =
      raw.commitStyle === 'concise' || raw.commitStyle === 'detailed' ? raw.commitStyle : 'conventional'
    return {
      scanDepth: typeof raw.scanDepth === 'number' ? Math.max(0, Math.min(6, raw.scanDepth)) : DEFAULT_SETTINGS.scanDepth,
      ignoredDirs: typeof raw.ignoredDirs === 'string' ? raw.ignoredDirs : DEFAULT_SETTINGS.ignoredDirs,
      autoRefreshSeconds:
        typeof raw.autoRefreshSeconds === 'number'
          ? Math.max(0, Math.min(300, raw.autoRefreshSeconds))
          : DEFAULT_SETTINGS.autoRefreshSeconds,
      showCleanRepos: typeof raw.showCleanRepos === 'boolean' ? raw.showCleanRepos : DEFAULT_SETTINGS.showCleanRepos,
      defaultViewMode: raw.defaultViewMode === 'tree' ? 'tree' : 'list',
      uiLanguage,
      commitAgent,
      commitModel: typeof raw.commitModel === 'string' ? raw.commitModel : '',
      commitEffort,
      commitLanguage,
      commitStyle,
      commitExtraPrompt: typeof raw.commitExtraPrompt === 'string' ? raw.commitExtraPrompt : ''
    }
  } catch {
    return { ...DEFAULT_SETTINGS }
  }
}

function extractAiConfig(settings: ScmSettings): CommitAiConfig {
  return {
    uiLanguage: settings.uiLanguage,
    agent: settings.commitAgent,
    model: settings.commitModel,
    effort: settings.commitEffort,
    language: settings.commitLanguage,
    style: settings.commitStyle,
    extraPrompt: settings.commitExtraPrompt
  }
}

async function readHostConfigs(
  orca: OrcaWorkerApi,
  options?: { strict?: boolean }
): Promise<Record<string, HostAuthConfig>> {
  const raw = options?.strict
    ? await orca.storage.get(STORAGE_HOST_CONFIGS)
    : await orca.storage.get(STORAGE_HOST_CONFIGS).catch(() => null)
  const result: Record<string, HostAuthConfig> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue
    const obj = v as Record<string, unknown>
    const host = normalizeHostKey(typeof obj.host === 'string' ? obj.host : k)
    if (!host) continue
    const provider: HostingProvider = obj.provider === 'github' ? 'github' : 'gitlab'
    const authMode: HostAuthMode =
      obj.authMode === 'cli' || obj.authMode === 'pat' ? obj.authMode : 'auto'
    result[host] = {
      host,
      provider,
      authMode,
      apiBaseUrl: typeof obj.apiBaseUrl === 'string' ? obj.apiBaseUrl.trim() : '',
      insecureTls: Boolean(obj.insecureTls),
      caFilePath: typeof obj.caFilePath === 'string' ? obj.caFilePath.trim() : ''
    }
  }
  return result
}

async function writeHostConfigs(
  orca: OrcaWorkerApi,
  configs: Record<string, HostAuthConfig>
): Promise<void> {
  await orca.storage.set(STORAGE_HOST_CONFIGS, configs)
}

function hostProviderOverridesFromConfigs(
  configs: Record<string, HostAuthConfig>
): Record<string, HostingProvider> {
  const map: Record<string, HostingProvider> = {}
  for (const [k, cfg] of Object.entries(configs)) {
    map[k] = cfg.provider
  }
  return map
}

async function getSecretsProtectionStatus(
  orca: OrcaWorkerApi
): Promise<'os-keyring' | 'unavailable'> {
  if (!orca.host.has('secrets.protection')) return 'unavailable'
  try {
    const res = await orca.host.call('secrets.protection', {})
    return res.status === 'os-keyring' ? 'os-keyring' : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

async function readHostToken(orca: OrcaWorkerApi, host: string): Promise<string | null> {
  const key = `${SECRET_HOST_TOKEN_PREFIX}${normalizeHostKey(host)}`
  try {
    const val = await orca.secrets.get(key)
    return typeof val === 'string' && val.trim() ? val.trim() : null
  } catch {
    return null
  }
}

async function resolveActiveWorkspace(orca: OrcaWorkerApi): Promise<{
  workspace: WorkspaceInfo
  allWorkspaces: { id: string; path: string; hostId: string | null }[]
}> {
  const [context, listRes] = await Promise.all([
    orca.host.call('workspace.readContext', {}).catch((err) => {
      orca.log(`workspace.readContext error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`)
      return null
    }),
    orca.host.call('workspace.list', {}).catch((err) => {
      orca.log(`workspace.list error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`)
      return { workspaces: [], truncated: false }
    })
  ])

  const allWorkspaces = listRes.workspaces.map((w) => ({
    id: w.id,
    path: w.path,
    hostId: w.hostId
  }))

  if (!context) {
    return {
      workspace: {
        workspaceId: null,
        displayName: 'No workspace selected',
        path: null,
        isLocal: true,
        hostId: null
      },
      allWorkspaces
    }
  }

  const matched =
    listRes.workspaces.find((w) => context.workspaceId && w.id === context.workspaceId) ??
    listRes.workspaces.find((w) => w.name === context.displayName)

  const hostId = matched?.hostId ?? null
  const isLocal = !hostId || hostId === 'local'

  return {
    workspace: {
      workspaceId: context.workspaceId ?? matched?.id ?? null,
      displayName: context.displayName || matched?.name || 'Workspace',
      path: matched?.path ? normalizeFsPath(matched.path) : null,
      isLocal,
      hostId
    },
    allWorkspaces
  }
}

function pinnedStorageKey(workspacePath: string | null): string {
  return `${STORAGE_PINNED_PREFIX}${workspacePath ? pathKey(workspacePath) : 'global'}`
}

async function readPinnedRepos(
  orca: OrcaWorkerApi,
  workspacePath: string | null,
  options?: { strict?: boolean }
): Promise<string[]> {
  const key = pinnedStorageKey(workspacePath)
  const value = options?.strict
    ? await orca.storage.get(key)
    : await orca.storage.get(key).catch(() => null)
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
}

async function writePinnedRepos(
  orca: OrcaWorkerApi,
  workspacePath: string | null,
  repos: string[]
): Promise<void> {
  await orca.storage.set(pinnedStorageKey(workspacePath), repos)
}

async function updateStatusBar(orca: OrcaWorkerApi, state: ScmWorkspaceState): Promise<void> {
  if (!orca.host.has('statusBar.update')) return
  const repoCount = state.repos.length
  let text = 'SCM'
  let tone: 'neutral' | 'accent' | 'warning' = 'neutral'
  let tooltip = 'Multi SCM: no Git repositories detected in the active workspace'

  if (repoCount > 0) {
    const repoWord = repoCount === 1 ? 'repo' : 'repos'
    if (state.totalConflicts > 0) {
      text = `SCM: ${repoCount} ${repoWord} | ${state.totalConflicts} conflicts`
      tone = 'warning'
      tooltip = `Multi SCM: ${repoCount} ${repoWord}, ${state.totalConflicts} conflicts, ${state.totalChanges} changed files. Click to refresh.`
    } else if (state.totalChanges > 0) {
      text = `SCM: ${repoCount} ${repoWord} | ${state.totalChanges} changes`
      tone = 'accent'
      tooltip = `Multi SCM: ${repoCount} ${repoWord}, ${state.totalChanges} changed files. Click to refresh.`
    } else {
      text = `SCM: ${repoCount} ${repoWord} | clean`
      tone = 'neutral'
      tooltip = `Multi SCM: ${repoCount} ${repoWord}, no uncommitted changes. Click to refresh.`
    }
  }

  await orca.host
    .call('statusBar.update', {
      id: 'multi-scm-status',
      text,
      icon: 'branch',
      tone,
      tooltip,
      visible: true
    })
    .catch(() => undefined)
}

async function scanWorkspaceState(
  orca: OrcaWorkerApi,
  options?: { forceRescan?: boolean }
): Promise<ScmWorkspaceState> {
  if (!options?.forceRescan && inFlightScan) {
    return inFlightScan
  }

  const scanGen = ++latestScanGeneration
  const runScan = (async (): Promise<ScmWorkspaceState> => {
    const [settings, hostConfigs, { workspace }] = await Promise.all([
      readSettings(orca),
      readHostConfigs(orca),
      resolveActiveWorkspace(orca)
    ])
    const overrides = hostProviderOverridesFromConfigs(hostConfigs)

    const pinnedPaths = await readPinnedRepos(orca, workspace.path)
    const pinnedKeys = new Set(pinnedPaths.map((p) => pathKey(p)))

    let discoveredPaths: string[] = []
    if (workspace.path && workspace.isLocal) {
      const rootKey = pathKey(workspace.path)
      const ignoredKey = settings.ignoredDirs
      const canUseCache =
        !options?.forceRescan &&
        cachedDiscovery !== null &&
        cachedDiscovery.rootKey === rootKey &&
        cachedDiscovery.depth === settings.scanDepth &&
        cachedDiscovery.ignoredKey === ignoredKey

      if (canUseCache && cachedDiscovery) {
        discoveredPaths = cachedDiscovery.paths
      } else {
        discoveredPaths = await discoverGitRepos(workspace.path, {
          maxDepth: settings.scanDepth,
          ignoredDirs: parseIgnoredDirs(settings.ignoredDirs),
          onTruncated: (limit) => {
            orca.log(`Repository scan reached directory cap (${limit}); some nested repos may not be listed.`)
          }
        })
        if (scanGen === latestScanGeneration) {
          cachedDiscovery = { rootKey, depth: settings.scanDepth, ignoredKey, paths: discoveredPaths }
        }
      }
    }

    const combined: { path: string; pinned: boolean }[] = []
    const seen = new Set<string>()
    for (const repoPath of discoveredPaths) {
      const key = pathKey(repoPath)
      if (seen.has(key)) continue
      seen.add(key)
      combined.push({ path: repoPath, pinned: pinnedKeys.has(key) })
    }
    for (const repoPath of pinnedPaths) {
      const key = pathKey(repoPath)
      if (seen.has(key)) continue
      seen.add(key)
      combined.push({ path: repoPath, pinned: true })
    }

    const repos = await runWithConcurrency(combined, 6, (entry) =>
      getRepoSnapshot(entry.path, workspace.path, entry.pinned, overrides)
    )

    const totalChanges = repos.reduce((sum, r) => sum + r.totalChanges, 0)
    const totalConflicts = repos.reduce((sum, r) => sum + r.conflicts.length, 0)

    const state: ScmWorkspaceState = {
      workspace,
      settings,
      repos,
      totalChanges,
      totalConflicts,
      scannedAt: Date.now()
    }

    if (scanGen === latestScanGeneration) {
      await updateStatusBar(orca, state)
    }
    return state
  })()

  inFlightScan = runScan
  try {
    return await runScan
  } finally {
    if (inFlightScan === runScan) {
      inFlightScan = null
    }
  }
}

async function authorizeRepoPath(orca: OrcaWorkerApi, repoPath: string): Promise<string> {
  const normalizedTarget = normalizeFsPath(repoPath)
  const targetKey = pathKey(normalizedTarget)

  const { workspace } = await resolveActiveWorkspace(orca)
  const pinnedPaths = await readPinnedRepos(orca, workspace.path)
  if (pinnedPaths.some((p) => pathKey(p) === targetKey)) {
    return normalizedTarget
  }

  if (cachedDiscovery && cachedDiscovery.paths.some((p) => pathKey(p) === targetKey)) {
    return normalizedTarget
  }

  if (workspace.path && workspace.isLocal) {
    const rel = path.relative(normalizeFsPath(workspace.path), normalizedTarget)
    if (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) {
      return normalizedTarget
    }
  }

  const fresh = await scanWorkspaceState(orca, { forceRescan: false })
  if (fresh.repos.some((r) => pathKey(r.path) === targetKey)) {
    return normalizedTarget
  }

  throw new GitCommandError(
    `Repository path is outside the active workspace and pinned repositories: ${repoPath}`
  )
}

async function buildSingleRepoResult(
  orca: OrcaWorkerApi,
  repoPath: string,
  message: string
): Promise<ActionFeedback> {
  const [hostConfigs, { workspace }] = await Promise.all([
    readHostConfigs(orca),
    resolveActiveWorkspace(orca)
  ])
  const pinnedPaths = await readPinnedRepos(orca, workspace.path)
  const pinned = pinnedPaths.some((p) => pathKey(p) === pathKey(repoPath))
  const repo = await getRepoSnapshot(
    repoPath,
    workspace.path,
    pinned,
    hostProviderOverridesFromConfigs(hostConfigs)
  )
  return { ok: true, message, repo }
}

async function resolveRepoHostingContext(
  orca: OrcaWorkerApi,
  repoPath: string,
  preferredRemoteName?: string
): Promise<{ authorizedPath: string; remote: RemoteInfo; ctx: ResolvedHostContext }> {
  const authorizedPath = await authorizeRepoPath(orca, repoPath)
  const hostConfigs = await readHostConfigs(orca)
  const overrides = hostProviderOverridesFromConfigs(hostConfigs)
  const remotes = await listRepoRemotes(authorizedPath, overrides)
  const remote = pickHostingRemote(remotes, preferredRemoteName)
  if (!remote || (remote.provider !== 'gitlab' && remote.provider !== 'github')) {
    throw new GitCommandError(
      'No GitLab or GitHub remote found for this repository. If you use self-hosted GitLab on a custom domain, map its host in Host Auth settings.'
    )
  }

  const hostKey = normalizeHostKey(remote.host)
  const savedCfg = hostConfigs[hostKey]
  const config: HostAuthConfig = savedCfg ?? {
    host: hostKey,
    provider: remote.provider,
    authMode: 'auto',
    apiBaseUrl: '',
    insecureTls: false,
    caFilePath: ''
  }

  const [token, gitCa] = await Promise.all([
    readHostToken(orca, hostKey),
    getGitSslCaInfo(authorizedPath, `https://${hostKey}`)
  ])

  const ctx = await resolveHostContext({ config, token, gitCaFilePath: gitCa })
  return { authorizedPath, remote, ctx }
}

async function buildHostsInfo(
  orca: OrcaWorkerApi,
  options?: { refresh?: boolean }
): Promise<HostsInfoResult> {
  const [protectionStatus, savedConfigs, wsState] = await Promise.all([
    getSecretsProtectionStatus(orca),
    readHostConfigs(orca),
    scanWorkspaceState(orca, { forceRescan: false })
  ])

  const hostRepos = new Map<string, { provider: HostingProvider; repos: Set<string>; sampleRepoPath: string }>()
  for (const repo of wsState.repos) {
    for (const remote of repo.remotes) {
      if (!remote.host) continue
      const hostKey = normalizeHostKey(remote.host)
      const saved = savedConfigs[hostKey]
      const provider: HostingProvider | null =
        saved?.provider ??
        (remote.provider === 'gitlab' || remote.provider === 'github' ? remote.provider : null)
      if (!provider) continue
      const entry = hostRepos.get(hostKey) ?? {
        provider,
        repos: new Set<string>(),
        sampleRepoPath: repo.path
      }
      entry.repos.add(repo.name)
      hostRepos.set(hostKey, entry)
    }
  }

  for (const [hostKey, cfg] of Object.entries(savedConfigs)) {
    if (!hostRepos.has(hostKey)) {
      hostRepos.set(hostKey, { provider: cfg.provider, repos: new Set<string>(), sampleRepoPath: '' })
    }
  }

  const hostKeys = Array.from(hostRepos.keys()).sort()
  const statuses: HostAuthStatus[] = await Promise.all(
    hostKeys.map(async (hostKey) => {
      const info = hostRepos.get(hostKey)!
      const cfg: HostAuthConfig = savedConfigs[hostKey] ?? {
        host: hostKey,
        provider: info.provider,
        authMode: 'auto',
        apiBaseUrl: '',
        insecureTls: false,
        caFilePath: ''
      }
      const [token, gitCa] = await Promise.all([
        readHostToken(orca, hostKey),
        info.sampleRepoPath ? getGitSslCaInfo(info.sampleRepoPath, `https://${hostKey}`) : Promise.resolve(null)
      ])
      const ctx = await resolveHostContext({
        config: cfg,
        token,
        gitCaFilePath: gitCa,
        forceRefreshCli: Boolean(options?.refresh)
      })
      return buildHostAuthStatus(ctx, Array.from(info.repos).sort())
    })
  )

  return { protectionStatus, hosts: statuses }
}

async function readUiState(orca: OrcaWorkerApi): Promise<ScmUiState> {
  const raw = await orca.storage.get(STORAGE_UI_STATE).catch(() => null)
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>
    const collapsedRepos: Record<string, boolean> = {}
    if (obj.collapsedRepos && typeof obj.collapsedRepos === 'object' && !Array.isArray(obj.collapsedRepos)) {
      for (const [k, v] of Object.entries(obj.collapsedRepos as Record<string, unknown>)) {
        if (typeof v === 'boolean') collapsedRepos[k] = v
      }
    }
    const drafts: Record<string, string> = {}
    if (obj.drafts && typeof obj.drafts === 'object' && !Array.isArray(obj.drafts)) {
      for (const [k, v] of Object.entries(obj.drafts as Record<string, unknown>)) {
        if (typeof v === 'string') drafts[k] = v
      }
    }
    const mrDrafts: Record<string, { title: string; description: string }> = {}
    if (obj.mrDrafts && typeof obj.mrDrafts === 'object' && !Array.isArray(obj.mrDrafts)) {
      for (const [k, v] of Object.entries(obj.mrDrafts as Record<string, unknown>)) {
        if (v && typeof v === 'object' && !Array.isArray(v)) {
          const item = v as Record<string, unknown>
          mrDrafts[k] = {
            title: typeof item.title === 'string' ? item.title : '',
            description: typeof item.description === 'string' ? item.description : ''
          }
        }
      }
    }
    const out: ScmUiState = { collapsedRepos, drafts, mrDrafts }
    if (obj.viewMode === 'tree' || obj.viewMode === 'list') {
      out.viewMode = obj.viewMode
    }
    if (typeof obj.onlyChanged === 'boolean') {
      out.onlyChanged = obj.onlyChanged
    }
    if (typeof obj.providerFilter === 'string') {
      out.providerFilter = obj.providerFilter as ScmUiState['providerFilter']
    }
    if (typeof obj.diffWrap === 'boolean') {
      out.diffWrap = obj.diffWrap
    }
    return out
  }
  return { collapsedRepos: {}, drafts: {}, mrDrafts: {} }
}

function toStrictJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function configureAutoRefresh(orca: OrcaWorkerApi, seconds: number): void {
  clearRefreshTimer()
  if (seconds <= 0) return
  refreshTimer = setInterval(() => {
    void scanWorkspaceState(orca, { forceRescan: false })
      .then((state) => {
        orca.panels.post('scm.stateUpdated', state)
      })
      .catch((err) => {
        orca.log(`Auto-refresh error: ${redactSecrets(err instanceof Error ? err.message : String(err))}`)
      })
  }, seconds * 1000)
}

export default function activate(orca: OrcaWorkerApi): void {
  orca.log('Multi SCM worker started.')

  async function broadcastRefresh(forceRescan: boolean): Promise<ScmWorkspaceState> {
    const genBefore = latestScanGeneration
    const state = await scanWorkspaceState(orca, { forceRescan })
    if (latestScanGeneration <= genBefore + 1) {
      orca.panels.post('scm.stateUpdated', state)
    }
    return state
  }

  void readSettings(orca)
    .then((settings) => {
      configureAutoRefresh(orca, settings.autoRefreshSeconds)
      return broadcastRefresh(true)
    })
    .catch((err) => {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err))
      orca.log(`Initial workspace scan failed: ${msg}`)
      orca.panels.post('scm.toast', { tone: 'error', message: `Initial workspace scan failed: ${msg}` })
    })

  orca.settings.onDidChange(() => {
    cachedDiscovery = null
    void readSettings(orca)
      .then((settings) => {
        configureAutoRefresh(orca, settings.autoRefreshSeconds)
        return broadcastRefresh(true)
      })
      .catch(() => undefined)
  })

  orca.events.on('workspace.changed', async () => {
    await broadcastRefresh(true).catch(() => undefined)
  })

  orca.events.on('workspace.created', async () => {
    cachedDiscovery = null
    await broadcastRefresh(true).catch(() => undefined)
  })

  orca.events.on('workspace.removed', async () => {
    cachedDiscovery = null
    await broadcastRefresh(true).catch(() => undefined)
  })

  orca.commands.register('multi-scm.refresh', async () => {
    const state = await broadcastRefresh(true)
    return `Multi SCM: refreshed ${state.repos.length} Git repositories (${state.totalChanges} changes).`
  })

  orca.commands.register('multi-scm.fetchAll', async () => {
    const current = await scanWorkspaceState(orca, { forceRescan: false })
    const failed: string[] = []
    let fetched = 0
    await runWithConcurrency(current.repos, 4, async (repo) => {
      try {
        await fetchRepo(repo.path)
        fetched += 1
      } catch (err) {
        failed.push(`${repo.name}: ${redactSecrets(err instanceof Error ? err.message : String(err))}`)
      }
    })
    await broadcastRefresh(false)
    if (failed.length > 0) {
      return `Fetched ${fetched}/${current.repos.length} repositories. Errors: ${failed.join('; ')}`
    }
    return `Fetched ${fetched} Git repositories successfully.`
  })

  const handle: OrcaWorkerApi['panels']['handle'] = ((
    name: string,
    fn: (input: unknown, ctx: PanelRequestContext) => unknown
  ) => {
    return (
      orca.panels.handle as (
        n: string,
        h: (i: unknown, c: PanelRequestContext) => Promise<unknown>
      ) => unknown
    )(name, async (input, ctx) => {
      try {
        const result = await fn(input, ctx)
        return toStrictJson(result)
      } catch (err) {
        if (err instanceof Error) {
          err.message = redactSecrets(err.message)
        }
        throw err
      }
    })
  }) as OrcaWorkerApi['panels']['handle']

  handle('scm.getWorkspaceState', async (input) => {
    return scanWorkspaceState(orca, { forceRescan: Boolean(input?.forceRescan) })
  })

  handle('scm.refreshRepo', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const [hostConfigs, { workspace }] = await Promise.all([
      readHostConfigs(orca),
      resolveActiveWorkspace(orca)
    ])
    const pinnedPaths = await readPinnedRepos(orca, workspace.path)
    const pinned = pinnedPaths.some((p) => pathKey(p) === pathKey(authorized))
    return getRepoSnapshot(
      authorized,
      workspace.path,
      pinned,
      hostProviderOverridesFromConfigs(hostConfigs)
    )
  })

  handle('scm.pinRepo', async ({ repoPath }) => {
    const resolved = await resolveRepoRoot(repoPath)
    const { workspace } = await resolveActiveWorkspace(orca)
    await withKeyLock(pinnedStorageKey(workspace.path), async () => {
      const existing = await readPinnedRepos(orca, workspace.path, { strict: true })
      if (!existing.some((p) => pathKey(p) === pathKey(resolved))) {
        await writePinnedRepos(orca, workspace.path, [...existing, resolved])
      }
    })
    cachedDiscovery = null
    return broadcastRefresh(true)
  })

  handle('scm.unpinRepo', async ({ repoPath }) => {
    const resolved = await resolveRepoRoot(repoPath).catch(() => normalizeFsPath(repoPath))
    const { workspace } = await resolveActiveWorkspace(orca)
    await withKeyLock(pinnedStorageKey(workspace.path), async () => {
      const existing = await readPinnedRepos(orca, workspace.path, { strict: true })
      const targetKey = pathKey(resolved)
      const rawKey = pathKey(repoPath)
      const next = existing.filter((p) => pathKey(p) !== targetKey && pathKey(p) !== rawKey)
      await writePinnedRepos(orca, workspace.path, next)
    })
    cachedDiscovery = null
    return broadcastRefresh(true)
  })

  handle('scm.stage', async ({ repoPath, paths }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await stageFiles(authorized, paths)
    return buildSingleRepoResult(orca, authorized, `Staged ${paths.length} file(s).`)
  })

  handle('scm.unstage', async ({ repoPath, paths }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await unstageFiles(authorized, paths)
    return buildSingleRepoResult(orca, authorized, `Unstaged ${paths.length} file(s).`)
  })

  handle('scm.stageAll', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await stageAll(authorized)
    return buildSingleRepoResult(orca, authorized, 'Staged all changes.')
  })

  handle('scm.unstageAll', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await unstageAll(authorized)
    return buildSingleRepoResult(orca, authorized, 'Unstaged all files.')
  })

  handle('scm.discard', async ({ repoPath, entries }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await discardFiles(authorized, entries)
    return buildSingleRepoResult(orca, authorized, `Discarded ${entries.length} file(s).`)
  })

  handle('scm.commit', async ({ repoPath, message, amend, pushAfter }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await commitChanges(authorized, message, { amend })
    let text = amend ? 'Amended latest commit.' : 'Created new commit.'
    if (pushAfter) {
      const preSnap = await getRepoSnapshot(authorized, null, false)
      await pushRepo(authorized, !preSnap.upstream)
      text = `${text} Pushed to remote.`
    }
    return buildSingleRepoResult(orca, authorized, text)
  })

  handle('scm.pull', async ({ repoPath, rebase }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const out = await pullRepo(authorized, Boolean(rebase))
    return buildSingleRepoResult(orca, authorized, out)
  })

  handle('scm.push', async ({ repoPath, setUpstream }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const out = await pushRepo(authorized, Boolean(setUpstream))
    return buildSingleRepoResult(orca, authorized, out)
  })

  handle('scm.fetch', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const out = await fetchRepo(authorized)
    return buildSingleRepoResult(orca, authorized, out)
  })

  handle('scm.sync', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    await pullRepo(authorized, false)
    const snap = await getRepoSnapshot(authorized, null, false)
    await pushRepo(authorized, !snap.upstream)
    return buildSingleRepoResult(orca, authorized, 'Synced (pull and push) successfully.')
  })

  handle('scm.fetchAll', async () => {
    const current = await scanWorkspaceState(orca, { forceRescan: false })
    const failed: string[] = []
    let fetched = 0
    await runWithConcurrency(current.repos, 4, async (repo) => {
      try {
        await fetchRepo(repo.path)
        fetched += 1
      } catch (err) {
        failed.push(`${repo.name}: ${redactSecrets(err instanceof Error ? err.message : String(err))}`)
      }
    })
    const state = await broadcastRefresh(false)
    return { fetched, failed, state }
  })

  handle('scm.diff', async ({ repoPath, filePath, staged, untracked }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    return getFileDiff(authorized, filePath, { staged, untracked })
  })

  handle('scm.openFile', async ({ repoPath, filePath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    if (!orca.host.has('editor.open')) {
      return { opened: false, message: 'This Orca version does not support opening files directly.' }
    }
    const { workspace, allWorkspaces } = await resolveActiveWorkspace(orca)
    const absFile = normalizeFsPath(path.resolve(authorized, filePath))

    const tryWorkspace = async (wsId: string, wsPath: string): Promise<boolean> => {
      const rel = path.relative(normalizeFsPath(wsPath), absFile)
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false
      await orca.host.call('editor.open', {
        workspaceId: wsId,
        path: toPosixPath(rel)
      })
      return true
    }

    if (workspace.workspaceId && workspace.path) {
      if (await tryWorkspace(workspace.workspaceId, workspace.path)) {
        return { opened: true }
      }
    }

    for (const ws of allWorkspaces) {
      if (!ws.path || (ws.hostId && ws.hostId !== 'local')) continue
      if (await tryWorkspace(ws.id, ws.path)) {
        return { opened: true }
      }
    }

    return {
      opened: false,
      message: 'This file belongs to a pinned repository outside open Orca workspaces and cannot be opened via editor.open.'
    }
  })

  handle('scm.openWorktree', async ({ workspaceId }) => {
    if (!orca.host.has('workspace.open')) {
      return { opened: false, message: 'This Orca version does not support workspace.open.' }
    }
    await orca.host.call('workspace.open', { workspaceId })
    return { opened: true }
  })

  handle('scm.branches.list', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const branches = await listBranches(authorized)
    return { branches }
  })

  handle('scm.branches.switch', async ({ repoPath, name, isRemote }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const msg = await switchBranch(authorized, name, Boolean(isRemote))
    return buildSingleRepoResult(orca, authorized, msg)
  })

  handle('scm.branches.create', async ({ repoPath, name, startPoint }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const msg = await createBranch(authorized, name, startPoint)
    return buildSingleRepoResult(orca, authorized, msg)
  })

  handle('scm.branches.delete', async ({ repoPath, name, force }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const msg = await deleteBranch(authorized, name, Boolean(force))
    return buildSingleRepoResult(orca, authorized, msg)
  })

  handle('scm.stashes.list', async ({ repoPath }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const stashes = await listStashes(authorized)
    return { stashes }
  })

  handle('scm.stashes.create', async ({ repoPath, message, includeUntracked }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const msg = await createStash(authorized, message, includeUntracked ?? true)
    return buildSingleRepoResult(orca, authorized, msg)
  })

  handle('scm.stashes.apply', async ({ repoPath, ref, pop }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const msg = await applyStash(authorized, ref, pop)
    return buildSingleRepoResult(orca, authorized, msg)
  })

  handle('scm.stashes.drop', async ({ repoPath, ref }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const msg = await dropStash(authorized, ref)
    return buildSingleRepoResult(orca, authorized, msg)
  })

  handle('scm.commits.list', async ({ repoPath, limit }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    const commits = await listCommits(authorized, limit ?? 30)
    return { commits }
  })

  handle('scm.commits.detail', async ({ repoPath, hash }) => {
    const authorized = await authorizeRepoPath(orca, repoPath)
    return getCommitDetail(authorized, hash)
  })

  handle('scm.uiState.get', async () => {
    return readUiState(orca)
  })

  handle('scm.uiState.save', async (nextState) => {
    await orca.storage.set(STORAGE_UI_STATE, nextState)
    return { ok: true }
  })

  handle('scm.ai.info', async (input) => {
    const [settings, agents] = await Promise.all([
      readSettings(orca),
      detectAvailableAgents({ refreshModels: Boolean(input?.refreshModels) })
    ])
    return {
      config: extractAiConfig(settings),
      agents
    }
  })

  handle('scm.ai.saveConfig', async (input) => {
    if (input.uiLanguage !== undefined && VALID_LANGUAGES.has(input.uiLanguage)) {
      await orca.settings.set('uiLanguage', input.uiLanguage)
    }
    if (input.agent !== undefined && VALID_AGENTS.has(input.agent)) {
      await orca.settings.set('commitAgent', input.agent)
    }
    if (input.model !== undefined) {
      const validated = validateModelName(input.model)
      await orca.settings.set('commitModel', validated)
    }
    if (input.effort !== undefined) {
      const validatedEffort = validateEffortLevel(input.effort)
      await orca.settings.set('commitEffort', validatedEffort)
    }
    if (input.language !== undefined && VALID_LANGUAGES.has(input.language)) {
      await orca.settings.set('commitLanguage', input.language)
    }
    if (input.style === 'conventional' || input.style === 'concise' || input.style === 'detailed') {
      await orca.settings.set('commitStyle', input.style)
    }
    if (input.extraPrompt !== undefined) {
      await orca.settings.set('commitExtraPrompt', String(input.extraPrompt).slice(0, 1000))
    }
    const [settings, agents] = await Promise.all([readSettings(orca), detectAvailableAgents()])
    return {
      config: extractAiConfig(settings),
      agents
    }
  })

  handle('scm.ai.suggestCommit', async (input, ctx) => {
    const authorized = await authorizeRepoPath(orca, input.repoPath)
    const settings = await readSettings(orca)
    const agent = input.agent && VALID_AGENTS.has(input.agent) ? input.agent : settings.commitAgent
    const model = input.model !== undefined ? input.model : settings.commitModel
    const effort = input.effort !== undefined ? validateEffortLevel(input.effort) : settings.commitEffort
    const language =
      input.language && VALID_LANGUAGES.has(input.language) ? input.language : settings.commitLanguage
    const style = input.style ?? settings.commitStyle

    const context = await getCommitDiffContext(authorized)
    return generateCommitMessage({
      agent,
      model,
      effort,
      context,
      language,
      clientLocale: input.clientLocale,
      style,
      extraPrompt: settings.commitExtraPrompt,
      cwd: authorized,
      signal: ctx?.signal
    })
  })

  // ---------------- Host Authentication & Provider Mapping ----------------

  handle('scm.hosts.list', async (input) => {
    return buildHostsInfo(orca, { refresh: Boolean(input?.refresh) })
  })

  handle('scm.hosts.save', async (input) => {
    const hostKey = normalizeHostKey(input.host)
    if (!hostKey) {
      throw new GitCommandError('Host name cannot be empty.')
    }
    const provider: HostingProvider = input.provider === 'github' ? 'github' : 'gitlab'
    const authMode: HostAuthMode =
      input.authMode === 'cli' || input.authMode === 'pat' ? input.authMode : 'auto'

    const apiBaseUrl = (input.apiBaseUrl || '').trim()
    if (apiBaseUrl && !/^https?:\/\//i.test(apiBaseUrl)) {
      throw new GitCommandError('API Base URL must start with https:// or http://')
    }

    const tokenInput = typeof input.token === 'string' ? input.token.trim() : ''

    await withKeyLock(STORAGE_HOST_CONFIGS, async () => {
      await withKeyLock(`${SECRET_HOST_TOKEN_PREFIX}${hostKey}`, async () => {
        const existingToken = await readHostToken(orca, hostKey)
        const willHavePat = Boolean(tokenInput || existingToken)
        if (apiBaseUrl && /^http:\/\//i.test(apiBaseUrl) && (willHavePat || authMode === 'pat')) {
          throw new GitCommandError(
            'Plaintext http:// API Base URLs are not allowed when using a Personal Access Token. Use https://.'
          )
        }

        if (tokenInput) {
          const protection = await getSecretsProtectionStatus(orca)
          if (protection !== 'os-keyring') {
            throw new GitCommandError(
              'OS keyring encryption is unavailable on this system. Please authenticate via gh/glab CLI instead.'
            )
          }
          await orca.secrets.set(`${SECRET_HOST_TOKEN_PREFIX}${hostKey}`, tokenInput)
        }

        try {
          const configs = await readHostConfigs(orca, { strict: true })
          configs[hostKey] = {
            host: hostKey,
            provider,
            authMode,
            apiBaseUrl: apiBaseUrl === defaultApiBaseUrl(hostKey, provider) ? '' : apiBaseUrl,
            insecureTls: Boolean(input.insecureTls),
            caFilePath: (input.caFilePath || '').trim()
          }
          await writeHostConfigs(orca, configs)
        } catch (cfgErr) {
          if (tokenInput) {
            if (existingToken) {
              await orca.secrets.set(`${SECRET_HOST_TOKEN_PREFIX}${hostKey}`, existingToken).catch(() => undefined)
            } else {
              await orca.secrets.delete(`${SECRET_HOST_TOKEN_PREFIX}${hostKey}`).catch(() => undefined)
            }
          }
          throw cfgErr
        }
      })
    })

    clearHostCaches(hostKey)
    await broadcastRefresh(false).catch(() => undefined)
    return buildHostsInfo(orca, { refresh: true })
  })

  handle('scm.hosts.deleteToken', async ({ host }) => {
    const hostKey = normalizeHostKey(host)
    if (!hostKey) {
      throw new GitCommandError('Host name cannot be empty.')
    }
    await withKeyLock(`${SECRET_HOST_TOKEN_PREFIX}${hostKey}`, async () => {
      await orca.secrets.delete(`${SECRET_HOST_TOKEN_PREFIX}${hostKey}`)
    })
    clearHostCaches(hostKey)
    return buildHostsInfo(orca, { refresh: true })
  })

  handle('scm.hosts.test', async ({ host }, ctx) => {
    const hostKey = normalizeHostKey(host)
    const configs = await readHostConfigs(orca)
    const wsState = await scanWorkspaceState(orca, { forceRescan: false })
    let inferredProvider: HostingProvider = 'gitlab'
    let sampleRepoPath = ''
    for (const repo of wsState.repos) {
      for (const r of repo.remotes) {
        if (normalizeHostKey(r.host) === hostKey) {
          if (r.provider === 'github') inferredProvider = 'github'
          sampleRepoPath = repo.path
          break
        }
      }
    }
    const cfg: HostAuthConfig = configs[hostKey] ?? {
      host: hostKey,
      provider: inferredProvider,
      authMode: 'auto',
      apiBaseUrl: '',
      insecureTls: false,
      caFilePath: ''
    }
    const [token, gitCa] = await Promise.all([
      readHostToken(orca, hostKey),
      sampleRepoPath ? getGitSslCaInfo(sampleRepoPath, `https://${hostKey}`) : Promise.resolve(null)
    ])
    const hostCtx = await resolveHostContext({
      config: cfg,
      token,
      gitCaFilePath: gitCa,
      forceRefreshCli: true
    })
    return testHostConnection(hostCtx, ctx?.signal)
  })

  // ---------------- Merge Requests / Pull Requests ----------------

  handle('scm.mr.list', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    return listMergeRequests(hostCtx, {
      remoteName: remote.name,
      repoSlug: remote.repoSlug,
      state: input.state,
      scope: input.scope,
      assignee: input.assignee,
      milestone: input.milestone,
      search: input.search,
      signal: ctx?.signal
    })
  })

  handle('scm.mr.detail', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    return getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
  })

  handle('scm.mr.meta', async (input, ctx) => {
    const { authorizedPath, remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    const provider = remote.provider as HostingProvider
    const [branchesList, defaultBranch, templates, hostingMeta] = await Promise.all([
      listBranches(authorizedPath),
      getDefaultBranchName(authorizedPath, remote.name),
      detectMrTemplates(authorizedPath, provider),
      fetchHostingMeta(hostCtx, { repoSlug: remote.repoSlug, signal: ctx?.signal })
    ])

    const currentBranch = branchesList.find((b) => b.isCurrent)?.shortName || defaultBranch
    const sourceBranch = input.sourceBranch || currentBranch
    const targetBranch = input.targetBranch || defaultBranch
    const uniqueBranches = Array.from(new Set(branchesList.map((b) => b.shortName))).slice(0, 200)

    let compare = { unpushedCommits: 0, aheadOfTarget: 0, fileCount: 0 }
    if (branchesList.length > 0) {
      compare = await getBranchCompareContext(authorizedPath, {
        targetBranch,
        sourceBranch,
        remoteName: remote.name,
        maxDiffChars: 1_000
      })
    }

    return {
      provider,
      host: remote.host,
      remoteName: remote.name,
      repoSlug: remote.repoSlug,
      defaultBranch,
      currentBranch,
      branches: uniqueBranches,
      unpushedCommits: compare.unpushedCommits,
      aheadOfTarget: compare.aheadOfTarget,
      changedFilesCount: compare.fileCount,
      templates,
      members: hostingMeta.members,
      milestones: hostingMeta.milestones,
      labels: hostingMeta.labels,
      authMode: hostCtx.effectiveMode,
      currentUser: hostingMeta.currentUser
    }
  })

  handle('scm.mr.create', async (input, ctx) => {
    if (!input.title?.trim()) {
      throw new GitCommandError('Title cannot be empty.')
    }
    if (!input.sourceBranch?.trim() || !input.targetBranch?.trim()) {
      throw new GitCommandError('Source and target branches are required.')
    }
    if (input.sourceBranch === input.targetBranch) {
      throw new GitCommandError('Source branch and target branch must be different.')
    }

    const { authorizedPath, remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )

    let pushed = false
    if (input.pushBeforeCreate) {
      await pushBranchToRemote(authorizedPath, remote.name, input.sourceBranch)
      pushed = true
    }

    const mr = await createMergeRequest(hostCtx, {
      repoSlug: remote.repoSlug,
      input,
      signal: ctx?.signal
    })
    clearHostCaches(remote.host)

    return {
      mr,
      pushed,
      message: `Created ${mr.displayId} (${mr.sourceBranch} -> ${mr.targetBranch}).`
    }
  })

  handle('scm.mr.comment', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    await postMergeRequestComment(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      body: input.body,
      discussionId: input.discussionId,
      inline: input.inline,
      signal: ctx?.signal
    })
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    return { ok: true, message: 'Posted comment.', detail }
  })

  handle('scm.mr.resolveDiscussion', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    await resolveMergeRequestDiscussion(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      discussionId: input.discussionId,
      resolved: input.resolved,
      signal: ctx?.signal
    })
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    return {
      ok: true,
      message: input.resolved ? 'Resolved discussion.' : 'Reopened discussion.',
      detail
    }
  })

  handle('scm.mr.approve', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    const msg = await approveMergeRequest(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      revoke: Boolean(input.revoke),
      signal: ctx?.signal
    })
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    clearHostCaches(remote.host)
    return { ok: true, message: msg, detail }
  })

  handle('scm.mr.setState', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    const msg = await setMergeRequestState(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      state: input.state,
      signal: ctx?.signal
    })
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    clearHostCaches(remote.host)
    return { ok: true, message: msg, detail }
  })

  handle('scm.mr.requestChanges', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    const msg = await requestChangesMergeRequest(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      body: input.body,
      signal: ctx?.signal
    })
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    return { ok: true, message: msg, detail }
  })

  handle('scm.mr.merge', async (input, ctx) => {
    const { remote, ctx: hostCtx } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    const preDetail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    const msg = await mergeMergeRequest(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      strategy: input.strategy,
      deleteSourceBranch: input.deleteSourceBranch,
      expectedHeadSha: input.expectedHeadSha || preDetail.headSha,
      sourceBranch: preDetail.sourceBranch,
      isCrossFork: preDetail.isCrossFork,
      signal: ctx?.signal
    })
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    clearHostCaches(remote.host)
    return { ok: true, message: msg, detail }
  })

  handle('scm.mr.checkout', async (input) => {
    const { authorizedPath, remote } = await resolveRepoHostingContext(
      orca,
      input.repoPath,
      input.remoteName
    )
    const res = await checkoutMrBranch(authorizedPath, {
      provider: remote.provider as HostingProvider,
      remoteName: remote.name,
      number: input.number,
      sourceBranch: input.sourceBranch,
      isCrossFork: input.isCrossFork,
      stashFirst: Boolean(input.stashFirst)
    })

    let worktreeWorkspaceId: string | null = null
    if (res.status === 'used_in_worktree' && res.worktreePath) {
      const { allWorkspaces } = await resolveActiveWorkspace(orca)
      const wtKey = pathKey(res.worktreePath)
      const matchedWs = allWorkspaces.find((w) => w.path && pathKey(w.path) === wtKey)
      if (matchedWs) worktreeWorkspaceId = matchedWs.id
    }

    if (res.status === 'checked_out') {
      const fb = await buildSingleRepoResult(orca, authorizedPath, res.message)
      return {
        ...res,
        worktreeWorkspaceId,
        repo: fb.repo
      }
    }

    return {
      ...res,
      worktreeWorkspaceId
    }
  })

  handle('scm.mr.needsReviewSummary', async (input, ctx) => {
    const [wsState, hostConfigs] = await Promise.all([
      scanWorkspaceState(orca, { forceRescan: false }),
      readHostConfigs(orca)
    ])

    const hostContexts = new Map<string, ResolvedHostContext>()
    const seenHosts = new Map<string, { provider: HostingProvider; sampleRepoPath: string }>()
    for (const repo of wsState.repos) {
      for (const remote of repo.remotes) {
        if (remote.provider !== 'gitlab' && remote.provider !== 'github') continue
        const hostKey = normalizeHostKey(remote.host)
        if (!seenHosts.has(hostKey)) {
          seenHosts.set(hostKey, { provider: remote.provider, sampleRepoPath: repo.path })
        }
      }
    }

    await Promise.all(
      Array.from(seenHosts.entries()).map(async ([hostKey, info]) => {
        const cfg: HostAuthConfig = hostConfigs[hostKey] ?? {
          host: hostKey,
          provider: info.provider,
          authMode: 'auto',
          apiBaseUrl: '',
          insecureTls: false,
          caFilePath: ''
        }
        const [token, gitCa] = await Promise.all([
          readHostToken(orca, hostKey),
          getGitSslCaInfo(info.sampleRepoPath, `https://${hostKey}`)
        ])
        const hCtx = await resolveHostContext({ config: cfg, token, gitCaFilePath: gitCa })
        hostContexts.set(hostKey, hCtx)
      })
    )

    return fetchNeedsReviewSummary({
      repos: wsState.repos,
      hostContexts,
      refresh: Boolean(input?.refresh),
      signal: ctx?.signal
    })
  })

  handle('scm.ai.draftMr', async (input, ctx) => {
    const [settings, { authorizedPath, remote }] = await Promise.all([
      readSettings(orca),
      resolveRepoHostingContext(orca, input.repoPath, input.remoteName)
    ])
    const compare = await getBranchCompareContext(authorizedPath, {
      targetBranch: input.targetBranch,
      sourceBranch: input.sourceBranch,
      remoteName: remote.name
    })
    return generateMrDraft({
      agent: settings.commitAgent,
      model: settings.commitModel,
      effort: settings.commitEffort,
      context: compare,
      templateContent: input.templateContent,
      language: settings.commitLanguage,
      clientLocale: input.clientLocale,
      extraPrompt: settings.commitExtraPrompt,
      cwd: authorizedPath,
      signal: ctx?.signal
    })
  })

  handle('scm.ai.reviewMr', async (input, ctx) => {
    const [settings, { authorizedPath, remote, ctx: hostCtx }] = await Promise.all([
      readSettings(orca),
      resolveRepoHostingContext(orca, input.repoPath, input.remoteName)
    ])
    const detail = await getMergeRequestDetail(hostCtx, {
      repoSlug: remote.repoSlug,
      number: input.number,
      signal: ctx?.signal
    })
    return generateMrReview({
      agent: settings.commitAgent,
      model: settings.commitModel,
      effort: settings.commitEffort,
      detail,
      language: settings.commitLanguage,
      clientLocale: input.clientLocale,
      extraPrompt: settings.commitExtraPrompt,
      cwd: authorizedPath,
      signal: ctx?.signal
    })
  })

  void GitCommandError
}

export function deactivate(): void {
  clearRefreshTimer()
  cachedDiscovery = null
}
