export type GitProvider = 'gitlab' | 'github' | 'bitbucket' | 'azure' | 'git'

export type HostingProvider = 'gitlab' | 'github'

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

export type HostAuthMode = 'auto' | 'cli' | 'pat'

export type HostAuthConfig = {
  host: string
  provider: HostingProvider
  authMode: HostAuthMode
  apiBaseUrl: string
  insecureTls: boolean
  caFilePath: string
}

export type HostAuthStatus = HostAuthConfig & {
  cliTool: 'glab' | 'gh'
  cliAvailable: boolean
  cliAuthenticated: boolean
  cliUser: string | null
  hasToken: boolean
  tokenMask: string | null
  effectiveMode: 'cli' | 'pat' | 'none'
  effectiveUser: string | null
  repos: string[]
  error: string | null
}

export type HostsInfoResult = {
  protectionStatus: 'os-keyring' | 'unavailable'
  hosts: HostAuthStatus[]
}

export type MrStateFilter = 'open' | 'merged' | 'closed' | 'all'
export type MrScopeFilter = 'all' | 'assigned_to_me' | 'created_by_me' | 'review_requested'
export type MrCiStatus = 'passed' | 'failed' | 'running' | 'pending' | 'none'
export type MergeStrategy = 'merge' | 'squash' | 'rebase'

export type MrPerson = {
  id: string
  username: string
  name: string
}

export type MrReviewerStatus = {
  username: string
  name: string
  state: 'approved' | 'changes_requested' | 'pending'
  isMe: boolean
}

export type MrSummary = {
  id: string
  number: number
  displayId: string
  provider: HostingProvider
  host: string
  repoSlug: string
  title: string
  state: 'open' | 'merged' | 'closed'
  draft: boolean
  sourceBranch: string
  targetBranch: string
  sourceRepoSlug: string | null
  isCrossFork: boolean
  author: string
  assignees: string[]
  reviewers: string[]
  milestone: string | null
  labels: string[]
  webUrl: string
  createdAt: string
  updatedAt: string
  ciStatus: MrCiStatus
  approvalsCount: number
  approvalsRequired: number
  approvedByMe: boolean
  unresolvedCount: number
  hasConflicts: boolean
  mergeable: boolean
  mergeStatusText: string
  headSha: string
}

export type MrCommentItem = {
  id: string
  author: string
  body: string
  createdAt: string
  isSystem: boolean
}

export type MrDiscussionThread = {
  id: string
  resolvable: boolean
  resolved: boolean
  isInline: boolean
  filePath: string | null
  oldPath: string | null
  oldLine: number | null
  newLine: number | null
  comments: MrCommentItem[]
}

export type MrDiffFile = {
  path: string
  oldPath: string
  status: 'A' | 'M' | 'D' | 'R'
  additions: number
  deletions: number
  binary: boolean
  truncated: boolean
  lines: DiffLine[]
}

export type MrCommitItem = {
  sha: string
  shortSha: string
  subject: string
  author: string
  createdAt: string
}

export type MrCiCheckItem = {
  name: string
  status: MrCiStatus
  webUrl: string | null
}

export type MrDetail = MrSummary & {
  description: string
  baseSha: string | null
  startSha: string | null
  currentUser: string | null
  canApprove: boolean
  reviewerStatuses: MrReviewerStatus[]
  ciChecks: MrCiCheckItem[]
  discussions: MrDiscussionThread[]
  files: MrDiffFile[]
  commits: MrCommitItem[]
}

export type MrTemplateOption = {
  name: string
  path: string
  content: string
}

export type MrMetaOptions = {
  provider: HostingProvider
  host: string
  remoteName: string
  repoSlug: string
  defaultBranch: string
  currentBranch: string
  branches: string[]
  unpushedCommits: number
  aheadOfTarget: number
  changedFilesCount: number
  templates: MrTemplateOption[]
  members: MrPerson[]
  milestones: { id: string; title: string }[]
  labels: string[]
  authMode: 'cli' | 'pat' | 'none'
  currentUser: string | null
}

export type CreateMrInput = {
  repoPath: string
  remoteName?: string
  sourceBranch: string
  targetBranch: string
  title: string
  description: string
  draft?: boolean
  squash?: boolean
  deleteSourceBranch?: boolean
  pushBeforeCreate?: boolean
  reviewerUsernames?: string[]
  assigneeUsernames?: string[]
  milestone?: string | null
  labels?: string[]
}

export type CreateMrResult = {
  mr: MrSummary
  pushed: boolean
  message: string
}

export type MrListResult = {
  provider: HostingProvider
  host: string
  remoteName: string
  repoSlug: string
  authMode: 'cli' | 'pat' | 'none'
  currentUser: string | null
  items: MrSummary[]
  assignees: string[]
  milestones: string[]
}

export type MrCheckoutResult = {
  status: 'checked_out' | 'dirty' | 'used_in_worktree'
  branch: string
  message: string
  worktreePath: string | null
  worktreeWorkspaceId: string | null
  repo?: RepoSnapshot
}

