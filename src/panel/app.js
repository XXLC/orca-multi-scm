import { resolveUiLanguage, t } from './i18n.js'
import { createMrController, getHostingRemotes } from './mr-ui.js'
import {
  buildFileTree,
  createSvgIconNode,
  filterBranches,
  filterRepos,
  pluginRequest,
  providerLabel,
  setIconContent,
  splitFilePath
} from './tree.js'

const state = {
  workspaceState: null,
  lastWorkspaceScannedAt: 0,
  uiState: {
    collapsedRepos: {},
    drafts: {},
    viewMode: null,
    onlyChanged: false,
    providerFilter: 'all'
  },
  searchQuery: '',
  loading: true,
  busyRepos: new Set(),
  suggestingRepos: new Set(),
  aiInfo: null,
  activeTabs: new Map(), // repoId -> 'changes' | 'branches' | 'stashes' | 'commits' | 'mrs'
  amendByRepo: new Map(), // repoId -> boolean
  branchSearchByRepo: new Map(), // repoId -> string
  branchCreateInputByRepo: new Map(), // repoId -> string
  stashInputByRepo: new Map(), // repoId -> string
  tabData: new Map(), // repoId -> { branches?, stashes?, commits?, loadingTabs?, errorTabs? }
  tabReqGen: new Map(), // `${repoId}:${tab}` -> number
  diffReqSeq: 0,
  confirmAction: null,
  toastTimer: null,
  saveUiTimer: null
}

const el = {
  workspaceTitle: document.getElementById('workspace-title'),
  workspaceSummary: document.getElementById('workspace-summary'),
  btnRefresh: document.getElementById('btn-refresh'),
  btnFetchAll: document.getElementById('btn-fetch-all'),
  btnViewMode: document.getElementById('btn-view-mode'),
  btnOnlyChanged: document.getElementById('btn-only-changed'),
  btnHostAuth: document.getElementById('btn-host-auth'),
  btnAiConfig: document.getElementById('btn-ai-config'),
  btnPinRepo: document.getElementById('btn-pin-repo'),
  searchInput: document.getElementById('search-input'),
  providerTabs: document.getElementById('provider-tabs'),
  chipNeedsReview: document.getElementById('chip-needs-review'),
  mrOverlay: document.getElementById('mr-overlay'),
  mrOverlayShell: document.getElementById('mr-overlay-shell'),
  hostsModal: document.getElementById('hosts-modal'),
  hostsModalTitle: document.getElementById('hosts-modal-title'),
  hostsModalClose: document.getElementById('hosts-modal-close'),
  hostsModalBody: document.getElementById('hosts-modal-body'),
  hostsRefresh: document.getElementById('hosts-refresh'),
  hostsDone: document.getElementById('hosts-done'),
  confirmBar: document.getElementById('confirm-bar'),
  confirmText: document.getElementById('confirm-text'),
  confirmOk: document.getElementById('confirm-ok'),
  confirmCancel: document.getElementById('confirm-cancel'),
  toastBar: document.getElementById('toast-bar'),
  repoList: document.getElementById('repo-list'),
  pinModal: document.getElementById('pin-modal'),
  pinModalTitle: document.getElementById('pin-modal-title'),
  pinModalClose: document.getElementById('pin-modal-close'),
  pinPathLabel: document.getElementById('pin-path-label'),
  pinPathInput: document.getElementById('pin-path-input'),
  pinPathHint: document.getElementById('pin-path-hint'),
  pinError: document.getElementById('pin-error'),
  pinCancel: document.getElementById('pin-cancel'),
  pinSubmit: document.getElementById('pin-submit'),
  aiModal: document.getElementById('ai-modal'),
  aiModalTitle: document.getElementById('ai-modal-title'),
  aiModalClose: document.getElementById('ai-modal-close'),
  aiUiLangLabel: document.getElementById('ai-ui-lang-label'),
  aiUiLangSelect: document.getElementById('ai-ui-lang-select'),
  aiAgentLabel: document.getElementById('ai-agent-label'),
  aiAgentSelect: document.getElementById('ai-agent-select'),
  aiModelPresetLabel: document.getElementById('ai-model-preset-label'),
  aiModelPreset: document.getElementById('ai-model-preset'),
  aiModelInputLabel: document.getElementById('ai-model-input-label'),
  aiModelInput: document.getElementById('ai-model-input'),
  aiEffortLabel: document.getElementById('ai-effort-label'),
  aiEffortSelect: document.getElementById('ai-effort-select'),
  aiLangLabel: document.getElementById('ai-lang-label'),
  aiLangSelect: document.getElementById('ai-lang-select'),
  aiStyleLabel: document.getElementById('ai-style-label'),
  aiStyleSelect: document.getElementById('ai-style-select'),
  aiExtraLabel: document.getElementById('ai-extra-label'),
  aiExtraInput: document.getElementById('ai-extra-input'),
  aiError: document.getElementById('ai-error'),
  aiRefreshModels: document.getElementById('ai-refresh-models'),
  aiCancel: document.getElementById('ai-cancel'),
  aiSave: document.getElementById('ai-save'),
  diffOverlay: document.getElementById('diff-overlay'),
  diffTitle: document.getElementById('diff-title'),
  diffSubtitle: document.getElementById('diff-subtitle'),
  diffActions: document.getElementById('diff-actions'),
  diffContent: document.getElementById('diff-content')
}

function getUiLanguageSetting() {
  return state.aiInfo?.config?.uiLanguage || state.workspaceState?.settings?.uiLanguage || 'auto'
}

function currentLang() {
  const orcaLocale = typeof orca !== 'undefined' && orca.locale ? orca.locale : navigator.language || 'en'
  return resolveUiLanguage(getUiLanguageSetting(), orcaLocale)
}

function getEffectiveCommitLocale() {
  const uiSetting = getUiLanguageSetting()
  if (uiSetting && uiSetting !== 'auto') return uiSetting
  return typeof orca !== 'undefined' && orca.locale ? orca.locale : navigator.language || 'en'
}

function tr(key, vars) {
  return t(currentLang(), key, vars)
}

function localizedRepoState(opState) {
  switch (opState) {
    case 'merging':
      return tr('stateMerging')
    case 'rebasing':
      return tr('stateRebasing')
    case 'cherry-picking':
      return tr('stateCherryPick')
    case 'reverting':
      return tr('stateReverting')
    default:
      return ''
  }
}

