export type GitProvider = 'gitlab' | 'github' | 'bitbucket' | 'azure' | 'git'

export type RepoOperationState = 'clean' | 'merging' | 'rebasing' | 'cherry-picking' | 'reverting'

export type FileChangeStatus = 'M' | 'A' | 'D' | 'R' | 'C' | 'T' | 'U'

export type RemoteInfo = {
  name: string
  fetchUrl: string
  pushUrl: string
  provider: GitProvider
  host: string
  repoSlug: string
  webUrl: string | null
}

export type FileChange = {
  path: string
  origPath?: string
  status: FileChangeStatus
  section: 'staged' | 'unstaged' | 'untracked' | 'conflict'
  xy: string
}

export type RepoSnapshot = {
  id: string
  name: string
  path: string
  relativePath: string
  pinned: boolean
  branch: string
  detached: boolean
  unborn: boolean
  oid: string | null
  upstream: string | null
  ahead: number
  behind: number
  state: RepoOperationState
  remotes: RemoteInfo[]
  primaryProvider: GitProvider
  webUrl: string | null
  newMrUrl: string | null
  staged: FileChange[]
  unstaged: FileChange[]
  untracked: FileChange[]
  conflicts: FileChange[]
  totalChanges: number
  error?: string
}

export type WorkspaceInfo = {
  workspaceId: string | null
  displayName: string
  path: string | null
  isLocal: boolean
  hostId: string | null
}

export type CommitAgentId = 'auto' | 'claude' | 'codex' | 'agy' | 'codewhale' | 'gemini' | 'opencode'

export type CommitLanguage =
  | 'auto'
  | 'en'
  | 'zh'
  | 'zh-Hant'
  | 'ko'
  | 'ja'
  | 'es'
  | 'fr'
  | 'pt'
  | 'ru'
  | 'tr'
  | 'de'
  | 'vi'

export type CommitStyle = 'conventional' | 'concise' | 'detailed'

export type CommitEffort = string

export type EffortOption = {
  id: string
  label: string
}

export type ModelOption = {
  id: string
  label: string
  efforts?: EffortOption[]
}

export type CommitAiConfig = {
  uiLanguage: CommitLanguage
  agent: CommitAgentId
  model: string
  effort: CommitEffort
  language: CommitLanguage
  style: CommitStyle
  extraPrompt: string
}

export type AgentOption = {
  id: Exclude<CommitAgentId, 'auto'>
  label: string
  available: boolean
  suggestedModels: ModelOption[]
  supportedEfforts: EffortOption[]
}

export type CommitAiInfo = {
  config: CommitAiConfig
  agents: AgentOption[]
}

export type CommitSuggestionResult = {
  message: string
  agentUsed: string
  modelUsed: string
  effortUsed: string | null
  scope: 'staged' | 'working'
  fileCount: number
}

export type ScmSettings = {
  scanDepth: number
  ignoredDirs: string
  autoRefreshSeconds: number
  showCleanRepos: boolean
  defaultViewMode: 'list' | 'tree'
  uiLanguage: CommitLanguage
  commitAgent: CommitAgentId
  commitModel: string
  commitEffort: CommitEffort
  commitLanguage: CommitLanguage
  commitStyle: CommitStyle
  commitExtraPrompt: string
}

export type ScmWorkspaceState = {
  workspace: WorkspaceInfo
  settings: ScmSettings
  repos: RepoSnapshot[]
  totalChanges: number
  totalConflicts: number
  scannedAt: number
}

export type DiffLine = {
  type: 'meta' | 'hunk' | 'add' | 'del' | 'context'
  text: string
  oldLine: number | null
  newLine: number | null
}

export type DiffResult = {
  repoPath: string
  filePath: string
  staged: boolean
  binary: boolean
  truncated: boolean
  isEmpty: boolean
  additions: number
  deletions: number
  lines: DiffLine[]
}

export type BranchInfo = {
  name: string
  shortName: string
  isCurrent: boolean
  isRemote: boolean
  remoteName: string | null
  upstream: string | null
  ahead: number
  behind: number
  commitHash: string
  commitSubject: string
  commitDate: string
}

export type StashEntry = {
  ref: string
  message: string
  relativeDate: string
}

export type CommitEntry = {
  hash: string
  shortHash: string
  author: string
  relativeDate: string
  subject: string
  refs: string[]
  webUrl: string | null
}

