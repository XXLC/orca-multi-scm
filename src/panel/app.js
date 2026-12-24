import {
  buildFileTree,
  createSvgIcon,
  filterBranches,
  filterRepos,
  providerLabel,
  repoStateLabel,
  splitFilePath
} from './tree.js'

const state = {
  workspaceState: null,
  uiState: {
    collapsedRepos: {},
    drafts: {},
    viewMode: 'list',
    onlyChanged: false,
    providerFilter: 'all'
  },
  searchQuery: '',
  loading: true,
  busyRepos: new Set(),
  suggestingRepos: new Set(),
  aiInfo: null,
  activeTabs: new Map(), // repoId -> 'changes' | 'branches' | 'stashes' | 'commits'
  amendByRepo: new Map(), // repoId -> boolean
  branchSearchByRepo: new Map(), // repoId -> string
  tabData: new Map(), // repoId -> { branches?, stashes?, commits?, loadingTabs?, errorTabs? }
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
  btnAiConfig: document.getElementById('btn-ai-config'),
  btnPinRepo: document.getElementById('btn-pin-repo'),
  searchInput: document.getElementById('search-input'),
  providerTabs: document.getElementById('provider-tabs'),
  confirmBar: document.getElementById('confirm-bar'),
  confirmText: document.getElementById('confirm-text'),
  confirmOk: document.getElementById('confirm-ok'),
  confirmCancel: document.getElementById('confirm-cancel'),
  toastBar: document.getElementById('toast-bar'),
  repoList: document.getElementById('repo-list'),
  pinModal: document.getElementById('pin-modal'),
  pinModalClose: document.getElementById('pin-modal-close'),
  pinPathInput: document.getElementById('pin-path-input'),
  pinError: document.getElementById('pin-error'),
  pinCancel: document.getElementById('pin-cancel'),
  pinSubmit: document.getElementById('pin-submit'),
  aiModal: document.getElementById('ai-modal'),
  aiModalClose: document.getElementById('ai-modal-close'),
  aiAgentSelect: document.getElementById('ai-agent-select'),
  aiModelPreset: document.getElementById('ai-model-preset'),
  aiModelInput: document.getElementById('ai-model-input'),
  aiLangSelect: document.getElementById('ai-lang-select'),
  aiStyleSelect: document.getElementById('ai-style-select'),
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
  btn.innerHTML = createSvgIcon(iconName)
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
    void orca.plugin.request('scm.uiState.save', state.uiState).catch(() => undefined)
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

async function runRepoAction(repo, fn, options = {}) {
  if (state.busyRepos.has(repo.id)) return
  state.busyRepos.add(repo.id)
  render()
  try {
    const res = await fn()
    if (res && res.repo) {
      updateSingleRepo(res.repo)
    }
    if (res && res.message && !options.silent) {
      showToast(`${repo.name}: ${res.message}`, 'success')
    }
    if (options.reloadTab) {
      await loadTabData(repo, state.activeTabs.get(repo.id) || 'changes', true)
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err)
    showToast(`${repo.name}: ${msg}`, 'error', 6000)
  } finally {
    state.busyRepos.delete(repo.id)
    render()
  }
}

async function loadWorkspaceState(forceRescan = false) {
  state.loading = true
  renderTopbar()
  try {
    const ws = await orca.plugin.request('scm.getWorkspaceState', { forceRescan }, { timeoutMs: 60000 })
    state.workspaceState = ws
    if (!state.uiState.viewMode) {
      state.uiState.viewMode = ws.settings.defaultViewMode || 'list'
    }
  } catch (err) {
    showToast(`Không thể tải trạng thái Git: ${err?.message || err}`, 'error', 6000)
  } finally {
    state.loading = false
    render()
  }
}

async function loadTabData(repo, tab, force = false) {
  if (tab === 'changes') return
  const existing = state.tabData.get(repo.id) || {}
  const loadingTabs = { ...(existing.loadingTabs || {}) }
  const errorTabs = { ...(existing.errorTabs || {}) }

  if (!force && loadingTabs[tab]) return
  if (!force && Object.prototype.hasOwnProperty.call(existing, tab)) {
    render()
    return
  }

  loadingTabs[tab] = true
  delete errorTabs[tab]
  state.tabData.set(repo.id, { ...existing, loadingTabs, errorTabs })
  render()

  try {
    if (tab === 'branches') {
      const res = await orca.plugin.request('scm.branches.list', { repoPath: repo.path })
      const cur = state.tabData.get(repo.id) || {}
      state.tabData.set(repo.id, {
        ...cur,
        branches: Array.isArray(res?.branches) ? res.branches : [],
        loadingTabs: { ...(cur.loadingTabs || {}), branches: false }
      })
    } else if (tab === 'stashes') {
      const res = await orca.plugin.request('scm.stashes.list', { repoPath: repo.path })
      const cur = state.tabData.get(repo.id) || {}
      state.tabData.set(repo.id, {
        ...cur,
        stashes: Array.isArray(res?.stashes) ? res.stashes : [],
        loadingTabs: { ...(cur.loadingTabs || {}), stashes: false }
      })
    } else if (tab === 'commits') {
      const res = await orca.plugin.request('scm.commits.list', { repoPath: repo.path, limit: 30 })
      const cur = state.tabData.get(repo.id) || {}
      state.tabData.set(repo.id, {
        ...cur,
        commits: Array.isArray(res?.commits) ? res.commits : [],
        loadingTabs: { ...(cur.loadingTabs || {}), commits: false }
      })
    }
  } catch (err) {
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
  try {
    const res = await orca.shell.openExternal(url)
    if (!res.opened && res.reason === 'consent-unavailable') {
      showToast('Không thể mở liên kết khi cửa sổ Orca đang ẩn.', 'warning')
    }
  } catch (err) {
    showToast(`Không mở được liên kết: ${err?.message || err}`, 'error')
  }
}

async function openFileInOrca(repo, filePath) {
  try {
    const res = await orca.plugin.request('scm.openFile', { repoPath: repo.path, filePath })
    if (!res.opened && res.message) {
      showToast(res.message, 'warning', 5000)
    }
  } catch (err) {
    showToast(`Không mở được tệp: ${err?.message || err}`, 'error')
  }
}

function renderDiffTable(lines, truncated, binary) {
  const wrap = makeEl('div')
  if (truncated) {
    const notice = makeEl('div', 'toast-bar', 'Nội dung diff quá lớn, đã rút gọn hiển thị để đảm bảo hiệu năng.')
    wrap.appendChild(notice)
  }
  if (lines.length === 0) {
    wrap.appendChild(makeEl('div', 'empty-state', binary ? 'Tệp nhị phân.' : 'Không có khác biệt để hiển thị.'))
    return wrap
  }

  const table = makeEl('table', 'diff-table')
  const tbody = document.createElement('tbody')
  for (const line of lines) {
    const tr = document.createElement('tr')
    tr.className = `diff-line-${line.type}`

    const tdOld = makeEl('td', 'diff-ln', line.oldLine ?? '')
    const tdNew = makeEl('td', 'diff-ln', line.newLine ?? '')
    const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ''
    const tdSign = makeEl('td', 'diff-sign', sign)
    const tdCode = makeEl('td', 'diff-code', line.text)

    tr.append(tdOld, tdNew, tdSign, tdCode)
    tbody.appendChild(tr)
  }
  table.appendChild(tbody)
  wrap.appendChild(table)
  return wrap
}

async function openFileDiff(repo, file) {
  el.diffOverlay.classList.remove('hidden')
  el.diffTitle.textContent = file.path
  el.diffSubtitle.textContent = `${repo.name} (${file.section === 'staged' ? 'Đã Stage' : 'Thư mục làm việc'})`
  el.diffActions.innerHTML = ''
  el.diffContent.innerHTML = ''
  el.diffContent.appendChild(makeEl('div', 'clean-note', 'Đang tải nội dung diff...'))

  const staged = file.section === 'staged'
  const untracked = file.section === 'untracked'

  const openEditorBtn = makeEl('button', 'btn btn-ghost btn-xs', 'Mở tệp')
  openEditorBtn.addEventListener('click', () => void openFileInOrca(repo, file.path))

  const stageToggleBtn = makeEl('button', 'btn btn-xs', staged ? 'Bỏ Stage' : 'Stage')
  stageToggleBtn.addEventListener('click', async () => {
    await runRepoAction(repo, () =>
      staged
        ? orca.plugin.request('scm.unstage', { repoPath: repo.path, paths: [file.path] })
        : orca.plugin.request('scm.stage', { repoPath: repo.path, paths: [file.path] })
    )
    closeDiffOverlay()
  })

  const closeBtn = makeIconBtn('close', 'Đóng', closeDiffOverlay)
  el.diffActions.append(openEditorBtn, stageToggleBtn, closeBtn)

  try {
    const diff = await orca.plugin.request('scm.diff', {
      repoPath: repo.path,
      filePath: file.path,
      staged,
      untracked
    })
    el.diffSubtitle.textContent = `${repo.name} | ${staged ? 'Đã Stage' : 'Chưa Stage'} | +${diff.additions} -${diff.deletions}`
    el.diffContent.innerHTML = ''
    el.diffContent.appendChild(renderDiffTable(diff.lines, diff.truncated, diff.binary))
  } catch (err) {
    el.diffContent.innerHTML = ''
    el.diffContent.appendChild(makeEl('div', 'error-note', `Lỗi đọc diff: ${err?.message || err}`))
  }
}

async function openCommitDetail(repo, commit) {
  el.diffOverlay.classList.remove('hidden')
  el.diffTitle.textContent = `${commit.shortHash} - ${commit.subject}`
  el.diffSubtitle.textContent = `${repo.name} | ${commit.author} | ${commit.relativeDate}`
  el.diffActions.innerHTML = ''
  el.diffContent.innerHTML = ''
  el.diffContent.appendChild(makeEl('div', 'clean-note', 'Đang tải chi tiết commit...'))

  if (commit.webUrl) {
    const webBtn = makeEl('button', 'btn btn-ghost btn-xs', 'Mở trên Web')
    webBtn.addEventListener('click', () => void openExternalUrl(commit.webUrl))
    el.diffActions.appendChild(webBtn)
  }
  el.diffActions.appendChild(makeIconBtn('close', 'Đóng', closeDiffOverlay))

  try {
    const detail = await orca.plugin.request('scm.commits.detail', {
      repoPath: repo.path,
      hash: commit.hash
    })
    el.diffContent.innerHTML = ''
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
    el.diffContent.appendChild(meta)
    el.diffContent.appendChild(renderDiffTable(detail.diffLines, detail.truncated, false))
  } catch (err) {
    el.diffContent.innerHTML = ''
    el.diffContent.appendChild(makeEl('div', 'error-note', `Lỗi đọc commit: ${err?.message || err}`))
  }
}

function closeDiffOverlay() {
  el.diffOverlay.classList.add('hidden')
}

function renderTopbar() {
  const ws = state.workspaceState
  if (!ws) {
    el.workspaceTitle.textContent = state.loading ? 'Đang quét kho Git...' : 'Multi SCM'
    el.workspaceSummary.textContent = '...'
    return
  }

  el.workspaceTitle.textContent = ws.workspace.displayName || 'Workspace'
  el.workspaceTitle.title = ws.workspace.path || ''
  const repoCount = ws.repos.length
  const changeCount = ws.totalChanges
  el.workspaceSummary.textContent =
    changeCount > 0 ? `${repoCount} kho | ${changeCount} thay đổi` : `${repoCount} kho | sạch`

  el.btnViewMode.innerHTML = createSvgIcon(state.uiState.viewMode === 'tree' ? 'tree' : 'list')
  el.btnViewMode.classList.toggle('active', state.uiState.viewMode === 'tree')
  el.btnViewMode.title =
    state.uiState.viewMode === 'tree'
      ? 'Đang xem dạng cây thư mục (nhấp để chuyển danh sách phẳng)'
      : 'Đang xem dạng danh sách phẳng (nhấp để chuyển cây thư mục)'

  el.btnOnlyChanged.classList.toggle('active', Boolean(state.uiState.onlyChanged))
  el.btnOnlyChanged.title = state.uiState.onlyChanged
    ? 'Đang chỉ hiện kho có thay đổi (nhấp để hiện tất cả)'
    : 'Chỉ hiện kho có thay đổi'

  const chips = el.providerTabs.querySelectorAll('.filter-chip')
  for (const chip of chips) {
    chip.classList.toggle('active', chip.dataset.provider === (state.uiState.providerFilter || 'all'))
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
  actions.appendChild(makeIconBtn('file', 'Mở tệp trong Orca Editor', () => openFileInOrca(repo, file.path)))

  if (file.section === 'staged') {
    actions.appendChild(
      makeIconBtn('minus', 'Bỏ Stage', () =>
        runRepoAction(repo, () => orca.plugin.request('scm.unstage', { repoPath: repo.path, paths: [file.path] }), {
          silent: true
        })
      )
    )
  } else {
    actions.appendChild(
      makeIconBtn('undo', file.section === 'untracked' ? 'Xóa tệp mới chưa theo dõi' : 'Hoàn tác thay đổi', () => {
        const prompt =
          file.section === 'untracked'
            ? `Xóa vĩnh viễn tệp mới "${file.path}" trong ${repo.name}?`
            : `Hoàn tác mọi thay đổi chưa stage của "${file.path}" trong ${repo.name}?`
        askConfirm(prompt, () =>
          runRepoAction(repo, () =>
            orca.plugin.request('scm.discard', {
              repoPath: repo.path,
              entries: [{ path: file.path, untracked: file.section === 'untracked' }]
            })
          )
        )
      })
    )
    actions.appendChild(
      makeIconBtn('plus', 'Stage tệp', () =>
        runRepoAction(repo, () => orca.plugin.request('scm.stage', { repoPath: repo.path, paths: [file.path] }), {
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
    iconSpan.innerHTML = createSvgIcon('folder')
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
    filesWrap.appendChild(
      makeEl(
        'div',
        'clean-note',
        `Đang hiển thị ${limit}/${files.length} tệp. Dùng ô tìm kiếm phía trên để lọc nhanh.`
      )
    )
  }
  block.appendChild(filesWrap)
  return block
}

function renderChangesTab(repo) {
  const panel = makeEl('div', 'repo-panel')
  const isBusy = state.busyRepos.has(repo.id)

  if (repo.error) {
    panel.appendChild(makeEl('div', 'error-note', `Lỗi đọc kho Git: ${repo.error}`))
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
  suggestBtn.title = `Gợi ý nội dung commit bằng AI (${aiSummary})`
  suggestBtn.innerHTML = `${createSvgIcon('sparkle')}<span>${isSuggesting ? 'Đang gợi ý...' : 'Gợi ý AI'}</span>`
  suggestBtn.addEventListener('click', () => void suggestCommitForRepo(repo))

  const aiSettingsBtn = makeIconBtn('settings', `Cấu hình Agent và Model (${aiSummary})`, () => openAiModal())
  aiLeft.append(suggestBtn, aiSettingsBtn)
  aiRow.append(aiLeft, makeEl('span', 'ai-badge-text mono', aiSummary))

  const textarea = document.createElement('textarea')
  textarea.className = 'commit-input'
  textarea.placeholder = `Nội dung commit cho ${repo.name} (Ctrl+Enter để commit)...`
  textarea.value = state.uiState.drafts[repo.id] || ''
  textarea.disabled = isBusy || isSuggesting
  textarea.addEventListener('input', () => {
    state.uiState.drafts[repo.id] = textarea.value
    scheduleSaveUiState()
  })

  const amendChecked = Boolean(state.amendByRepo.get(repo.id))
  const doCommit = async (pushAfter) => {
    const msg = (state.uiState.drafts[repo.id] || '').trim()
    if (!msg) {
      showToast(`${repo.name}: Vui lòng nhập nội dung commit.`, 'warning')
      textarea.focus()
      return
    }
    const needAutoStage = repo.staged.length === 0 && repo.unstaged.length + repo.untracked.length > 0 && !amendChecked
    await runRepoAction(repo, async () => {
      if (needAutoStage) {
        await orca.plugin.request('scm.stageAll', { repoPath: repo.path })
      }
      const res = await orca.plugin.request('scm.commit', {
        repoPath: repo.path,
        message: msg,
        amend: amendChecked,
        pushAfter
      })
      state.uiState.drafts[repo.id] = ''
      state.amendByRepo.set(repo.id, false)
      scheduleSaveUiState()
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
  amendInput.checked = amendChecked
  amendInput.disabled = isBusy
  amendInput.addEventListener('change', () => {
    state.amendByRepo.set(repo.id, amendInput.checked)
  })
  amendLabel.append(amendInput, document.createTextNode('Amend'))

  const btnGroup = makeEl('div', 'commit-buttons')
  const commitBtn = makeEl('button', 'btn btn-primary btn-xs', 'Commit')
  commitBtn.type = 'button'
  commitBtn.disabled = isBusy || (repo.totalChanges === 0 && !amendChecked)
  commitBtn.addEventListener('click', () => void doCommit(false))

  const commitPushBtn = makeEl('button', 'btn btn-xs', 'Commit & Push')
  commitPushBtn.type = 'button'
  commitPushBtn.disabled = isBusy || (repo.totalChanges === 0 && !amendChecked)
  commitPushBtn.addEventListener('click', () => void doCommit(true))

  btnGroup.append(commitBtn, commitPushBtn)
  footer.append(amendLabel, btnGroup)
  commitBox.append(aiRow, textarea, footer)
  panel.appendChild(commitBox)

  if (repo.totalChanges === 0) {
    panel.appendChild(makeEl('div', 'clean-note', 'Không có thay đổi chưa commit trong kho này.'))
    return panel
  }

  const conflictSection = renderFileSection(repo, 'Xung đột Merge', repo.conflicts, [])
  if (conflictSection) panel.appendChild(conflictSection)

  const stagedSection = renderFileSection(repo, 'Đã Stage', repo.staged, [
    makeIconBtn('minus', 'Bỏ stage tất cả', () =>
      runRepoAction(repo, () => orca.plugin.request('scm.unstageAll', { repoPath: repo.path }))
    )
  ])
  if (stagedSection) panel.appendChild(stagedSection)

  const workingFiles = [...repo.unstaged, ...repo.untracked]
  const changesSection = renderFileSection(repo, 'Thay đổi', workingFiles, [
    makeIconBtn('undo', 'Hoàn tác tất cả thay đổi chưa stage', () => {
      askConfirm(`Hoàn tác toàn bộ ${workingFiles.length} tệp chưa stage trong ${repo.name}?`, () =>
        runRepoAction(repo, () =>
          orca.plugin.request('scm.discard', {
            repoPath: repo.path,
            entries: workingFiles.map((f) => ({ path: f.path, untracked: f.section === 'untracked' }))
          })
        )
      )
    }),
    makeIconBtn('plus', 'Stage tất cả', () =>
      runRepoAction(repo, () => orca.plugin.request('scm.stageAll', { repoPath: repo.path }))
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
  input.placeholder = 'Tên nhánh mới (ví dụ: feat/login)...'
  const createBtn = makeEl('button', 'btn btn-primary btn-xs', 'Tạo nhánh')
  createBtn.type = 'button'
  const submitCreate = () => {
    const name = input.value.trim()
    if (!name) return
    void runRepoAction(
      repo,
      () => orca.plugin.request('scm.branches.create', { repoPath: repo.path, name }),
      { reloadTab: true }
    )
    input.value = ''
  }
  createBtn.addEventListener('click', submitCreate)
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitCreate()
  })
  form.append(input, createBtn)
  panel.appendChild(form)

  if (repo.newMrUrl) {
    const mrBtn = makeEl(
      'button',
      'btn btn-ghost btn-xs',
      repo.primaryProvider === 'gitlab' ? 'Tạo Merge Request trên GitLab' : 'Tạo Pull Request trên Web'
    )
    mrBtn.type = 'button'
    mrBtn.addEventListener('click', () => void openExternalUrl(repo.newMrUrl))
    panel.appendChild(mrBtn)
  }

  const isLoading = Boolean(data.loadingTabs?.branches)
  const errText = data.errorTabs?.branches
  if (errText) {
    const errBox = makeEl('div', 'error-note', `Lỗi tải nhánh: ${errText}`)
    panel.appendChild(errBox)
  }

  if (isLoading && !data.branches) {
    panel.appendChild(makeEl('div', 'clean-note', 'Đang tải danh sách nhánh...'))
    return panel
  }

  const branches = data.branches || []
  if (branches.length === 0) {
    panel.appendChild(makeEl('div', 'clean-note', 'Chưa có nhánh nào.'))
    return panel
  }

  const searchWrap = makeEl('div', 'branch-search-row')
  const searchInput = document.createElement('input')
  searchInput.type = 'search'
  searchInput.className = 'search-input'
  searchInput.placeholder = `Tìm trong ${branches.length} nhánh (tên nhánh, remote, commit)...`
  searchInput.setAttribute('aria-label', 'Tìm nhánh')
  searchInput.value = state.branchSearchByRepo.get(repo.id) || ''
  const countPill = makeEl('span', 'pill pill-muted branch-count-pill')
  searchWrap.append(searchInput, countPill)
  panel.appendChild(searchWrap)

  const list = makeEl('div', 'sub-list')
  const renderBranchRows = (queryText) => {
    list.innerHTML = ''
    const filtered = filterBranches(branches, queryText)
    countPill.textContent = queryText.trim()
      ? `${filtered.length}/${branches.length}`
      : `${branches.length}`

    if (filtered.length === 0) {
      list.appendChild(makeEl('div', 'clean-note', `Không tìm thấy nhánh khớp "${queryText.trim()}".`))
      return
    }

    for (const b of filtered) {
      const row = makeEl('div', 'sub-row')
      const main = makeEl('div', 'sub-row-main')
      const title = makeEl('div', 'sub-row-title mono', b.isCurrent ? `${b.name} (hiện tại)` : b.name)
      const metaParts = [b.commitHash, b.commitDate, b.commitSubject].filter(Boolean)
      const meta = makeEl('div', 'sub-row-meta', metaParts.join(' | '))
      main.append(title, meta)

      const actions = makeEl('div', 'sub-row-actions')
      if (b.isRemote) {
        actions.appendChild(makeEl('span', 'pill pill-muted', b.remoteName || 'remote'))
      }
      if (!b.isCurrent) {
        const swBtn = makeEl('button', 'btn btn-xs', 'Chuyển')
        swBtn.type = 'button'
        swBtn.addEventListener('click', () =>
          void runRepoAction(
            repo,
            () => orca.plugin.request('scm.branches.switch', { repoPath: repo.path, name: b.name, isRemote: b.isRemote }),
            { reloadTab: true }
          )
        )
        actions.appendChild(swBtn)

        if (!b.isRemote) {
          actions.appendChild(
            makeIconBtn('trash', `Xóa nhánh ${b.name}`, () => {
              askConfirm(`Xóa nhánh cục bộ "${b.name}" trong ${repo.name}?`, () =>
                runRepoAction(
                  repo,
                  () => orca.plugin.request('scm.branches.delete', { repoPath: repo.path, name: b.name, force: false }),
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
  input.placeholder = 'Ghi chú stash (không bắt buộc)...'
  const saveBtn = makeEl('button', 'btn btn-primary btn-xs', 'Lưu Stash')
  saveBtn.type = 'button'
  saveBtn.addEventListener('click', () => {
    void runRepoAction(
      repo,
      () =>
        orca.plugin.request('scm.stashes.create', {
          repoPath: repo.path,
          message: input.value.trim() || undefined,
          includeUntracked: true
        }),
      { reloadTab: true }
    )
    input.value = ''
  })
  form.append(input, saveBtn)
  panel.appendChild(form)

  const isLoading = Boolean(data.loadingTabs?.stashes)
  const errText = data.errorTabs?.stashes
  if (errText) {
    panel.appendChild(makeEl('div', 'error-note', `Lỗi tải stash: ${errText}`))
  }

  if (isLoading && !data.stashes) {
    panel.appendChild(makeEl('div', 'clean-note', 'Đang tải danh sách stash...'))
    return panel
  }

  const stashes = data.stashes || []
  if (stashes.length === 0) {
    panel.appendChild(makeEl('div', 'clean-note', 'Chưa có stash nào trong kho này.'))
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
    const popBtn = makeEl('button', 'btn btn-xs', 'Pop')
    popBtn.type = 'button'
    popBtn.addEventListener('click', () =>
      void runRepoAction(
        repo,
        () => orca.plugin.request('scm.stashes.apply', { repoPath: repo.path, ref: s.ref, pop: true }),
        { reloadTab: true }
      )
    )
    const applyBtn = makeEl('button', 'btn btn-ghost btn-xs', 'Apply')
    applyBtn.type = 'button'
    applyBtn.addEventListener('click', () =>
      void runRepoAction(
        repo,
        () => orca.plugin.request('scm.stashes.apply', { repoPath: repo.path, ref: s.ref, pop: false }),
        { reloadTab: true }
      )
    )
    actions.append(
      popBtn,
      applyBtn,
      makeIconBtn('trash', `Xóa ${s.ref}`, () => {
        askConfirm(`Xóa vĩnh viễn ${s.ref} trong ${repo.name}?`, () =>
          runRepoAction(
            repo,
            () => orca.plugin.request('scm.stashes.drop', { repoPath: repo.path, ref: s.ref }),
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
    panel.appendChild(makeEl('div', 'error-note', `Lỗi tải lịch sử commit: ${errText}`))
  }

  if (isLoading && !data.commits) {
    panel.appendChild(makeEl('div', 'clean-note', 'Đang tải lịch sử commit...'))
    return panel
  }

  const commits = data.commits || []
  if (commits.length === 0) {
    panel.appendChild(makeEl('div', 'clean-note', 'Kho chưa có commit nào.'))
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
      actions.appendChild(makeIconBtn('external', 'Mở commit trên trình duyệt', () => openExternalUrl(c.webUrl)))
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
  chevron.innerHTML = createSvgIcon(expanded ? 'chevronDown' : 'chevronRight')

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
    topRow.appendChild(makeEl('span', 'pill pill-danger', `${repo.conflicts.length} xung đột`))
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
    badges.appendChild(makeEl('span', 'pill pill-muted', 'Ghim'))
  }

  const branchBtn = document.createElement('button')
  branchBtn.type = 'button'
  branchBtn.className = 'branch-pill'
  branchBtn.title = repo.upstream ? `Nhánh ${repo.branch} -> ${repo.upstream}` : `Nhánh ${repo.branch}`
  branchBtn.innerHTML = createSvgIcon('branch')
  branchBtn.appendChild(makeEl('span', '', repo.branch))
  branchBtn.addEventListener('click', (e) => {
    e.stopPropagation()
    setRepoExpanded(repo.id, true)
    state.activeTabs.set(repo.id, 'branches')
    render()
    void loadTabData(repo, 'branches', true)
  })
  badges.appendChild(branchBtn)

  if (repo.ahead > 0 || repo.behind > 0) {
    const abText = [repo.behind > 0 ? `Pull ${repo.behind}` : '', repo.ahead > 0 ? `Push ${repo.ahead}` : '']
      .filter(Boolean)
      .join(' / ')
    badges.appendChild(makeEl('span', 'ab-pill', abText))
  }

  const opLabel = repoStateLabel(repo.state)
  if (opLabel) {
    badges.appendChild(makeEl('span', 'pill pill-warning', opLabel))
  }

  const actions = makeEl('div', 'repo-actions')
  actions.appendChild(
    makeIconBtn('refresh', 'Làm mới kho này', () =>
      runRepoAction(
        repo,
        async () => ({ ok: true, message: 'Đã làm mới.', repo: await orca.plugin.request('scm.refreshRepo', { repoPath: repo.path }) }),
        { silent: true, reloadTab: activeTab !== 'changes' }
      )
    )
  )
  actions.appendChild(
    makeIconBtn('fetch', 'Fetch tất cả remote', () =>
      runRepoAction(repo, () => orca.plugin.request('scm.fetch', { repoPath: repo.path }))
    )
  )
  actions.appendChild(
    makeIconBtn('pull', 'Pull từ remote', () =>
      runRepoAction(repo, () => orca.plugin.request('scm.pull', { repoPath: repo.path }))
    )
  )
  actions.appendChild(
    makeIconBtn('push', repo.upstream ? 'Push lên remote' : 'Push và thiết lập upstream', () =>
      runRepoAction(repo, () => orca.plugin.request('scm.push', { repoPath: repo.path, setUpstream: !repo.upstream }))
    )
  )
  actions.appendChild(
    makeIconBtn('sync', 'Đồng bộ (Pull rồi Push)', () =>
      runRepoAction(repo, () => orca.plugin.request('scm.sync', { repoPath: repo.path }))
    )
  )
  if (repo.webUrl) {
    actions.appendChild(
      makeIconBtn('external', `Mở kho trên ${providerLabel(repo.primaryProvider)}`, () => openExternalUrl(repo.webUrl))
    )
  }
  if (repo.pinned) {
    actions.appendChild(
      makeIconBtn('close', 'Bỏ ghim kho này', async () => {
        const ws = await orca.plugin.request('scm.unpinRepo', { repoPath: repo.path })
        state.workspaceState = ws
        showToast(`Đã bỏ ghim kho ${repo.name}.`, 'info')
        render()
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
    const tabDefs = [
      { id: 'changes', label: `Thay đổi (${repo.totalChanges})` },
      { id: 'branches', label: 'Nhánh' },
      { id: 'stashes', label: 'Stash' },
      { id: 'commits', label: 'Lịch sử' }
    ]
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
    }

    card.appendChild(body)
  }

  return card
}

function render() {
  renderTopbar()
  const prevScrollTop = el.repoList.scrollTop
  el.repoList.innerHTML = ''

  if (state.loading && !state.workspaceState) {
    const empty = makeEl('div', 'empty-state')
    empty.append(makeEl('h3', '', 'Đang quét kho Git...'), makeEl('p', '', 'Vui lòng chờ trong giây lát.'))
    el.repoList.appendChild(empty)
    return
  }

  const ws = state.workspaceState
  if (!ws || !ws.workspace.isLocal) {
    const empty = makeEl('div', 'empty-state')
    empty.append(
      makeEl('h3', '', 'Workspace từ xa chưa được hỗ trợ quét trực tiếp'),
      makeEl('p', '', 'Multi SCM hiện hỗ trợ quét kho Git trên máy cục bộ hoặc các kho được ghim thủ công.')
    )
    el.repoList.appendChild(empty)
    return
  }

  const visibleRepos = filterRepos(ws.repos, {
    query: state.searchQuery,
    onlyChanged: Boolean(state.uiState.onlyChanged),
    providerFilter: state.uiState.providerFilter || 'all',
    showCleanRepos: ws.settings.showCleanRepos
  })

  if (visibleRepos.length === 0) {
    const empty = makeEl('div', 'empty-state')
    const hasAny = ws.repos.length > 0
    empty.append(
      makeEl('h3', '', hasAny ? 'Không có kho Git khớp bộ lọc' : 'Chưa tìm thấy kho Git nào'),
      makeEl(
        'p',
        '',
        hasAny
          ? 'Thử xóa từ khóa tìm kiếm hoặc tắt bộ lọc "Chỉ kho có thay đổi".'
          : 'Tăng "Độ sâu quét thư mục con" trong Cài đặt plugin hoặc ghim thêm kho Git thủ công.'
      )
    )
    const addBtn = makeEl('button', 'btn btn-primary btn-sm', 'Ghim thêm kho Git')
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
    el.pinError.textContent = 'Vui lòng nhập đường dẫn thư mục kho Git.'
    el.pinError.classList.remove('hidden')
    return
  }
  el.pinSubmit.disabled = true
  el.pinError.classList.add('hidden')
  try {
    const ws = await orca.plugin.request('scm.pinRepo', { repoPath })
    state.workspaceState = ws
    closePinModal()
    showToast('Đã ghim kho Git vào workspace hiện tại.', 'success')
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
  return model ? `${agent} / ${model}` : `${agent} / mặc định`
}

async function loadAiInfo(refreshModels = false) {
  try {
    state.aiInfo = await orca.plugin.request('scm.ai.info', { refreshModels }, { timeoutMs: 15000 })
  } catch {
    // Keep existing aiInfo if unavailable
  }
}

function populateAiModelPresets(agentId, currentModel) {
  el.aiModelPreset.innerHTML = ''
  const defaultOpt = document.createElement('option')
  defaultOpt.value = ''
  defaultOpt.textContent = 'Mặc định của agent'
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
  customOpt.textContent = 'Tự nhập tên model bên dưới...'
  el.aiModelPreset.appendChild(customOpt)

  el.aiModelPreset.value = matched ? currentModel : '__custom__'
}

function populateAiModalFields() {
  const info = state.aiInfo
  const cfg = info?.config || {
    agent: state.workspaceState?.settings?.commitAgent || 'auto',
    model: state.workspaceState?.settings?.commitModel || '',
    language: state.workspaceState?.settings?.commitLanguage || 'vi',
    style: state.workspaceState?.settings?.commitStyle || 'conventional',
    extraPrompt: state.workspaceState?.settings?.commitExtraPrompt || ''
  }

  el.aiAgentSelect.innerHTML = ''
  const autoOpt = document.createElement('option')
  autoOpt.value = 'auto'
  autoOpt.textContent = 'Tự động chọn agent sẵn có trên máy'
  el.aiAgentSelect.appendChild(autoOpt)

  for (const a of info?.agents || []) {
    const opt = document.createElement('option')
    opt.value = a.id
    opt.textContent = `${a.label} - ${a.available ? 'Sẵn sàng' : 'Chưa cài'}`
    el.aiAgentSelect.appendChild(opt)
  }

  el.aiAgentSelect.value = cfg.agent
  el.aiModelInput.value = cfg.model || ''
  populateAiModelPresets(cfg.agent, cfg.model || '')
  el.aiLangSelect.value = cfg.language || 'vi'
  el.aiStyleSelect.value = cfg.style || 'conventional'
  el.aiExtraInput.value = cfg.extraPrompt || ''
}

async function openAiModal() {
  el.aiError.classList.add('hidden')
  el.aiModal.classList.remove('hidden')
  if (!state.aiInfo) {
    await loadAiInfo(false)
  }
  populateAiModalFields()
}

function closeAiModal() {
  el.aiModal.classList.add('hidden')
}

async function saveAiConfig() {
  el.aiSave.disabled = true
  el.aiError.classList.add('hidden')
  try {
    state.aiInfo = await orca.plugin.request('scm.ai.saveConfig', {
      agent: el.aiAgentSelect.value,
      model: el.aiModelInput.value.trim(),
      language: el.aiLangSelect.value,
      style: el.aiStyleSelect.value,
      extraPrompt: el.aiExtraInput.value
    })
    if (state.workspaceState?.settings && state.aiInfo?.config) {
      state.workspaceState.settings.commitAgent = state.aiInfo.config.agent
      state.workspaceState.settings.commitModel = state.aiInfo.config.model
      state.workspaceState.settings.commitLanguage = state.aiInfo.config.language
      state.workspaceState.settings.commitStyle = state.aiInfo.config.style
      state.workspaceState.settings.commitExtraPrompt = state.aiInfo.config.extraPrompt
    }
    closeAiModal()
    showToast(`Đã lưu cấu hình AI: ${getActiveAiSummary()}`, 'success')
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
  showToast(`${repo.name}: Đang tạo gợi ý commit bằng ${getActiveAiSummary()}...`, 'info', 0)
  try {
    const res = await orca.plugin.request(
      'scm.ai.suggestCommit',
      { repoPath: repo.path },
      { timeoutMs: 110000 }
    )
    state.uiState.drafts[repo.id] = res.message
    scheduleSaveUiState()
    const scopeText = res.scope === 'staged' ? 'tệp đã stage' : 'tệp thay đổi'
    showToast(
      `${repo.name}: Đã gợi ý commit bằng ${res.agentUsed} (${res.modelUsed}) từ ${res.fileCount} ${scopeText}.`,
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
  el.btnRefresh.innerHTML = createSvgIcon('refresh')
  el.btnFetchAll.innerHTML = createSvgIcon('fetch')
  el.btnViewMode.innerHTML = createSvgIcon('list')
  el.btnOnlyChanged.innerHTML = createSvgIcon('filter')
  el.btnAiConfig.innerHTML = createSvgIcon('sparkle')
  el.btnPinRepo.innerHTML = createSvgIcon('pin')
  el.pinModalClose.innerHTML = createSvgIcon('close')
  el.aiModalClose.innerHTML = createSvgIcon('close')

  el.btnAiConfig.addEventListener('click', () => void openAiModal())
  el.aiModalClose.addEventListener('click', closeAiModal)
  el.aiCancel.addEventListener('click', closeAiModal)
  el.aiSave.addEventListener('click', () => void saveAiConfig())
  el.aiRefreshModels.addEventListener('click', async () => {
    el.aiRefreshModels.disabled = true
    await loadAiInfo(true)
    populateAiModalFields()
    el.aiRefreshModels.disabled = false
  })
  el.aiAgentSelect.addEventListener('change', () => {
    populateAiModelPresets(el.aiAgentSelect.value, el.aiModelInput.value.trim())
  })
  el.aiModelPreset.addEventListener('change', () => {
    if (el.aiModelPreset.value !== '__custom__') {
      el.aiModelInput.value = el.aiModelPreset.value
    } else {
      el.aiModelInput.focus()
    }
  })
  el.aiModelInput.addEventListener('input', () => {
    populateAiModelPresets(el.aiAgentSelect.value, el.aiModelInput.value.trim())
  })

  el.btnRefresh.addEventListener('click', () => void loadWorkspaceState(true))
  el.btnFetchAll.addEventListener('click', async () => {
    showToast('Đang fetch tất cả kho Git...', 'info', 0)
    try {
      const res = await orca.plugin.request('scm.fetchAll', undefined, { timeoutMs: 120000 })
      state.workspaceState = res.state
      if (res.failed.length > 0) {
        showToast(`Fetch xong ${res.fetched} kho, lỗi ${res.failed.length} kho: ${res.failed[0]}`, 'error', 6500)
      } else {
        showToast(`Đã fetch thành công ${res.fetched} kho Git.`, 'success')
      }
      render()
    } catch (err) {
      showToast(`Lỗi fetch tất cả: ${err?.message || err}`, 'error', 6000)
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
      if (!el.diffOverlay.classList.contains('hidden')) closeDiffOverlay()
      else if (!el.aiModal.classList.contains('hidden')) closeAiModal()
      else if (!el.pinModal.classList.contains('hidden')) closePinModal()
      else if (!el.confirmBar.classList.contains('hidden')) hideConfirm()
    }
  })
}

async function bootstrap() {
  initStaticControls()

  try {
    const savedUi = await orca.plugin.request('scm.uiState.get')
    if (savedUi && typeof savedUi === 'object') {
      state.uiState = { ...state.uiState, ...savedUi }
    }
  } catch {
    // Use default UI state if storage is not ready yet.
  }

  void loadAiInfo(false).then(() => render())

  orca.plugin.on('scm.stateUpdated', (nextState) => {
    state.workspaceState = nextState
    render()
  })

  orca.plugin.on('scm.toast', ({ tone, message }) => {
    showToast(message, tone)
  })

  orca.on('theme', () => {
    // Orca updates CSS variables and html.light / html.dark automatically.
  })

  await loadWorkspaceState(true)
}

void bootstrap()