function applyStaticTranslations() {
  const lang = currentLang()
  document.documentElement.lang = lang

  el.btnRefresh.title = tr('tipRefreshAll')
  el.btnRefresh.setAttribute('aria-label', tr('tipRefreshAll'))
  el.btnFetchAll.title = tr('tipFetchAll')
  el.btnFetchAll.setAttribute('aria-label', tr('tipFetchAll'))
  el.btnAiConfig.title = tr('tipSettings')
  el.btnAiConfig.setAttribute('aria-label', tr('tipSettings'))
  el.btnHostAuth.title = tr('tipHostAuth')
  el.btnHostAuth.setAttribute('aria-label', tr('tipHostAuth'))
  el.btnPinRepo.title = tr('tipPinRepo')
  el.btnPinRepo.setAttribute('aria-label', tr('tipPinRepo'))

  el.searchInput.placeholder = tr('filterPlaceholder')
  const allChip = el.providerTabs.querySelector('[data-provider="all"]')
  const otherChip = el.providerTabs.querySelector('[data-provider="git"]')
  if (allChip) allChip.textContent = tr('filterAll')
  if (otherChip) otherChip.textContent = tr('filterOther')
  if (el.chipNeedsReview) {
    const nrCount = mrUi ? mrUi.getNeedsReviewTotalCount() : null
    el.chipNeedsReview.textContent =
      nrCount !== null ? tr('filterNeedsReviewCount', { count: nrCount }) : tr('filterNeedsReview')
  }

  el.confirmOk.textContent = tr('confirm')
  el.confirmCancel.textContent = tr('cancel')

  el.pinModalTitle.textContent = tr('pinModalTitle')
  el.pinModalClose.title = tr('close')
  el.pinPathLabel.textContent = tr('pinPathLabel')
  el.pinPathInput.placeholder = tr('pinPathPlaceholder')
  el.pinPathHint.textContent = tr('pinPathHint')
  el.pinCancel.textContent = tr('cancel')
  el.pinSubmit.textContent = tr('pinSubmit')

  el.aiModalTitle.textContent = tr('aiModalTitle')
  el.aiModalClose.title = tr('close')
  el.aiUiLangLabel.textContent = tr('uiLangLabel')
  el.aiAgentLabel.textContent = tr('aiAgentLabel')
  el.aiModelPresetLabel.textContent = tr('aiModelPresetLabel')
  el.aiModelInputLabel.textContent = tr('aiModelInputLabel')
  el.aiEffortLabel.textContent = tr('aiEffortLabel')
  el.aiLangLabel.textContent = tr('aiCommitLangLabel')
  el.aiStyleLabel.textContent = tr('aiStyleLabel')
  el.aiExtraLabel.textContent = tr('aiExtraLabel')
  el.aiExtraInput.placeholder = tr('aiExtraPlaceholder')
  el.aiRefreshModels.textContent = tr('aiReloadList')
  el.aiCancel.textContent = tr('cancel')
  el.aiSave.textContent = tr('aiSave')

  const uiAutoOpt = el.aiUiLangSelect.querySelector('option[value="auto"]')
  if (uiAutoOpt) uiAutoOpt.textContent = tr('langAutoOption')
  const commitAutoOpt = el.aiLangSelect.querySelector('option[value="auto"]')
  if (commitAutoOpt) commitAutoOpt.textContent = tr('langAutoOption')

  const styleOpts = el.aiStyleSelect.options
  for (const opt of styleOpts) {
    if (opt.value === 'conventional') opt.textContent = tr('styleConventional')
    if (opt.value === 'concise') opt.textContent = tr('styleConcise')
    if (opt.value === 'detailed') opt.textContent = tr('styleDetailed')
  }
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function makeIconBtn(iconName, title, onClick, extraClass = '') {
  const btn = document.createElement('button')
  btn.type = 'button'
  btn.className = `icon-btn ${extraClass}`.trim()
  btn.title = title
  btn.setAttribute('aria-label', title)
  setIconContent(btn, iconName)
  btn.addEventListener('click', (e) => {
    e.stopPropagation()
    void onClick(e)
  })
  return btn
}

function showToast(message, tone = 'info', durationMs = 3800) {
  if (state.toastTimer) clearTimeout(state.toastTimer)
  el.toastBar.textContent = message
  el.toastBar.className = `toast-bar toast-${tone}`
  if (durationMs > 0) {
    state.toastTimer = setTimeout(() => {
      el.toastBar.className = 'toast-bar hidden'
    }, durationMs)
  }
}

function askConfirm(message, onConfirm) {
  state.confirmAction = onConfirm
  el.confirmText.textContent = message
  el.confirmBar.classList.remove('hidden')
}

function hideConfirm() {
  state.confirmAction = null
  el.confirmBar.classList.add('hidden')
}

function scheduleSaveUiState() {
  if (state.saveUiTimer) clearTimeout(state.saveUiTimer)
  state.saveUiTimer = setTimeout(() => {
    void pluginRequest('scm.uiState.save', state.uiState).catch((err) => {
      showToast(`Failed to save panel UI state: ${err?.message || err}`, 'warning', 4500)
    })
  }, 300)
}

function isRepoExpanded(repo) {
  if (Object.prototype.hasOwnProperty.call(state.uiState.collapsedRepos, repo.id)) {
    return !state.uiState.collapsedRepos[repo.id]
  }
  const totalRepos = state.workspaceState?.repos?.length ?? 0
  if (totalRepos <= 3) return true
  return repo.totalChanges > 0
}

function setRepoExpanded(repoId, expanded) {
  state.uiState.collapsedRepos[repoId] = !expanded
  scheduleSaveUiState()
}

function updateSingleRepo(nextRepo) {
  if (!state.workspaceState || !nextRepo) return
  const idx = state.workspaceState.repos.findIndex((r) => r.id === nextRepo.id)
  if (idx >= 0) {
    state.workspaceState.repos[idx] = nextRepo
  }
  state.workspaceState.totalChanges = state.workspaceState.repos.reduce((s, r) => s + r.totalChanges, 0)
  state.workspaceState.totalConflicts = state.workspaceState.repos.reduce((s, r) => s + r.conflicts.length, 0)
  render()
}

function invalidateRepoRefsCache(repoId) {
  const existing = state.tabData.get(repoId)
  if (!existing) return
  const next = { ...existing }
  delete next.branches
  delete next.commits
  state.tabData.set(repoId, next)
}

function reloadActiveRefTabs() {
  const repos = state.workspaceState?.repos || []
  for (const repo of repos) {
    invalidateRepoRefsCache(repo.id)
    if (!isRepoExpanded(repo)) continue
    const tab = state.activeTabs.get(repo.id) || 'changes'
    if (tab === 'branches' || tab === 'commits') {
      void loadTabData(repo, tab, true)
    }
  }
}

function applyWorkspaceStateIfNewer(nextState) {
  if (!nextState) return false
  const ts = typeof nextState.scannedAt === 'number' ? nextState.scannedAt : 0
  if (ts > 0 && state.lastWorkspaceScannedAt > 0 && ts < state.lastWorkspaceScannedAt) {
    return false
  }
  if (ts > 0) state.lastWorkspaceScannedAt = ts
  state.workspaceState = nextState
  if (!state.uiState.viewMode) {
    state.uiState.viewMode = nextState.settings?.defaultViewMode || 'list'
  }
  return true
}

async function runRepoAction(repo, fn, options = {}) {
  if (state.busyRepos.has(repo.id)) return false
  state.busyRepos.add(repo.id)
  render()
  let ok = false
  try {
    const res = await fn()
    ok = true
    if (res && res.repo) {
      updateSingleRepo(res.repo)
    }
    if (res && res.message && !options.silent) {
      showToast(`${repo.name}: ${res.message}`, 'success')
    }
    if (options.invalidateRefs) {
      invalidateRepoRefsCache(repo.id)
    }
    const curTab = state.activeTabs.get(repo.id) || 'changes'
    if (options.reloadTab || (options.invalidateRefs && (curTab === 'branches' || curTab === 'commits'))) {
      await loadTabData(res?.repo || repo, curTab, true)
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    showToast(`${repo.name}: ${msg}`, 'error', 6000)
  } finally {
    state.busyRepos.delete(repo.id)
    render()
  }
  return ok
}

async function loadWorkspaceState(forceRescan = false) {
  state.loading = true
  renderTopbar()
  try {
    const ws = await pluginRequest('scm.getWorkspaceState', { forceRescan }, { timeoutMs: 60000 })
    applyWorkspaceStateIfNewer(ws)
    applyStaticTranslations()
  } catch (err) {
    showToast(tr('loadWsError', { error: err?.message || err }), 'error', 6000)
  } finally {
    state.loading = false
    render()
  }
}

async function loadTabData(repo, tab, force = false) {
  if (tab === 'changes') return
  if (tab === 'mrs') {
    await mrUi.loadMrsForRepo(repo, force)
    return
  }
  const existing = state.tabData.get(repo.id) || {}
  const loadingTabs = { ...(existing.loadingTabs || {}) }
  const errorTabs = { ...(existing.errorTabs || {}) }

  if (!force && loadingTabs[tab]) return
  if (!force && Object.prototype.hasOwnProperty.call(existing, tab)) {
    render()
    return
  }

  const genKey = `${repo.id}:${tab}`
  const reqGen = (state.tabReqGen.get(genKey) || 0) + 1
  state.tabReqGen.set(genKey, reqGen)

  loadingTabs[tab] = true
  delete errorTabs[tab]
  state.tabData.set(repo.id, { ...existing, loadingTabs, errorTabs })
  render()

  try {
    if (tab === 'branches') {
      const res = await pluginRequest('scm.branches.list', { repoPath: repo.path }, { timeoutMs: 25000 })
      if (state.tabReqGen.get(genKey) !== reqGen) return
      const cur = state.tabData.get(repo.id) || {}
      state.tabData.set(repo.id, {
        ...cur,
        branches: Array.isArray(res?.branches) ? res.branches : [],
        loadingTabs: { ...(cur.loadingTabs || {}), branches: false }
      })
    } else if (tab === 'stashes') {
      const res = await pluginRequest('scm.stashes.list', { repoPath: repo.path }, { timeoutMs: 25000 })
      if (state.tabReqGen.get(genKey) !== reqGen) return
      const cur = state.tabData.get(repo.id) || {}
      state.tabData.set(repo.id, {
        ...cur,
        stashes: Array.isArray(res?.stashes) ? res.stashes : [],
        loadingTabs: { ...(cur.loadingTabs || {}), stashes: false }
      })
    } else if (tab === 'commits') {
      const res = await pluginRequest(
        'scm.commits.list',
        { repoPath: repo.path, limit: 30 },
        { timeoutMs: 25000 }
      )
      if (state.tabReqGen.get(genKey) !== reqGen) return
      const cur = state.tabData.get(repo.id) || {}
      state.tabData.set(repo.id, {
        ...cur,
        commits: Array.isArray(res?.commits) ? res.commits : [],
        loadingTabs: { ...(cur.loadingTabs || {}), commits: false }
      })
    }
  } catch (err) {
    if (state.tabReqGen.get(genKey) !== reqGen) return
    const msg = err?.message || String(err)
    const cur = state.tabData.get(repo.id) || {}
    state.tabData.set(repo.id, {
      ...cur,
      loadingTabs: { ...(cur.loadingTabs || {}), [tab]: false },
      errorTabs: { ...(cur.errorTabs || {}), [tab]: msg }
    })
    showToast(`${repo.name}: ${msg}`, 'error', 5000)
  }
  render()
}

async function openExternalUrl(url) {
  if (!url || !orca.shell?.openExternal) return
  let parsed
  try {
    parsed = new URL(String(url))
  } catch {
    showToast(tr('openUrlError', { error: 'Invalid URL' }), 'error')
    return
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    showToast(tr('openUrlError', { error: `Blocked unsupported URL scheme: ${parsed.protocol}` }), 'error')
    return
  }
  try {
    const res = await orca.shell.openExternal(parsed.toString())
    if (!res.opened && res.reason === 'consent-unavailable') {
      showToast(tr('openUrlHidden'), 'warning')
    }
  } catch (err) {
    showToast(tr('openUrlError', { error: err?.message || err }), 'error')
  }
}

async function openFileInOrca(repo, filePath) {
  try {
    const res = await pluginRequest('scm.openFile', { repoPath: repo.path, filePath })
    if (!res.opened && res.message) {
      showToast(res.message, 'warning', 5000)
    }
  } catch (err) {
    showToast(tr('openFileError', { error: err?.message || err }), 'error')
  }
}

function renderDiffTable(lines, truncated, binary) {
  const wrap = makeEl('div')
  if (truncated) {
    const notice = makeEl('div', 'toast-bar', tr('diffTruncated'))
    wrap.appendChild(notice)
  }
  if (lines.length === 0) {
    wrap.appendChild(makeEl('div', 'empty-state', binary ? tr('diffBinary') : tr('diffEmpty')))
    return wrap
  }

  const table = makeEl('table', 'diff-table')
  const tbody = document.createElement('tbody')
  for (const line of lines) {
    const trRow = document.createElement('tr')
    trRow.className = `diff-line-${line.type}`

    const tdOld = makeEl('td', 'diff-ln', line.oldLine ?? '')
    const tdNew = makeEl('td', 'diff-ln', line.newLine ?? '')
    const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ''
    const tdSign = makeEl('td', 'diff-sign', sign)
    const tdCode = makeEl('td', 'diff-code', line.text)

    trRow.append(tdOld, tdNew, tdSign, tdCode)
    tbody.appendChild(trRow)
  }
  table.appendChild(tbody)
  wrap.appendChild(table)
  return wrap
}

async function openFileDiff(repo, file) {
  const reqSeq = ++state.diffReqSeq
  el.diffOverlay.classList.remove('hidden')
  el.diffTitle.textContent = file.path
  el.diffSubtitle.textContent = `${repo.name} (${file.section === 'staged' ? tr('diffStaged') : tr('diffWorking')})`
  el.diffActions.replaceChildren()
  el.diffContent.replaceChildren(makeEl('div', 'clean-note', tr('diffLoading')))

  const staged = file.section === 'staged'
  const untracked = file.section === 'untracked'

  const openEditorBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('openFile'))
  openEditorBtn.addEventListener('click', () => void openFileInOrca(repo, file.path))

  const stageToggleBtn = makeEl('button', 'btn btn-xs', staged ? tr('unstage') : tr('stage'))
  stageToggleBtn.addEventListener('click', async () => {
    const ok = await runRepoAction(repo, () =>
      staged
        ? pluginRequest('scm.unstage', { repoPath: repo.path, paths: [file.path] })
        : pluginRequest('scm.stage', { repoPath: repo.path, paths: [file.path] })
    )
    if (ok) closeDiffOverlay()
  })

  const closeBtn = makeIconBtn('close', tr('close'), closeDiffOverlay)
  el.diffActions.append(openEditorBtn, stageToggleBtn, closeBtn)

  try {
    const diff = await pluginRequest('scm.diff', {
      repoPath: repo.path,
      filePath: file.path,
      staged,
      untracked
    })
    if (state.diffReqSeq !== reqSeq || el.diffOverlay.classList.contains('hidden')) return
    el.diffSubtitle.textContent = `${repo.name} | ${staged ? tr('diffStaged') : tr('diffUnstaged')} | +${diff.additions} -${diff.deletions}`
    el.diffContent.replaceChildren(renderDiffTable(diff.lines, diff.truncated, diff.binary))
  } catch (err) {
    if (state.diffReqSeq !== reqSeq || el.diffOverlay.classList.contains('hidden')) return
    el.diffContent.replaceChildren(
      makeEl('div', 'error-note', tr('diffLoadError', { error: err?.message || err }))
    )
  }
}

async function openCommitDetail(repo, commit) {
  const reqSeq = ++state.diffReqSeq
  el.diffOverlay.classList.remove('hidden')
  el.diffTitle.textContent = `${commit.shortHash} - ${commit.subject}`
  el.diffSubtitle.textContent = `${repo.name} | ${commit.author} | ${commit.relativeDate}`
  el.diffActions.replaceChildren()
  el.diffContent.replaceChildren(makeEl('div', 'clean-note', tr('commitLoading')))

  if (commit.webUrl) {
    const webBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('openOnWeb'))
    webBtn.addEventListener('click', () => void openExternalUrl(commit.webUrl))
    el.diffActions.appendChild(webBtn)
  }
  el.diffActions.appendChild(makeIconBtn('close', tr('close'), closeDiffOverlay))

  try {
    const detail = await pluginRequest('scm.commits.detail', {
      repoPath: repo.path,
      hash: commit.hash
    })
    if (state.diffReqSeq !== reqSeq || el.diffOverlay.classList.contains('hidden')) return
    const meta = makeEl('div', 'commit-detail-meta')
    meta.appendChild(makeEl('div', '', `${detail.author} <${detail.authorEmail}> | ${detail.date}`))
    if (detail.body) {
      meta.appendChild(makeEl('div', 'clean-note', detail.body))
    }
    const filesWrap = makeEl('div', 'commit-detail-files')
    for (const f of detail.files) {
      filesWrap.appendChild(makeEl('span', 'pill pill-muted mono', `${f.path} (+${f.additions}/-${f.deletions})`))
    }
    meta.appendChild(filesWrap)
    el.diffContent.replaceChildren(meta, renderDiffTable(detail.diffLines, detail.truncated, false))
  } catch (err) {
    if (state.diffReqSeq !== reqSeq || el.diffOverlay.classList.contains('hidden')) return
    el.diffContent.replaceChildren(
      makeEl('div', 'error-note', tr('commitLoadError', { error: err?.message || err }))
    )
  }
}