export type CommitDetail = {
  hash: string
  shortHash: string
  author: string
  authorEmail: string
  date: string
  subject: string
  body: string
  files: { path: string; status: string; additions: number; deletions: number }[]
  diffLines: DiffLine[]
  truncated: boolean
  webUrl: string | null
}

export type ActionFeedback = {
  ok: true
  message: string
  repo?: RepoSnapshot
}

export type ScmUiState = {
  collapsedRepos: Record<string, boolean>
  drafts: Record<string, string>
  viewMode?: 'list' | 'tree'
  onlyChanged?: boolean
  providerFilter?: 'all' | GitProvider
}

declare module 'orca' {
  interface PluginRequests {
    'scm.getWorkspaceState': { input?: { forceRescan?: boolean }; output: ScmWorkspaceState }
    'scm.refreshRepo': { input: { repoPath: string }; output: RepoSnapshot }
    'scm.pinRepo': { input: { repoPath: string }; output: ScmWorkspaceState }
    'scm.unpinRepo': { input: { repoPath: string }; output: ScmWorkspaceState }
    'scm.stage': { input: { repoPath: string; paths: string[] }; output: ActionFeedback }
    'scm.unstage': { input: { repoPath: string; paths: string[] }; output: ActionFeedback }
    'scm.stageAll': { input: { repoPath: string }; output: ActionFeedback }
    'scm.unstageAll': { input: { repoPath: string }; output: ActionFeedback }
    'scm.discard': {
      input: { repoPath: string; entries: { path: string; untracked: boolean }[] }
      output: ActionFeedback
    }
    'scm.commit': {
      input: { repoPath: string; message: string; amend?: boolean; pushAfter?: boolean }
      output: ActionFeedback
    }
    'scm.pull': { input: { repoPath: string; rebase?: boolean }; output: ActionFeedback }
    'scm.push': { input: { repoPath: string; setUpstream?: boolean }; output: ActionFeedback }
    'scm.fetch': { input: { repoPath: string }; output: ActionFeedback }
    'scm.sync': { input: { repoPath: string }; output: ActionFeedback }
    'scm.fetchAll': { output: { fetched: number; failed: string[]; state: ScmWorkspaceState } }
    'scm.diff': {
      input: { repoPath: string; filePath: string; staged: boolean; untracked?: boolean }
      output: DiffResult
    }
    'scm.openFile': { input: { repoPath: string; filePath: string }; output: { opened: boolean; message?: string } }
    'scm.branches.list': { input: { repoPath: string }; output: { branches: BranchInfo[] } }
    'scm.branches.switch': {
      input: { repoPath: string; name: string; isRemote?: boolean }
      output: ActionFeedback
    }
    'scm.branches.create': {
      input: { repoPath: string; name: string; startPoint?: string }
      output: ActionFeedback
    }
    'scm.branches.delete': {
      input: { repoPath: string; name: string; force?: boolean }
      output: ActionFeedback
    }
    'scm.stashes.list': { input: { repoPath: string }; output: { stashes: StashEntry[] } }
    'scm.stashes.create': {
      input: { repoPath: string; message?: string; includeUntracked?: boolean }
      output: ActionFeedback
    }
    'scm.stashes.apply': {
      input: { repoPath: string; ref: string; pop: boolean }
      output: ActionFeedback
    }
    'scm.stashes.drop': { input: { repoPath: string; ref: string }; output: ActionFeedback }
    'scm.commits.list': { input: { repoPath: string; limit?: number }; output: { commits: CommitEntry[] } }
    'scm.commits.detail': { input: { repoPath: string; hash: string }; output: CommitDetail }
    'scm.uiState.get': { output: ScmUiState }
    'scm.uiState.save': { input: ScmUiState; output: { ok: true } }
    'scm.ai.info': { input?: { refreshModels?: boolean }; output: CommitAiInfo }
    'scm.ai.saveConfig': { input: Partial<CommitAiConfig>; output: CommitAiInfo }
    'scm.ai.suggestCommit': {
      input: {
        repoPath: string
        agent?: CommitAgentId
        model?: string
        effort?: CommitEffort
        language?: CommitLanguage
        clientLocale?: string
        style?: CommitStyle
      }
      output: CommitSuggestionResult
    }
  }

  interface PluginPanelEvents {
    'scm.stateUpdated': ScmWorkspaceState
    'scm.toast': { tone: 'info' | 'success' | 'warning' | 'error'; message: string }
  }
}