export type NeedsReviewSummary = {
  totalNeedsReview: number
  byRepo: Record<
    string,
    {
      needsReviewCount: number
      openCount: number
      currentBranchMr: {
        number: number
        displayId: string
        title: string
        ciStatus: MrCiStatus
        webUrl: string
        remoteName: string
      } | null
    }
  >
  errors: string[]
}

export type AiMrDraftResult = {
  title: string
  description: string
  agentUsed: string
  modelUsed: string
  effortUsed: string | null
  commitCount: number
  fileCount: number
}

export type AiReviewFinding = {
  severity: 'high' | 'medium' | 'low' | 'info'
  file: string | null
  line: number | null
  title: string
  body: string
}

export type AiMrReviewResult = {
  summary: string
  findings: AiReviewFinding[]
  rawFallback: string | null
  agentUsed: string
  modelUsed: string
  effortUsed: string | null
}

export type ScmUiState = {
  collapsedRepos: Record<string, boolean>
  drafts: Record<string, string>
  mrDrafts?: Record<string, { title: string; description: string }>
  viewMode?: 'list' | 'tree'
  onlyChanged?: boolean
  providerFilter?: 'all' | 'needs-review' | GitProvider
  diffWrap?: boolean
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
    'scm.openWorktree': { input: { workspaceId: string }; output: { opened: boolean; message?: string } }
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
    'scm.hosts.list': { input?: { refresh?: boolean }; output: HostsInfoResult }
    'scm.hosts.save': {
      input: {
        host: string
        provider: HostingProvider
        authMode: HostAuthMode
        apiBaseUrl?: string
        insecureTls?: boolean
        caFilePath?: string
        token?: string
      }
      output: HostsInfoResult
    }
    'scm.hosts.deleteToken': { input: { host: string }; output: HostsInfoResult }
    'scm.hosts.test': { input: { host: string }; output: { ok: boolean; user: string | null; mode: 'cli' | 'pat' | 'none'; message: string } }
    'scm.mr.list': {
      input: {
        repoPath: string
        remoteName?: string
        state?: MrStateFilter
        scope?: MrScopeFilter
        assignee?: string
        milestone?: string
        search?: string
      }
      output: MrListResult
    }
    'scm.mr.detail': {
      input: { repoPath: string; remoteName?: string; number: number }
      output: MrDetail
    }
    'scm.mr.meta': {
      input: { repoPath: string; remoteName?: string; sourceBranch?: string; targetBranch?: string }
      output: MrMetaOptions
    }
    'scm.mr.create': { input: CreateMrInput; output: CreateMrResult }
    'scm.mr.comment': {
      input: {
        repoPath: string
        remoteName?: string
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
      }
      output: { ok: true; message: string; detail: MrDetail }
    }
    'scm.mr.resolveDiscussion': {
      input: {
        repoPath: string
        remoteName?: string
        number: number
        discussionId: string
        resolved: boolean
      }
      output: { ok: true; message: string; detail: MrDetail }
    }
    'scm.mr.approve': {
      input: { repoPath: string; remoteName?: string; number: number; revoke?: boolean }
      output: { ok: true; message: string; detail: MrDetail }
    }
    'scm.mr.requestChanges': {
      input: { repoPath: string; remoteName?: string; number: number; body: string }
      output: { ok: true; message: string; detail: MrDetail }
    }
    'scm.mr.merge': {
      input: {
        repoPath: string
        remoteName?: string
        number: number
        strategy: MergeStrategy
        deleteSourceBranch: boolean
        expectedHeadSha: string
      }
      output: { ok: true; message: string; detail: MrDetail }
    }
    'scm.mr.setState': {
      input: {
        repoPath: string
        remoteName?: string
        number: number
        state: 'closed' | 'open'
      }
      output: { ok: true; message: string; detail: MrDetail }
    }
    'scm.mr.checkout': {
      input: {
        repoPath: string
        remoteName?: string
        number: number
        sourceBranch: string
        isCrossFork: boolean
        stashFirst?: boolean
      }
      output: MrCheckoutResult
    }
    'scm.mr.needsReviewSummary': {
      input?: { refresh?: boolean }
      output: NeedsReviewSummary
    }
    'scm.ai.draftMr': {
      input: {
        repoPath: string
        remoteName?: string
        sourceBranch: string
        targetBranch: string
        templateContent?: string
        clientLocale?: string
      }
      output: AiMrDraftResult
    }
    'scm.ai.reviewMr': {
      input: {
        repoPath: string
        remoteName?: string
        number: number
        clientLocale?: string
      }
      output: AiMrReviewResult
    }
  }

  interface PluginPanelEvents {
    'scm.stateUpdated': ScmWorkspaceState
    'scm.toast': { tone: 'info' | 'success' | 'warning' | 'error'; message: string }
  }
}