function closeDiffOverlay() {
  state.diffReqSeq += 1
  el.diffOverlay.classList.add('hidden')
}

function renderTopbar() {
  const ws = state.workspaceState
  if (!ws) {
    el.workspaceTitle.textContent = state.loading ? tr('scanningRepos') : 'Multi SCM'
    el.workspaceSummary.textContent = '...'
    return
  }

  el.workspaceTitle.textContent = ws.workspace.displayName || 'Workspace'
  el.workspaceTitle.title = ws.workspace.path || ''
  const repoCount = ws.repos.length
  const repoWord = repoCount === 1 ? tr('repoSingular') : tr('repoPlural')
  const changeCount = ws.totalChanges
  el.workspaceSummary.textContent =
    changeCount > 0
      ? tr('summaryChanges', { repos: repoCount, repoWord, changes: changeCount })
      : tr('summaryClean', { repos: repoCount, repoWord })

  setIconContent(el.btnViewMode, state.uiState.viewMode === 'tree' ? 'tree' : 'list')
  el.btnViewMode.classList.toggle('active', state.uiState.viewMode === 'tree')
  el.btnViewMode.title = state.uiState.viewMode === 'tree' ? tr('tipViewTree') : tr('tipViewList')

  el.btnOnlyChanged.classList.toggle('active', Boolean(state.uiState.onlyChanged))
  el.btnOnlyChanged.title = state.uiState.onlyChanged ? tr('tipOnlyChangedOn') : tr('tipOnlyChangedOff')

  const chips = el.providerTabs.querySelectorAll('.filter-chip')
  for (const chip of chips) {
    chip.classList.toggle('active', chip.dataset.provider === (state.uiState.providerFilter || 'all'))
  }
  if (el.chipNeedsReview && mrUi) {
    const nrCount = mrUi.getNeedsReviewTotalCount()
    el.chipNeedsReview.textContent =
      nrCount !== null ? tr('filterNeedsReviewCount', { count: nrCount }) : tr('filterNeedsReview')
  }
}

function renderFileRow(repo, file, indentLevel = 0, showDir = true) {
  const row = makeEl('div', 'file-row')
  if (indentLevel > 0) {
    row.style.paddingLeft = `${6 + indentLevel * 14}px`
  }

  const { name, dir } = splitFilePath(file.path)
  const main = makeEl('div', 'file-main')
  main.title = file.origPath ? `${file.origPath} -> ${file.path}` : file.path
  main.addEventListener('click', () => void openFileDiff(repo, file))

  main.appendChild(makeEl('span', 'file-name', file.displayName || name))
  if (showDir && dir) {
    main.appendChild(makeEl('span', 'file-dir', dir))
  }

  const actions = makeEl('div', 'file-actions')
  actions.appendChild(makeIconBtn('file', tr('tipOpenFile'), () => openFileInOrca(repo, file.path)))

  if (file.section === 'staged') {
    actions.appendChild(
      makeIconBtn('minus', tr('tipUnstage'), () =>
        runRepoAction(repo, () => pluginRequest('scm.unstage', { repoPath: repo.path, paths: [file.path] }), {
          silent: true
        })
      )
    )
  } else {
    actions.appendChild(
      makeIconBtn('undo', file.section === 'untracked' ? tr('tipDeleteUntracked') : tr('tipDiscard'), () => {
        const prompt =
          file.section === 'untracked'
            ? tr('confirmDeleteUntracked', { file: file.path, repo: repo.name })
            : tr('confirmDiscardFile', { file: file.path, repo: repo.name })
        askConfirm(prompt, () =>
          runRepoAction(repo, () =>
            pluginRequest('scm.discard', {
              repoPath: repo.path,
              entries: [{ path: file.path, untracked: file.section === 'untracked' }]
            })
          )
        )
      })
    )
    actions.appendChild(
      makeIconBtn('plus', tr('tipStage'), () =>
        runRepoAction(repo, () => pluginRequest('scm.stage', { repoPath: repo.path, paths: [file.path] }), {
          silent: true
        })
      )
    )
  }

  const badge = makeEl('span', `status-badge status-${file.status}`, file.status)
  row.append(main, actions, badge)
  return row
}

function renderTreeNodes(container, repo, node, depth = 0) {
  for (const folder of node.folders) {
    const fRow = makeEl('div', 'tree-folder-row')
    fRow.style.paddingLeft = `${6 + depth * 14}px`
    const iconSpan = makeEl('span')
    setIconContent(iconSpan, 'folder')
    iconSpan.style.width = '13px'
    iconSpan.style.height = '13px'
    iconSpan.style.display = 'inline-flex'
    fRow.append(iconSpan, makeEl('span', '', folder.name))
    container.appendChild(fRow)
    renderTreeNodes(container, repo, folder, depth + 1)
  }
  for (const file of node.files) {
    container.appendChild(renderFileRow(repo, file, depth, false))
  }
}

function renderFileSection(repo, title, files, sectionActions) {
  if (files.length === 0) return null
  const block = makeEl('div', 'section-block')
  const header = makeEl('div', 'section-header')
  const left = makeEl('div', 'section-header-left')
  left.append(makeEl('span', '', title), makeEl('span', 'pill pill-muted', String(files.length)))

  const actionsWrap = makeEl('div', 'section-actions')
  for (const btn of sectionActions) actionsWrap.appendChild(btn)
  header.append(left, actionsWrap)
  block.appendChild(header)

  const filesWrap = makeEl('div', 'section-files')
  const limit = 200
  const displayed = files.length > limit ? files.slice(0, limit) : files

  if (state.uiState.viewMode === 'tree') {
    const tree = buildFileTree(displayed)
    renderTreeNodes(filesWrap, repo, tree, 0)
  } else {
    for (const file of displayed) {
      filesWrap.appendChild(renderFileRow(repo, file, 0, true))
    }
  }
  if (files.length > limit) {
    filesWrap.appendChild(makeEl('div', 'clean-note', tr('filesTruncated', { limit, total: files.length })))
  }
  block.appendChild(filesWrap)
  return block
}

function renderChangesTab(repo) {
  const panel = makeEl('div', 'repo-panel')
  const isBusy = state.busyRepos.has(repo.id)

  if (repo.error) {
    panel.appendChild(makeEl('div', 'error-note', tr('repoReadError', { error: repo.error })))
    return panel
  }

  const commitBox = makeEl('div', 'commit-box')
  const isSuggesting = state.suggestingRepos.has(repo.id)
  const aiSummary = getActiveAiSummary()

  const aiRow = makeEl('div', 'commit-ai-row')
  const aiLeft = makeEl('div', 'commit-ai-left')
  const suggestBtn = makeEl('button', 'btn btn-ghost btn-xs')
  suggestBtn.type = 'button'
  suggestBtn.disabled = isBusy || isSuggesting || repo.totalChanges === 0
  suggestBtn.title = tr('aiSuggestTip', { summary: aiSummary })
  suggestBtn.replaceChildren(
    createSvgIconNode('sparkle'),
    makeEl('span', '', isSuggesting ? tr('aiGenerating') : tr('aiSuggest'))
  )
  suggestBtn.addEventListener('click', () => void suggestCommitForRepo(repo))

  const aiSettingsBtn = makeIconBtn('settings', tr('aiConfigTip', { summary: aiSummary }), () => openAiModal())
  aiLeft.append(suggestBtn, aiSettingsBtn)
  aiRow.append(aiLeft, makeEl('span', 'ai-badge-text mono', aiSummary))

  const textarea = document.createElement('textarea')
  textarea.className = 'commit-input'
  textarea.placeholder = tr('commitPlaceholder', { name: repo.name })
  textarea.value = state.uiState.drafts[repo.id] || ''
  textarea.disabled = isBusy || isSuggesting
  textarea.addEventListener('input', () => {
    state.uiState.drafts[repo.id] = textarea.value
    scheduleSaveUiState()
  })

  const doCommit = async (pushAfter) => {
    const isAmend = Boolean(state.amendByRepo.get(repo.id))
    const msg = (state.uiState.drafts[repo.id] || '').trim()
    if (!msg) {
      showToast(tr('commitEmptyWarn', { repo: repo.name }), 'warning')
      textarea.focus()
      return
    }
    const needAutoStage = repo.staged.length === 0 && repo.unstaged.length + repo.untracked.length > 0 && !isAmend
    await runRepoAction(repo, async () => {
      if (needAutoStage) {
        await pluginRequest('scm.stageAll', { repoPath: repo.path })
      }
      const res = await pluginRequest('scm.commit', {
        repoPath: repo.path,
        message: msg,
        amend: isAmend,
        pushAfter
      })
      state.uiState.drafts[repo.id] = ''
      state.amendByRepo.set(repo.id, false)
      scheduleSaveUiState()
      if (pushAfter && getHostingRemotes(repo).length > 0 && !mrUi.getCurrentBranchMrBadge(repo)) {
        showToast(tr('mrPushSuggestToast', { repo: repo.name, branch: repo.branch }), 'success', 5500)
      }
      return res
    })
  }

  textarea.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault()
      void doCommit(false)
    }
  })

  const footer = makeEl('div', 'commit-footer')
  const amendLabel = makeEl('label', 'checkbox-label')
  const amendInput = document.createElement('input')
  amendInput.type = 'checkbox'
  amendInput.checked = Boolean(state.amendByRepo.get(repo.id))
  amendInput.disabled = isBusy

  const btnGroup = makeEl('div', 'commit-buttons')
  const commitBtn = makeEl('button', 'btn btn-primary btn-xs', tr('commit'))
  commitBtn.type = 'button'
  const commitPushBtn = makeEl('button', 'btn btn-xs', tr('commitPush'))
  commitPushBtn.type = 'button'

  const syncCommitButtonState = () => {
    const disabled = isBusy || (repo.totalChanges === 0 && !Boolean(state.amendByRepo.get(repo.id)))
    commitBtn.disabled = disabled
    commitPushBtn.disabled = disabled
  }
  syncCommitButtonState()

  amendInput.addEventListener('change', () => {
    state.amendByRepo.set(repo.id, amendInput.checked)
    syncCommitButtonState()
  })
  amendLabel.append(amendInput, document.createTextNode(tr('amend')))

  commitBtn.addEventListener('click', () => void doCommit(false))
  commitPushBtn.addEventListener('click', () => void doCommit(true))

  btnGroup.append(commitBtn, commitPushBtn)
  footer.append(amendLabel, btnGroup)
  commitBox.append(aiRow, textarea, footer)
  panel.appendChild(commitBox)

  if (repo.totalChanges === 0) {
    panel.appendChild(makeEl('div', 'clean-note', tr('noChanges')))
    return panel
  }

  const conflictSection = renderFileSection(repo, tr('sectionConflicts'), repo.conflicts, [])
  if (conflictSection) panel.appendChild(conflictSection)

  const stagedSection = renderFileSection(repo, tr('sectionStaged'), repo.staged, [
    makeIconBtn('minus', tr('tipUnstageAll'), () =>
      runRepoAction(repo, () => pluginRequest('scm.unstageAll', { repoPath: repo.path }))
    )
  ])
  if (stagedSection) panel.appendChild(stagedSection)

  const workingFiles = [...repo.unstaged, ...repo.untracked]
  const changesSection = renderFileSection(repo, tr('sectionChanges'), workingFiles, [
    makeIconBtn('undo', tr('tipDiscardAll'), () => {
      askConfirm(tr('confirmDiscardAll', { count: workingFiles.length, repo: repo.name }), () =>
        runRepoAction(repo, () =>
          pluginRequest('scm.discard', {
            repoPath: repo.path,
            entries: workingFiles.map((f) => ({ path: f.path, untracked: f.section === 'untracked' }))
          })
        )
      )
    }),
    makeIconBtn('plus', tr('tipStageAll'), () =>
      runRepoAction(repo, () => pluginRequest('scm.stageAll', { repoPath: repo.path }))
    )
  ])
  if (changesSection) panel.appendChild(changesSection)

  return panel
}

function renderBranchesTab(repo) {
  const panel = makeEl('div', 'repo-panel')
  const data = state.tabData.get(repo.id) || {}

  const form = makeEl('div', 'inline-form')
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'text-input'
  input.placeholder = tr('branchNewPlaceholder')
  input.value = state.branchCreateInputByRepo.get(repo.id) || ''
  input.addEventListener('input', () => {
    state.branchCreateInputByRepo.set(repo.id, input.value)
  })
  const createBtn = makeEl('button', 'btn btn-primary btn-xs', tr('branchCreate'))
  createBtn.type = 'button'
  const submitCreate = async () => {
    const name = input.value.trim()
    if (!name) return
    const ok = await runRepoAction(
      repo,
      () => pluginRequest('scm.branches.create', { repoPath: repo.path, name }),
      { reloadTab: true }
    )
    if (ok) {
      state.branchCreateInputByRepo.set(repo.id, '')
      input.value = ''
    }
  }
  createBtn.addEventListener('click', () => void submitCreate())
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void submitCreate()
  })
  form.append(input, createBtn)
  panel.appendChild(form)

  if (getHostingRemotes(repo).length > 0) {
    const mrBtn = makeEl(
      'button',
      'btn btn-ghost btn-xs',
      repo.primaryProvider === 'gitlab' ? tr('mrCreateBtn') : tr('prCreateBtn')
    )
    mrBtn.type = 'button'
    mrBtn.addEventListener('click', () => void mrUi.openCreateMrOverlay(repo))
    panel.appendChild(mrBtn)
  } else if (repo.newMrUrl) {
    const mrBtn = makeEl(
      'button',
      'btn btn-ghost btn-xs',
      repo.primaryProvider === 'gitlab' ? tr('branchCreateMr') : tr('branchCreatePr')
    )
    mrBtn.type = 'button'
    mrBtn.addEventListener('click', () => void openExternalUrl(repo.newMrUrl))
    panel.appendChild(mrBtn)
  }

  const isLoading = Boolean(data.loadingTabs?.branches)
  const errText = data.errorTabs?.branches
  if (errText) {
    panel.appendChild(makeEl('div', 'error-note', tr('branchLoadError', { error: errText })))
  }

  if (isLoading && !data.branches) {
    panel.appendChild(makeEl('div', 'clean-note', tr('branchLoading')))
    return panel
  }

  const branches = data.branches || []
  if (branches.length === 0) {
    panel.appendChild(makeEl('div', 'clean-note', tr('branchEmpty')))
    return panel
  }

  const searchWrap = makeEl('div', 'branch-search-row')
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'search-input'
  searchInput.placeholder = tr('branchSearchPlaceholder', { count: branches.length })
  searchInput.setAttribute('aria-label', tr('tabBranches'))
  searchInput.value = state.branchSearchByRepo.get(repo.id) || ''
  const countPill = makeEl('span', 'pill pill-muted branch-count-pill')
  searchWrap.append(searchInput, countPill)
  panel.appendChild(searchWrap)

  const list = makeEl('div', 'sub-list')
  const renderBranchRows = (queryText) => {
    list.replaceChildren()
    const filtered = filterBranches(branches, queryText)
    countPill.textContent = queryText.trim()
      ? `${filtered.length}/${branches.length}`
      : `${branches.length}`

    if (filtered.length === 0) {
      list.appendChild(makeEl('div', 'clean-note', tr('branchNoMatch', { query: queryText.trim() })))
      return
    }

    for (const b of filtered) {
      const row = makeEl('div', 'sub-row')
      const main = makeEl('div', 'sub-row-main')
      const title = makeEl('div', 'sub-row-title mono', b.isCurrent ? tr('branchCurrent', { name: b.name }) : b.name)
      const metaParts = [b.commitHash, b.commitDate, b.commitSubject].filter(Boolean)
      const meta = makeEl('div', 'sub-row-meta', metaParts.join(' | '))
      main.append(title, meta)

      const actions = makeEl('div', 'sub-row-actions')
      if (b.isRemote) {
        actions.appendChild(makeEl('span', 'pill pill-muted', b.remoteName || 'remote'))
      }
      if (!b.isCurrent) {
        const swBtn = makeEl('button', 'btn btn-xs', tr('branchSwitch'))
        swBtn.type = 'button'
        swBtn.addEventListener('click', () =>
          void runRepoAction(
            repo,
            () => pluginRequest('scm.branches.switch', { repoPath: repo.path, name: b.name, isRemote: b.isRemote }),
            { reloadTab: true }
          )
        )
        actions.appendChild(swBtn)

        if (!b.isRemote) {
          actions.appendChild(
            makeIconBtn('trash', tr('branchDeleteTip', { name: b.name }), () => {
              askConfirm(tr('confirmDeleteBranch', { name: b.name, repo: repo.name }), () =>
                runRepoAction(
                  repo,
                  () => pluginRequest('scm.branches.delete', { repoPath: repo.path, name: b.name, force: false }),
                  { reloadTab: true }
                )
              )
            })
          )
        }
      }
      row.append(main, actions)
      list.appendChild(row)
    }
  }

  searchInput.addEventListener('input', () => {
    state.branchSearchByRepo.set(repo.id, searchInput.value)
    renderBranchRows(searchInput.value)
  })
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && searchInput.value) {
      e.stopPropagation()
      searchInput.value = ''
      state.branchSearchByRepo.set(repo.id, '')
      renderBranchRows('')
    }
  })

  renderBranchRows(searchInput.value)
  panel.appendChild(list)
  return panel
}

function renderStashesTab(repo) {
  const panel = makeEl('div', 'repo-panel')
  const data = state.tabData.get(repo.id) || {}

  const form = makeEl('div', 'inline-form')
  const input = document.createElement('input')
  input.type = 'text'
  input.className = 'text-input'
  input.placeholder = tr('stashPlaceholder')
  input.value = state.stashInputByRepo.get(repo.id) || ''
  input.addEventListener('input', () => {
    state.stashInputByRepo.set(repo.id, input.value)
  })
  const saveBtn = makeEl('button', 'btn btn-primary btn-xs', tr('stashSave'))
  saveBtn.type = 'button'
  saveBtn.addEventListener('click', async () => {
    const ok = await runRepoAction(
      repo,
      () =>
        pluginRequest('scm.stashes.create', {
          repoPath: repo.path,
          message: input.value.trim() || undefined,
          includeUntracked: true
        }),
      { reloadTab: true }
    )
    if (ok) {
      state.stashInputByRepo.set(repo.id, '')
      input.value = ''
    }
  })
  form.append(input, saveBtn)
  panel.appendChild(form)

  const isLoading = Boolean(data.loadingTabs?.stashes)
  const errText = data.errorTabs?.stashes
  if (errText) {
    panel.appendChild(makeEl('div', 'error-note', tr('stashLoadError', { error: errText })))
  }

  if (isLoading && !data.stashes) {
    panel.appendChild(makeEl('div', 'clean-note', tr('stashLoading')))
    return panel
  }

  const stashes = data.stashes || []
  if (stashes.length === 0) {
    panel.appendChild(makeEl('div', 'clean-note', tr('stashEmpty')))
    return panel
  }

  const list = makeEl('div', 'sub-list')
  for (const s of stashes) {
    const row = makeEl('div', 'sub-row')
    const main = makeEl('div', 'sub-row-main')
    main.append(
      makeEl('div', 'sub-row-title', s.message || s.ref),
      makeEl('div', 'sub-row-meta mono', `${s.ref} | ${s.relativeDate}`)
    )
    const actions = makeEl('div', 'sub-row-actions')
    const popBtn = makeEl('button', 'btn btn-xs', tr('stashPop'))
    popBtn.type = 'button'
    popBtn.addEventListener('click', () =>
      void runRepoAction(
        repo,
        () => pluginRequest('scm.stashes.apply', { repoPath: repo.path, ref: s.ref, pop: true }),
        { reloadTab: true }
      )
    )
    const applyBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('stashApply'))
    applyBtn.type = 'button'
    applyBtn.addEventListener('click', () =>
      void runRepoAction(
        repo,
        () => pluginRequest('scm.stashes.apply', { repoPath: repo.path, ref: s.ref, pop: false }),
        { reloadTab: true }
      )
    )
    actions.append(
      popBtn,
      applyBtn,
      makeIconBtn('trash', tr('stashDropTip', { ref: s.ref }), () => {
        askConfirm(tr('confirmDropStash', { ref: s.ref, repo: repo.name }), () =>
          runRepoAction(
            repo,
            () => pluginRequest('scm.stashes.drop', { repoPath: repo.path, ref: s.ref }),
            { reloadTab: true }
          )
        )
      })
    )
    row.append(main, actions)
    list.appendChild(row)
  }
  panel.appendChild(list)
  return panel
}

function renderCommitsTab(repo) {
  const panel = makeEl('div', 'repo-panel')
  const data = state.tabData.get(repo.id) || {}

  const isLoading = Boolean(data.loadingTabs?.commits)
  const errText = data.errorTabs?.commits
  if (errText) {
    panel.appendChild(makeEl('div', 'error-note', tr('historyLoadError', { error: errText })))
  }

  if (isLoading && !data.commits) {
    panel.appendChild(makeEl('div', 'clean-note', tr('historyLoading')))
    return panel
  }

  const commits = data.commits || []
  if (commits.length === 0) {
    panel.appendChild(makeEl('div', 'clean-note', tr('historyEmpty')))
    return panel
  }

  const list = makeEl('div', 'sub-list')
  for (const c of commits) {
    const row = makeEl('div', 'sub-row')
    const main = makeEl('div', 'sub-row-main')
    main.style.cursor = 'pointer'
    main.addEventListener('click', () => void openCommitDetail(repo, c))
    main.append(
      makeEl('div', 'sub-row-title', c.subject),
      makeEl('div', 'sub-row-meta', `${c.shortHash} | ${c.author} | ${c.relativeDate}`)
    )

    const actions = makeEl('div', 'sub-row-actions')
    if (c.refs.length > 0) {
      actions.appendChild(makeEl('span', 'pill pill-muted mono', c.refs[0]))
    }
    if (c.webUrl) {
      actions.appendChild(makeIconBtn('external', tr('openCommitWeb'), () => openExternalUrl(c.webUrl)))
    }
    row.append(main, actions)
    list.appendChild(row)
  }
  panel.appendChild(list)
  return panel
}

function renderRepoCard(repo) {
  const expanded = isRepoExpanded(repo)
  const isBusy = state.busyRepos.has(repo.id)
  const activeTab = state.activeTabs.get(repo.id) || 'changes'

  const card = makeEl('section', `repo-card ${expanded ? 'expanded' : ''}`.trim())
  const header = makeEl('div', 'repo-header')

  const topRow = makeEl('div', 'repo-header-top')
  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.className = 'repo-toggle'
  toggleBtn.title = repo.path
  const chevron = makeEl('span')
  chevron.style.width = '14px'
  chevron.style.height = '14px'
  chevron.style.display = 'inline-flex'
  setIconContent(chevron, expanded ? 'chevronDown' : 'chevronRight')

  const nameSpan = makeEl('span', 'repo-name', repo.name)
  toggleBtn.append(chevron, nameSpan)
  if (repo.relativePath && repo.relativePath !== repo.name && repo.relativePath !== '.') {
    toggleBtn.appendChild(makeEl('span', 'repo-relpath', repo.relativePath))
  }
  toggleBtn.addEventListener('click', () => {
    setRepoExpanded(repo.id, !expanded)
    render()
  })

  topRow.appendChild(toggleBtn)

  if (repo.conflicts.length > 0) {
    topRow.appendChild(makeEl('span', 'pill pill-danger', tr('conflictsPill', { count: repo.conflicts.length })))
  }
  if (repo.totalChanges > 0) {
    topRow.appendChild(makeEl('span', 'pill pill-muted', String(repo.totalChanges)))
  }

  const metaRow = makeEl('div', 'repo-header-meta')
  const badges = makeEl('div', 'repo-badges')

  const uniqueProviders = Array.from(
    new Set(repo.remotes.length > 0 ? repo.remotes.map((r) => r.provider) : [repo.primaryProvider])
  )
  for (const prov of uniqueProviders) {
    const cls = prov === 'gitlab' ? 'pill-gitlab' : prov === 'github' ? 'pill-github' : 'pill-muted'
    badges.appendChild(makeEl('span', `pill ${cls}`, providerLabel(prov)))
  }

  if (repo.pinned) {
    badges.appendChild(makeEl('span', 'pill pill-muted', tr('pinnedBadge')))
  }

  const branchBtn = document.createElement('button')
  branchBtn.type = 'button'
  branchBtn.className = 'branch-pill'
  branchBtn.title = repo.upstream ? `${repo.branch} -> ${repo.upstream}` : repo.branch
  branchBtn.replaceChildren(createSvgIconNode('branch'), makeEl('span', '', repo.branch))
  branchBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    setRepoExpanded(repo.id, true)
    state.activeTabs.set(repo.id, 'branches')
    render()
    void loadTabData(repo, 'branches', true)
  })
  badges.appendChild(branchBtn)

  const branchMr = mrUi.getCurrentBranchMrBadge(repo)
  if (branchMr) {
    const mrBadge = makeEl(
      'button',
      'branch-mr-pill mono',
      `${branchMr.displayId}${branchMr.ciStatus && branchMr.ciStatus !== 'none' ? ` ${branchMr.ciStatus}` : ''}`
    )
    mrBadge.type = 'button'
    mrBadge.title = branchMr.title
    mrBadge.addEventListener('click', (e) => {
      e.stopPropagation()
      void mrUi.openReviewMrOverlay(repo, branchMr.number, { remoteName: branchMr.remoteName })
    })
    badges.appendChild(mrBadge)
  }

  if (repo.ahead > 0 || repo.behind > 0) {
    const abText = [
      repo.behind > 0 ? tr('pullCount', { count: repo.behind }) : '',
      repo.ahead > 0 ? tr('pushCount', { count: repo.ahead }) : ''
    ]
      .filter(Boolean)
      .join(' / ')
    badges.appendChild(makeEl('span', 'ab-pill', abText))
  }

  const opLabel = localizedRepoState(repo.state)
  if (opLabel) {
    badges.appendChild(makeEl('span', 'pill pill-warning', opLabel))
  }

  const actions = makeEl('div', 'repo-actions')
  actions.appendChild(
    makeIconBtn('refresh', tr('tipRefreshRepo'), () =>
      runRepoAction(
        repo,
        async () => ({ ok: true, message: '', repo: await pluginRequest('scm.refreshRepo', { repoPath: repo.path }) }),
        { silent: true, reloadTab: activeTab !== 'changes', invalidateRefs: true }
      )
    )
  )
  actions.appendChild(
    makeIconBtn('fetch', tr('tipFetchRepo'), () =>
      runRepoAction(repo, () => pluginRequest('scm.fetch', { repoPath: repo.path }), {
        invalidateRefs: true
      })
    )
  )
  actions.appendChild(
    makeIconBtn('pull', tr('tipPullRepo'), () =>
      runRepoAction(repo, () => pluginRequest('scm.pull', { repoPath: repo.path }), {
        invalidateRefs: true
      })
    )
  )
  actions.appendChild(
    makeIconBtn('push', repo.upstream ? tr('tipPushRepo') : tr('tipPushUpstream'), async () => {
      const ok = await runRepoAction(
        repo,
        () => pluginRequest('scm.push', { repoPath: repo.path, setUpstream: !repo.upstream }),
        { invalidateRefs: true }
      )
      if (ok && getHostingRemotes(repo).length > 0 && !mrUi.getCurrentBranchMrBadge(repo)) {
        showToast(tr('mrPushSuggestToast', { repo: repo.name, branch: repo.branch }), 'success', 5500)
      }
    })
  )
  actions.appendChild(
    makeIconBtn('sync', tr('tipSyncRepo'), () =>
      runRepoAction(repo, () => pluginRequest('scm.sync', { repoPath: repo.path }), {
        invalidateRefs: true
      })
    )
  )
  if (getHostingRemotes(repo).length > 0) {
    actions.appendChild(
      makeIconBtn(
        'pr',
        repo.primaryProvider === 'gitlab' ? tr('mrCreateQuick') : tr('prCreateQuick'),
        () => mrUi.openCreateMrOverlay(repo)
      )
    )
  }
  if (repo.webUrl) {
    actions.appendChild(
      makeIconBtn('external', tr('tipOpenWeb', { provider: providerLabel(repo.primaryProvider) }), () =>
        openExternalUrl(repo.webUrl)
      )
    )
  }
  if (repo.pinned) {
    actions.appendChild(
      makeIconBtn('close', tr('tipUnpinRepo'), async () => {
        try {
          const ws = await pluginRequest('scm.unpinRepo', { repoPath: repo.path })
          applyWorkspaceStateIfNewer(ws)
          showToast(tr('unpinSuccess', { name: repo.name }), 'info')
          render()
        } catch (err) {
          showToast(`${repo.name}: ${err?.message || err}`, 'error', 6000)
        }
      })
    )
  }
  if (isBusy) {
    for (const b of actions.querySelectorAll('button')) b.disabled = true
  }

  metaRow.append(badges, actions)
  header.append(topRow, metaRow)
  card.appendChild(header)

  if (expanded) {
    const body = makeEl('div', 'repo-body')
    const tabs = makeEl('div', 'repo-tabs')
    const hostingRemotes = getHostingRemotes(repo)
    const tabDefs = [
      { id: 'changes', label: tr('tabChanges', { count: repo.totalChanges }) },
      { id: 'branches', label: tr('tabBranches') },
      { id: 'stashes', label: tr('tabStash') },
      { id: 'commits', label: tr('tabHistory') }
    ]
    if (hostingRemotes.length > 0) {
      const hasGitLab = hostingRemotes.some((r) => r.provider === 'gitlab')
      tabDefs.push({ id: 'mrs', label: hasGitLab ? tr('tabMrs') : tr('tabPrs') })
    }
    for (const td of tabDefs) {
      const tBtn = makeEl('button', `repo-tab ${activeTab === td.id ? 'active' : ''}`.trim(), td.label)
      tBtn.type = 'button'
      tBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        state.activeTabs.set(repo.id, td.id)
        render()
        if (td.id !== 'changes') {
          void loadTabData(repo, td.id, true)
        }
      })
      tabs.appendChild(tBtn)
    }
    body.appendChild(tabs)

    if (activeTab === 'changes') {
      body.appendChild(renderChangesTab(repo))
    } else if (activeTab === 'branches') {
      body.appendChild(renderBranchesTab(repo))
    } else if (activeTab === 'stashes') {
      body.appendChild(renderStashesTab(repo))
    } else if (activeTab === 'commits') {
      body.appendChild(renderCommitsTab(repo))
    } else if (activeTab === 'mrs') {
      body.appendChild(mrUi.renderMrsTab(repo))
    }

    card.appendChild(body)
  }

  return card
}

function render() {
  renderTopbar()
  const prevScrollTop = el.repoList.scrollTop
  el.repoList.replaceChildren()

  if (state.loading && !state.workspaceState) {
    const empty = makeEl('div', 'empty-state')
    empty.append(makeEl('h3', '', tr('scanningRepos')), makeEl('p', '', tr('waitMoment')))
    el.repoList.appendChild(empty)
    return
  }

  const ws = state.workspaceState
  if (!ws || !ws.workspace.isLocal) {
    const empty = makeEl('div', 'empty-state')
    empty.append(
      makeEl('h3', '', tr('remoteUnsupportedTitle')),
      makeEl('p', '', tr('remoteUnsupportedDesc'))
    )
    el.repoList.appendChild(empty)
    return
  }

  const visibleRepos = filterRepos(ws.repos, {
    query: state.searchQuery,
    onlyChanged: Boolean(state.uiState.onlyChanged),
    providerFilter: state.uiState.providerFilter || 'all',
    showCleanRepos: ws.settings.showCleanRepos,
    needsReviewRepoIds: mrUi.getNeedsReviewRepoIds()
  })

  if (visibleRepos.length === 0) {
    const empty = makeEl('div', 'empty-state')
    const hasAny = ws.repos.length > 0
    empty.append(
      makeEl('h3', '', hasAny ? tr('emptyFilteredTitle') : tr('emptyNoneTitle')),
      makeEl('p', '', hasAny ? tr('emptyFilteredDesc') : tr('emptyNoneDesc'))
    )
    const addBtn = makeEl('button', 'btn btn-primary btn-sm', tr('pinSubmit'))
    addBtn.type = 'button'
    addBtn.addEventListener('click', openPinModal)
    empty.appendChild(addBtn)
    el.repoList.appendChild(empty)
    return
  }

  for (const repo of visibleRepos) {
    el.repoList.appendChild(renderRepoCard(repo))
  }
  el.repoList.scrollTop = prevScrollTop
}

function openPinModal() {
  el.pinError.classList.add('hidden')
  el.pinPathInput.value = ''
  el.pinModal.classList.remove('hidden')
  el.pinPathInput.focus()
}

function closePinModal() {
  el.pinModal.classList.add('hidden')
}

async function submitPinRepo() {
  const repoPath = el.pinPathInput.value.trim()
  if (!repoPath) {
    el.pinError.textContent = tr('pinErrorEmpty')
    el.pinError.classList.remove('hidden')
    return
  }
  el.pinSubmit.disabled = true
  el.pinError.classList.add('hidden')
  try {
    const ws = await pluginRequest('scm.pinRepo', { repoPath })
    state.workspaceState = ws
    closePinModal()
    showToast(tr('pinSuccess'), 'success')
    render()
  } catch (err) {
    el.pinError.textContent = err?.message || String(err)
    el.pinError.classList.remove('hidden')
  } finally {
    el.pinSubmit.disabled = false
  }
}

function getActiveAiSummary() {
  const cfg = state.aiInfo?.config
  const wsSettings = state.workspaceState?.settings
  const agent = cfg?.agent || wsSettings?.commitAgent || 'auto'
  const model = cfg?.model ?? wsSettings?.commitModel ?? ''
  const effort = cfg?.effort ?? wsSettings?.commitEffort ?? ''
  const base = model ? `${agent} / ${model}` : `${agent} / ${tr('defaultLabel')}`
  return effort ? `${base} (${effort})` : base
}

function effortLabel(option) {
  const id = typeof option === 'string' ? option : option.id
  const fallbackLabel = typeof option === 'string' ? option : option.label || option.id
  switch (id) {
    case 'none':
      return tr('effortNone')
    case 'low':
      return tr('effortLow')
    case 'medium':
      return tr('effortMedium')
    case 'high':
      return tr('effortHigh')
    case 'xhigh':
      return tr('effortXhigh')
    case 'max':
      return tr('effortMax')
    default:
      return fallbackLabel || tr('effortDefault')
  }
}

function populateAiEffortOptions(agentId, modelId, currentEffort) {
  el.aiEffortSelect.replaceChildren()
  const agents = state.aiInfo?.agents || []
  const targetAgent =
    agentId === 'auto'
      ? agents.find((a) => a.available) || agents[0]
      : agents.find((a) => a.id === agentId)

  const selectedModel = (targetAgent?.suggestedModels || []).find((m) => m.id === modelId)
  const modelEfforts = Array.isArray(selectedModel?.efforts) && selectedModel.efforts.length > 0
    ? selectedModel.efforts
    : null

  const supported = modelEfforts || targetAgent?.supportedEfforts || []

  if (supported.length === 0) {
    const opt = document.createElement('option')
    opt.value = ''
    opt.textContent = tr('effortUnsupported')
    el.aiEffortSelect.appendChild(opt)
    el.aiEffortSelect.value = ''
    el.aiEffortSelect.disabled = true
    return
  }

  el.aiEffortSelect.disabled = false
  const defOpt = document.createElement('option')
  defOpt.value = ''
  defOpt.textContent = tr('effortDefault')
  el.aiEffortSelect.appendChild(defOpt)

  const seen = new Set()
  for (const level of supported) {
    const id = typeof level === 'string' ? level : level.id
    if (!id || seen.has(id)) continue
    seen.add(id)
    const opt = document.createElement('option')
    opt.value = id
    opt.textContent = effortLabel(level)
    el.aiEffortSelect.appendChild(opt)
  }

  if (currentEffort && !seen.has(currentEffort)) {
    const customOpt = document.createElement('option')
    customOpt.value = currentEffort
    customOpt.textContent = currentEffort
    el.aiEffortSelect.appendChild(customOpt)
  }

  el.aiEffortSelect.value = currentEffort || ''
}

async function loadAiInfo(refreshModels = false) {
  try {
    state.aiInfo = await pluginRequest('scm.ai.info', { refreshModels }, { timeoutMs: 15000 })
    applyStaticTranslations()
  } catch {
    // Keep existing aiInfo if unavailable
  }
}

function populateAiModelPresets(agentId, currentModel) {
  el.aiModelPreset.replaceChildren()
  const defaultOpt = document.createElement('option')
  defaultOpt.value = ''
  defaultOpt.textContent = tr('aiModelDefault')
  el.aiModelPreset.appendChild(defaultOpt)

  const agents = state.aiInfo?.agents || []
  const targetAgent =
    agentId === 'auto'
      ? agents.find((a) => a.available) || agents[0]
      : agents.find((a) => a.id === agentId)

  const models = targetAgent?.suggestedModels || []
  let matched = currentModel === ''
  for (const m of models) {
    const opt = document.createElement('option')
    opt.value = m.id
    opt.textContent = m.label === m.id ? m.id : `${m.label} (${m.id})`
    if (m.id === currentModel) matched = true
    el.aiModelPreset.appendChild(opt)
  }

  const customOpt = document.createElement('option')
  customOpt.value = '__custom__'
  customOpt.textContent = tr('aiModelCustom')
  el.aiModelPreset.appendChild(customOpt)

  el.aiModelPreset.value = matched ? currentModel : '__custom__'
}

function populateAiModalFields() {
  const info = state.aiInfo
  const cfg = info?.config || {
    uiLanguage: state.workspaceState?.settings?.uiLanguage || 'auto',
    agent: state.workspaceState?.settings?.commitAgent || 'auto',
    model: state.workspaceState?.settings?.commitModel || '',
    effort: state.workspaceState?.settings?.commitEffort || '',
    language: state.workspaceState?.settings?.commitLanguage || 'auto',
    style: state.workspaceState?.settings?.commitStyle || 'conventional',
    extraPrompt: state.workspaceState?.settings?.commitExtraPrompt || ''
  }

  el.aiUiLangSelect.value = cfg.uiLanguage || 'auto'

  el.aiAgentSelect.replaceChildren()
  const autoOpt = document.createElement('option')
  autoOpt.value = 'auto'
  autoOpt.textContent = tr('aiAgentAuto')
  el.aiAgentSelect.appendChild(autoOpt)

  for (const a of info?.agents || []) {
    const opt = document.createElement('option')
    opt.value = a.id
    opt.textContent = `${a.label} - ${a.available ? tr('aiAgentReady') : tr('aiAgentMissing')}`
    el.aiAgentSelect.appendChild(opt)
  }

  el.aiAgentSelect.value = cfg.agent
  el.aiModelInput.value = cfg.model || ''
  populateAiModelPresets(cfg.agent, cfg.model || '')
  populateAiEffortOptions(cfg.agent, cfg.model || '', cfg.effort || '')
  el.aiLangSelect.value = cfg.language || 'auto'
  el.aiStyleSelect.value = cfg.style || 'conventional'
  el.aiExtraInput.value = cfg.extraPrompt || ''
}

async function openAiModal() {
  el.aiError.classList.add('hidden')
  el.aiModal.classList.remove('hidden')
  if (!state.aiInfo) {
    await loadAiInfo(false)
  }
  applyStaticTranslations()
  populateAiModalFields()
}

function closeAiModal() {
  el.aiModal.classList.add('hidden')
}

async function saveAiConfig() {
  el.aiSave.disabled = true
  el.aiError.classList.add('hidden')
  try {
    state.aiInfo = await pluginRequest('scm.ai.saveConfig', {
      uiLanguage: el.aiUiLangSelect.value,
      agent: el.aiAgentSelect.value,
      model: el.aiModelInput.value.trim(),
      effort: el.aiEffortSelect.disabled ? '' : el.aiEffortSelect.value,
      language: el.aiLangSelect.value,
      style: el.aiStyleSelect.value,
      extraPrompt: el.aiExtraInput.value
    })
    if (state.workspaceState?.settings && state.aiInfo?.config) {
      state.workspaceState.settings.uiLanguage = state.aiInfo.config.uiLanguage
      state.workspaceState.settings.commitAgent = state.aiInfo.config.agent
      state.workspaceState.settings.commitModel = state.aiInfo.config.model
      state.workspaceState.settings.commitEffort = state.aiInfo.config.effort
      state.workspaceState.settings.commitLanguage = state.aiInfo.config.language
      state.workspaceState.settings.commitStyle = state.aiInfo.config.style
      state.workspaceState.settings.commitExtraPrompt = state.aiInfo.config.extraPrompt
    }
    applyStaticTranslations()
    closeAiModal()
    showToast(tr('aiSavedToast', { summary: getActiveAiSummary() }), 'success')
    render()
  } catch (err) {
    el.aiError.textContent = err?.message || String(err)
    el.aiError.classList.remove('hidden')
  } finally {
    el.aiSave.disabled = false
  }
}

async function suggestCommitForRepo(repo) {
  if (state.suggestingRepos.has(repo.id)) return
  state.suggestingRepos.add(repo.id)
  render()
  showToast(tr('aiGeneratingToast', { repo: repo.name, summary: getActiveAiSummary() }), 'info', 0)
  try {
    const res = await pluginRequest(
      'scm.ai.suggestCommit',
      { repoPath: repo.path, clientLocale: getEffectiveCommitLocale() },
      { timeoutMs: 110000 }
    )
    state.uiState.drafts[repo.id] = res.message
    scheduleSaveUiState()
    const scopeText = res.scope === 'staged' ? tr('scopeStaged') : tr('scopeWorking')
    const modelDisplay = res.effortUsed ? `${res.modelUsed}, ${res.effortUsed}` : res.modelUsed
    showToast(
      tr('aiDoneToast', {
        repo: repo.name,
        agent: res.agentUsed,
        model: modelDisplay,
        count: res.fileCount,
        scope: scopeText
      }),
      'success',
      4500
    )
  } catch (err) {
    showToast(`${repo.name}: ${err?.message || err}`, 'error', 6500)
  } finally {
    state.suggestingRepos.delete(repo.id)
    render()
  }
}

function initStaticControls() {
  setIconContent(el.btnRefresh, 'refresh')
  setIconContent(el.btnFetchAll, 'fetch')
  setIconContent(el.btnViewMode, 'list')
  setIconContent(el.btnOnlyChanged, 'filter')
  setIconContent(el.btnHostAuth, 'lock')
  setIconContent(el.btnAiConfig, 'sparkle')
  setIconContent(el.btnPinRepo, 'pin')
  setIconContent(el.pinModalClose, 'close')
  setIconContent(el.aiModalClose, 'close')
  setIconContent(el.hostsModalClose, 'close')

  applyStaticTranslations()

  el.btnHostAuth.addEventListener('click', () => void mrUi.openHostsModal(false))
  el.hostsModalClose.addEventListener('click', () => mrUi.closeHostsModal())
  el.hostsDone.addEventListener('click', () => mrUi.closeHostsModal())
  el.hostsRefresh.addEventListener('click', () => void mrUi.openHostsModal(true))

  el.btnAiConfig.addEventListener('click', () => void openAiModal())
  el.aiModalClose.addEventListener('click', closeAiModal)
  el.aiCancel.addEventListener('click', closeAiModal)
  el.aiSave.addEventListener('click', () => void saveAiConfig())
  el.aiRefreshModels.addEventListener('click', async () => {
    const draftValues = {
      uiLanguage: el.aiUiLangSelect.value,
      agent: el.aiAgentSelect.value,
      model: el.aiModelInput.value.trim(),
      effort: el.aiEffortSelect.value,
      language: el.aiLangSelect.value,
      style: el.aiStyleSelect.value,
      extraPrompt: el.aiExtraInput.value
    }
    el.aiRefreshModels.disabled = true
    await loadAiInfo(true)
    populateAiModalFields()
    // Preserve unsaved user edits across model list refresh
    el.aiUiLangSelect.value = draftValues.uiLanguage
    el.aiAgentSelect.value = draftValues.agent
    el.aiModelInput.value = draftValues.model
    populateAiModelPresets(draftValues.agent, draftValues.model)
    populateAiEffortOptions(draftValues.agent, draftValues.model, draftValues.effort)
    el.aiLangSelect.value = draftValues.language
    el.aiStyleSelect.value = draftValues.style
    el.aiExtraInput.value = draftValues.extraPrompt
    el.aiRefreshModels.disabled = false
  })
  el.aiAgentSelect.addEventListener('change', () => {
    populateAiModelPresets(el.aiAgentSelect.value, el.aiModelInput.value.trim())
    populateAiEffortOptions(el.aiAgentSelect.value, el.aiModelInput.value.trim(), el.aiEffortSelect.value)
  })
  el.aiModelPreset.addEventListener('change', () => {
    if (el.aiModelPreset.value !== '__custom__') {
      el.aiModelInput.value = el.aiModelPreset.value
      populateAiEffortOptions(el.aiAgentSelect.value, el.aiModelInput.value.trim(), el.aiEffortSelect.value)
    } else {
      el.aiModelInput.focus()
    }
  })
  el.aiModelInput.addEventListener('input', () => {
    populateAiModelPresets(el.aiAgentSelect.value, el.aiModelInput.value.trim())
    populateAiEffortOptions(el.aiAgentSelect.value, el.aiModelInput.value.trim(), el.aiEffortSelect.value)
  })

  el.btnRefresh.addEventListener('click', async () => {
    await loadWorkspaceState(true)
    reloadActiveRefTabs()
  })
  el.btnFetchAll.addEventListener('click', async () => {
    showToast(tr('fetchAllStart'), 'info', 0)
    try {
      const res = await pluginRequest('scm.fetchAll', undefined, { timeoutMs: 120000 })
      applyWorkspaceStateIfNewer(res.state)
      if (res.failed.length > 0) {
        showToast(
          tr('fetchAllPartial', { ok: res.fetched, failed: res.failed.length, first: res.failed[0] }),
          'error',
          6500
        )
      } else {
        showToast(tr('fetchAllDone', { count: res.fetched }), 'success')
      }
      render()
      reloadActiveRefTabs()
    } catch (err) {
      showToast(tr('fetchAllError', { error: err?.message || err }), 'error', 6000)
    }
  })

  el.btnViewMode.addEventListener('click', () => {
    state.uiState.viewMode = state.uiState.viewMode === 'tree' ? 'list' : 'tree'
    scheduleSaveUiState()
    render()
  })

  el.btnOnlyChanged.addEventListener('click', () => {
    state.uiState.onlyChanged = !state.uiState.onlyChanged
    scheduleSaveUiState()
    render()
  })

  el.btnPinRepo.addEventListener('click', openPinModal)
  el.pinModalClose.addEventListener('click', closePinModal)
  el.pinCancel.addEventListener('click', closePinModal)
  el.pinSubmit.addEventListener('click', () => void submitPinRepo())
  el.pinPathInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void submitPinRepo()
    if (e.key === 'Escape') closePinModal()
  })

  el.searchInput.addEventListener('input', () => {
    state.searchQuery = el.searchInput.value
    render()
  })

  el.providerTabs.addEventListener('click', (e) => {
    const target = e.target.closest('.filter-chip')
    if (!target) return
    state.uiState.providerFilter = target.dataset.provider || 'all'
    scheduleSaveUiState()
    if (state.uiState.providerFilter === 'needs-review') {
      void mrUi.loadNeedsReviewSummary(true)
    }
    render()
  })

  el.confirmCancel.addEventListener('click', hideConfirm)
  el.confirmOk.addEventListener('click', async () => {
    const action = state.confirmAction
    hideConfirm()
    if (action) await action()
  })

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (mrUi.handleEscape()) return
      if (!el.diffOverlay.classList.contains('hidden')) closeDiffOverlay()
      else if (!el.aiModal.classList.contains('hidden')) closeAiModal()
      else if (!el.pinModal.classList.contains('hidden')) closePinModal()
      else if (!el.confirmBar.classList.contains('hidden')) hideConfirm()
    }
  })
}

const mrUi = createMrController({
  state,
  el,
  tr,
  showToast,
  askConfirm,
  render,
  scheduleSaveUiState,
  openExternalUrl,
  openFileInOrca,
  updateSingleRepo,
  getEffectiveCommitLocale,
  loadWorkspaceState
})

async function bootstrap() {
  initStaticControls()

  if (orca.settings?.onDidChange) {
    orca.settings.onDidChange(() => {
      void loadAiInfo(false).then(() => render())
    })
  }

  orca.plugin.on('scm.stateUpdated', (nextState) => {
    if (applyWorkspaceStateIfNewer(nextState)) {
      applyStaticTranslations()
      render()
    }
  })

  orca.plugin.on('scm.toast', ({ tone, message }) => {
    showToast(message, tone)
  })

  orca.on('theme', () => {
    // Orca updates CSS variables and html.light / html.dark automatically.
  })

  try {
    const savedUi = await pluginRequest('scm.uiState.get', undefined, { timeoutMs: 5000 })
    if (savedUi && typeof savedUi === 'object') {
      state.uiState = { ...state.uiState, ...savedUi }
    }
  } catch {
    // Use default UI state if storage is not ready or timed out.
  }

  void loadAiInfo(false).then(() => render())
  await loadWorkspaceState(true)
}

void bootstrap()
