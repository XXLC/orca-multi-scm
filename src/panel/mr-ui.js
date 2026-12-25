import { createSvgIconNode, pluginRequest, providerLabel, setIconContent } from './tree.js'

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

export function getHostingRemotes(repo) {
  return (repo?.remotes || []).filter((r) => r.provider === 'gitlab' || r.provider === 'github')
}

export function pickDefaultHostingRemote(repo, preferredName) {
  const remotes = getHostingRemotes(repo)
  if (remotes.length === 0) return null
  if (preferredName) {
    const exact = remotes.find((r) => r.name === preferredName)
    if (exact) return exact
  }
  return (
    remotes.find((r) => r.name === 'upstream') ||
    remotes.find((r) => r.name === 'origin') ||
    remotes[0]
  )
}

function ciPillMeta(ciStatus, tr) {
  switch (ciStatus) {
    case 'passed':
      return { cls: 'pill-success', text: tr('mrCiPass') }
    case 'failed':
      return { cls: 'pill-danger', text: tr('mrCiFail') }
    case 'running':
      return { cls: 'pill-warning', text: tr('mrCiRun') }
    case 'pending':
      return { cls: 'pill-muted', text: tr('mrCiPending') }
    default:
      return null
  }
}

function formatShortDate(iso) {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const diffMin = Math.floor((Date.now() - d.getTime()) / 60000)
    if (diffMin < 1) return 'now'
    if (diffMin < 60) return `${diffMin}m`
    const diffHr = Math.floor(diffMin / 60)
    if (diffHr < 24) return `${diffHr}h`
    const diffDay = Math.floor(diffHr / 24)
    if (diffDay < 30) return `${diffDay}d`
    return d.toISOString().slice(0, 10)
  } catch {
    return ''
  }
}

async function copyTextToClipboard(text, showToast, tr) {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
    } else {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.position = 'fixed'
      ta.style.opacity = '0'
      document.body.appendChild(ta)
      let copied = false
      try {
        ta.select()
        copied = document.execCommand('copy')
      } finally {
        ta.remove()
      }
      if (!copied) {
        throw new Error('Clipboard copy command failed.')
      }
    }
    showToast(tr('mrCopiedFixContext'), 'success')
  } catch (err) {
    showToast(err?.message || String(err), 'error')
  }
}

function buildFixContextSnippet(detail, thread) {
  const parts = [`MR/PR: ${detail.displayId} ${detail.title} (${detail.sourceBranch} -> ${detail.targetBranch})`]
  if (thread.filePath) {
    const ln = thread.newLine ?? thread.oldLine
    parts.push(`Location: ${thread.filePath}${ln ? `:${ln}` : ''}`)
    const file = (detail.files || []).find((f) => f.path === thread.filePath || f.oldPath === thread.filePath)
    if (file && ln) {
      const idx = file.lines.findIndex((l) => l.newLine === ln || l.oldLine === ln)
      if (idx >= 0) {
        const slice = file.lines.slice(Math.max(0, idx - 3), Math.min(file.lines.length, idx + 4))
        const hunkText = slice
          .map((l) => {
            const sign = l.type === 'add' ? '+' : l.type === 'del' ? '-' : l.type === 'hunk' ? '' : ' '
            return `${sign}${l.text}`
          })
          .join('\n')
        parts.push(`Diff excerpt:\n${hunkText}`)
      }
    }
  }
  const commentsText = thread.comments.map((c) => `${c.author}: ${c.body}`).join('\n')
  parts.push(`Review discussion:\n${commentsText}`)
  return parts.join('\n\n')
}

export function createMrController(ctx) {
  const {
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
  } = ctx

  const mrState = {
    filtersByRepo: new Map(), // repoId -> { remoteName, state, scope, assignee, milestone, search }
    listByRepo: new Map(), // repoId -> { loading, error, data }
    listReqGenByRepo: new Map(), // repoId -> monotonic request generation
    overlay: null, // null | { kind: 'create', ... } | { kind: 'review', ... }
    hostsLoading: false,
    hostsData: null,
    needsReview: null,
    needsReviewLoading: false,
    needsReviewError: null
  }

  function getRepoFilter(repo) {
    let f = mrState.filtersByRepo.get(repo.id)
    if (!f) {
      const defRemote = pickDefaultHostingRemote(repo)
      f = {
        remoteName: defRemote?.name || '',
        state: 'open',
        scope: 'all',
        assignee: '',
        milestone: '',
        search: ''
      }
      mrState.filtersByRepo.set(repo.id, f)
    }
    return f
  }

  async function loadNeedsReviewSummary(refresh = false) {
    if (mrState.needsReviewLoading) return
    mrState.needsReviewLoading = true
    try {
      const summary = await pluginRequest(
        'scm.mr.needsReviewSummary',
        { refresh },
        { timeoutMs: 25000 }
      )
      mrState.needsReview = summary
      mrState.needsReviewError = summary.errors?.length > 0 ? summary.errors[0] : null
      if (summary.errors?.length > 0 && refresh) {
        showToast(summary.errors[0], 'warning', 5000)
      }
    } catch (err) {
      const msg = err?.message || String(err)
      mrState.needsReviewError = msg
      if (refresh) {
        showToast(msg, 'warning', 5000)
      }
    } finally {
      mrState.needsReviewLoading = false
      render()
    }
  }

  function getNeedsReviewRepoIds() {
    const set = new Set()
    const byRepo = mrState.needsReview?.byRepo || {}
    for (const [repoId, info] of Object.entries(byRepo)) {
      if (info && info.needsReviewCount > 0) set.add(repoId)
    }
    return set
  }

  function getCurrentBranchMrBadge(repo) {
    const cachedList = mrState.listByRepo.get(repo.id)?.data
    if (cachedList?.items) {
      const match = cachedList.items.find(
        (m) => m.state === 'open' && m.sourceBranch && m.sourceBranch === repo.branch
      )
      if (match) {
        return {
          number: match.number,
          displayId: match.displayId,
          title: match.title,
          ciStatus: match.ciStatus,
          webUrl: match.webUrl,
          remoteName: cachedList.remoteName
        }
      }
    }
    return mrState.needsReview?.byRepo?.[repo.id]?.currentBranchMr || null
  }

  function getNeedsReviewTotalCount() {
    return mrState.needsReview?.totalNeedsReview ?? null
  }

  async function loadMrsForRepo(repo, force = false) {
    const existing = mrState.listByRepo.get(repo.id)
    if (!force && existing?.loading) return
    if (!force && existing?.data) {
      render()
      return
    }
    const f = getRepoFilter(repo)
    const reqGen = (mrState.listReqGenByRepo.get(repo.id) || 0) + 1
    mrState.listReqGenByRepo.set(repo.id, reqGen)
    mrState.listByRepo.set(repo.id, { loading: true, error: null, data: existing?.data || null })
    render()

    try {
      const res = await pluginRequest(
        'scm.mr.list',
        {
          repoPath: repo.path,
          remoteName: f.remoteName || undefined,
          state: f.state,
          scope: f.scope,
          assignee: f.assignee || undefined,
          milestone: f.milestone || undefined,
          search: f.search || undefined
        },
        { timeoutMs: 30000 }
      )
      if (mrState.listReqGenByRepo.get(repo.id) !== reqGen) return
      mrState.listByRepo.set(repo.id, { loading: false, error: null, data: res })
    } catch (err) {
      if (mrState.listReqGenByRepo.get(repo.id) !== reqGen) return
      mrState.listByRepo.set(repo.id, {
        loading: false,
        error: err?.message || String(err),
        data: existing?.data || null
      })
    }
    render()
  }

  function renderMrsTab(repo) {
    const panel = makeEl('div', 'repo-panel')
    const remotes = getHostingRemotes(repo)
    if (remotes.length === 0) {
      panel.appendChild(makeEl('div', 'clean-note', tr('mrAuthNeeded', { host: repo.name })))
      const cfgBtn = makeEl('button', 'btn btn-xs', tr('mrConfigureAuth'))
      cfgBtn.type = 'button'
      cfgBtn.addEventListener('click', () => void openHostsModal())
      panel.appendChild(cfgBtn)
      return panel
    }

    const f = getRepoFilter(repo)
    const activeRemote = pickDefaultHostingRemote(repo, f.remoteName) || remotes[0]
    const isGitLab = activeRemote.provider === 'gitlab'
    const entry = mrState.listByRepo.get(repo.id) || { loading: false, error: null, data: null }

    // Top row: remote selector (if >1) + refresh + Create MR/PR button
    const topBar = makeEl('div', 'mr-toolbar')
    const leftControls = makeEl('div', 'mr-filter-chips')
    if (remotes.length > 1) {
      const remSel = document.createElement('select')
      remSel.className = 'select-input'
      remSel.style.width = 'auto'
      remSel.style.padding = '2px 6px'
      remSel.style.fontSize = '11px'
      for (const r of remotes) {
        const opt = document.createElement('option')
        opt.value = r.name
        opt.textContent = `${r.name} (${r.repoSlug})`
        remSel.appendChild(opt)
      }
      remSel.value = activeRemote.name
      remSel.addEventListener('change', () => {
        f.remoteName = remSel.value
        void loadMrsForRepo(repo, true)
      })
      leftControls.appendChild(remSel)
    } else {
      leftControls.appendChild(makeEl('span', 'pill pill-muted mono', activeRemote.host))
    }

    const rightControls = makeEl('div', 'mr-filter-chips')
    rightControls.appendChild(
      makeIconBtn('refresh', tr('tipRefreshRepo'), () => loadMrsForRepo(repo, true))
    )
    const createBtn = makeEl(
      'button',
      'btn btn-primary btn-xs',
      isGitLab ? tr('mrCreateBtn') : tr('prCreateBtn')
    )
    createBtn.type = 'button'
    createBtn.addEventListener('click', () => void openCreateMrOverlay(repo, { remoteName: activeRemote.name }))
    rightControls.appendChild(createBtn)
    topBar.append(leftControls, rightControls)
    panel.appendChild(topBar)

    // State & scope filter chips
    const chipRow = makeEl('div', 'mr-filter-chips')
    const stateScopePresets = [
      { key: 'open:all', label: tr('mrStateOpen'), state: 'open', scope: 'all' },
      { key: 'open:review', label: tr('mrScopeReview'), state: 'open', scope: 'review_requested' },
      { key: 'open:assigned', label: tr('mrScopeAssigned'), state: 'open', scope: 'assigned_to_me' },
      { key: 'open:created', label: tr('mrScopeCreated'), state: 'open', scope: 'created_by_me' },
      { key: 'merged:all', label: tr('mrStateMerged'), state: 'merged', scope: 'all' },
      { key: 'closed:all', label: tr('mrStateClosed'), state: 'closed', scope: 'all' }
    ]
    for (const p of stateScopePresets) {
      const active = f.state === p.state && f.scope === p.scope
      const chip = makeEl('button', `filter-chip ${active ? 'active' : ''}`.trim(), p.label)
      chip.type = 'button'
      chip.addEventListener('click', () => {
        f.state = p.state
        f.scope = p.scope
        void loadMrsForRepo(repo, true)
      })
      chipRow.appendChild(chip)
    }
    panel.appendChild(chipRow)

    // Search + Assignee + Milestone filters
    const searchInput = document.createElement('input')
    searchInput.type = 'search'
    searchInput.className = 'search-input'
    searchInput.placeholder = tr('mrSearchPlaceholder')
    searchInput.value = f.search
    let searchTimer = null
    searchInput.addEventListener('input', () => {
      f.search = searchInput.value
      if (searchTimer) clearTimeout(searchTimer)
      searchTimer = setTimeout(() => void loadMrsForRepo(repo, true), 350)
    })
    panel.appendChild(searchInput)

    const filterGrid = makeEl('div', 'mr-filter-grid')
    const assigneeSel = document.createElement('select')
    assigneeSel.className = 'select-input'
    const allAssignOpt = document.createElement('option')
    allAssignOpt.value = ''
    allAssignOpt.textContent = tr('mrAssigneeAll')
    assigneeSel.appendChild(allAssignOpt)
    const assignees = Array.from(new Set([...(entry.data?.assignees || []), ...(f.assignee ? [f.assignee] : [])]))
    for (const a of assignees) {
      const opt = document.createElement('option')
      opt.value = a
      opt.textContent = a
      assigneeSel.appendChild(opt)
    }
    assigneeSel.value = f.assignee
    assigneeSel.addEventListener('change', () => {
      f.assignee = assigneeSel.value
      void loadMrsForRepo(repo, true)
    })

    const milestoneSel = document.createElement('select')
    milestoneSel.className = 'select-input'
    const allMileOpt = document.createElement('option')
    allMileOpt.value = ''
    allMileOpt.textContent = tr('mrMilestoneAll')
    milestoneSel.appendChild(allMileOpt)
    const milestones = Array.from(new Set([...(entry.data?.milestones || []), ...(f.milestone ? [f.milestone] : [])]))
    for (const m of milestones) {
      const opt = document.createElement('option')
      opt.value = m
      opt.textContent = m
      milestoneSel.appendChild(opt)
    }
    milestoneSel.value = f.milestone
    milestoneSel.addEventListener('change', () => {
      f.milestone = milestoneSel.value
      void loadMrsForRepo(repo, true)
    })
    filterGrid.append(assigneeSel, milestoneSel)
    panel.appendChild(filterGrid)

    if (entry.error) {
      const errBox = makeEl('div', 'error-note')
      errBox.appendChild(makeEl('div', '', entry.error))
      if (/authentication|not configured|401|403/i.test(entry.error)) {
        const authBtn = makeEl('button', 'btn btn-xs', tr('mrConfigureAuth'))
        authBtn.type = 'button'
        authBtn.style.marginTop = '6px'
        authBtn.addEventListener('click', () => void openHostsModal())
        errBox.appendChild(authBtn)
      }
      panel.appendChild(errBox)
    }

    if (entry.loading && !entry.data) {
      panel.appendChild(makeEl('div', 'clean-note', tr('mrLoading')))
      return panel
    }

    const items = entry.data?.items || []
    if (items.length === 0) {
      panel.appendChild(makeEl('div', 'clean-note', tr('mrEmpty')))
      return panel
    }

    const list = makeEl('div', 'sub-list')
    for (const item of items) {
      const card = makeEl('div', 'mr-card')
      card.addEventListener('click', () =>
        void openReviewMrOverlay(repo, item.number, { remoteName: activeRemote.name })
      )

      const titleRow = makeEl('div', 'mr-card-title')
      const idSpan = makeEl('span', 'mono', `${item.displayId} `)
      idSpan.style.color = 'var(--orca-muted-foreground)'
      titleRow.append(idSpan, document.createTextNode(item.title))

      const metaRow = makeEl('div', 'mr-card-meta mono')
      metaRow.textContent = `${item.sourceBranch} -> ${item.targetBranch} | ${item.author} | ${formatShortDate(item.updatedAt)}`

      const badges = makeEl('div', 'mr-badges')
      if (item.draft) badges.appendChild(makeEl('span', 'pill pill-muted', tr('mrDraft')))
      if (item.state === 'merged') badges.appendChild(makeEl('span', 'pill pill-info', tr('mrStateMerged')))
      const ci = ciPillMeta(item.ciStatus, tr)
      if (ci) badges.appendChild(makeEl('span', `pill ${ci.cls}`, ci.text))
      if (item.hasConflicts) badges.appendChild(makeEl('span', 'pill pill-danger', tr('mrConflicts')))
      if (item.unresolvedCount > 0) {
        badges.appendChild(makeEl('span', 'pill pill-warning', tr('mrUnresolved', { count: item.unresolvedCount })))
      }
      if (item.milestone) badges.appendChild(makeEl('span', 'pill pill-muted', item.milestone))
      for (const lbl of (item.labels || []).slice(0, 3)) {
        badges.appendChild(makeEl('span', 'pill pill-muted', lbl))
      }

      card.append(titleRow, metaRow, badges)
      list.appendChild(card)
    }
    panel.appendChild(list)
    return panel
  }

  // ---------------- Create MR / PR Overlay ----------------

  function closeMrOverlay() {
    mrState.overlay = null
    el.mrOverlay.classList.add('hidden')
    el.mrOverlayShell.replaceChildren()
  }

  async function openCreateMrOverlay(repo, options = {}) {
    const remotes = getHostingRemotes(repo)
    const activeRemote = pickDefaultHostingRemote(repo, options.remoteName) || remotes[0]
    if (!activeRemote) {
      showToast(tr('mrAuthNeeded', { host: repo.name }), 'warning')
      void openHostsModal()
      return
    }

    const savedDraft = state.uiState.mrDrafts?.[repo.id] || { title: '', description: '' }
    mrState.overlay = {
      kind: 'create',
      repo,
      remoteName: activeRemote.name,
      provider: activeRemote.provider,
      loading: true,
      submitting: false,
      draftingAi: false,
      error: null,
      meta: null,
      metaReqGen: 0,
      pushTouchedByUser: false,
      form: {
        sourceBranch: options.sourceBranch || repo.branch || '',
        targetBranch: '',
        templateIdx: '-1',
        title: savedDraft.title || '',
        description: savedDraft.description || '',
        reviewers: '',
        assignees: '',
        milestone: '',
        labels: '',
        draft: false,
        squash: true,
        deleteSourceBranch: true,
        pushBeforeCreate: true
      }
    }
    el.mrOverlay.classList.remove('hidden')
    renderMrOverlay()

    await reloadCreateMeta()
  }

  async function reloadCreateMeta() {
    const ov = mrState.overlay
    if (!ov || ov.kind !== 'create') return
    const reqGen = ++ov.metaReqGen
    const snapRemote = ov.remoteName
    const snapSource = ov.form.sourceBranch
    const snapTarget = ov.form.targetBranch
    ov.loading = true
    ov.error = null
    renderMrOverlay()
    try {
      const meta = await pluginRequest(
        'scm.mr.meta',
        {
          repoPath: ov.repo.path,
          remoteName: snapRemote,
          sourceBranch: snapSource || undefined,
          targetBranch: snapTarget || undefined
        },
        { timeoutMs: 25000 }
      )
      if (
        mrState.overlay !== ov ||
        ov.metaReqGen !== reqGen ||
        ov.remoteName !== snapRemote ||
        ov.form.sourceBranch !== snapSource ||
        ov.form.targetBranch !== snapTarget
      ) {
        return
      }
      ov.meta = meta
      ov.provider = meta.provider
      if (!ov.form.sourceBranch) ov.form.sourceBranch = meta.currentBranch
      if (!ov.form.targetBranch) ov.form.targetBranch = meta.defaultBranch
      if (!ov.pushTouchedByUser) {
        ov.form.pushBeforeCreate = meta.unpushedCommits > 0
      }
    } catch (err) {
      if (mrState.overlay !== ov || ov.metaReqGen !== reqGen) return
      ov.error = err?.message || String(err)
    } finally {
      if (mrState.overlay === ov && ov.metaReqGen === reqGen) {
        ov.loading = false
        renderMrOverlay()
      }
    }
  }

  function persistMrDraft(repoId, title, description) {
    if (!state.uiState.mrDrafts) state.uiState.mrDrafts = {}
    state.uiState.mrDrafts[repoId] = { title, description }
    scheduleSaveUiState()
  }

  function renderCreateOverlay(ov) {
    const shell = el.mrOverlayShell
    shell.replaceChildren()
    const isGL = ov.provider === 'gitlab'

    const header = makeEl('div', 'diff-header')
    const titleWrap = makeEl('div', 'diff-title-wrap')
    titleWrap.append(
      makeEl('div', 'diff-title', isGL ? tr('mrCreateTitle') : tr('prCreateTitle')),
      makeEl('div', 'diff-subtitle mono', `${ov.repo.name} (${ov.meta?.host || ov.remoteName})`)
    )
    const actions = makeEl('div', 'diff-actions')
    if (ov.repo.newMrUrl) {
      const webBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('openOnWeb'))
      webBtn.type = 'button'
      webBtn.addEventListener('click', () => void openExternalUrl(ov.repo.newMrUrl))
      actions.appendChild(webBtn)
    }
    actions.appendChild(makeIconBtn('close', tr('close'), closeMrOverlay))
    header.append(titleWrap, actions)
    shell.appendChild(header)

    const body = makeEl('div', 'mr-overlay-body')
    if (ov.error) {
      body.appendChild(makeEl('div', 'error-note', ov.error))
    }
    if (ov.loading && !ov.meta) {
      body.appendChild(makeEl('div', 'clean-note', tr('loading')))
      shell.appendChild(body)
      return
    }

    const remotes = getHostingRemotes(ov.repo)
    if (remotes.length > 1) {
      const fg = makeEl('div', 'field-group')
      fg.appendChild(makeEl('label', 'field-label', tr('mrRemoteLabel')))
      const sel = document.createElement('select')
      sel.className = 'select-input'
      for (const r of remotes) {
        const opt = document.createElement('option')
        opt.value = r.name
        opt.textContent = `${r.name} (${r.host}/${r.repoSlug})`
        sel.appendChild(opt)
      }
      sel.value = ov.remoteName
      sel.addEventListener('change', () => {
        ov.remoteName = sel.value
        ov.form.targetBranch = ''
        ov.pushTouchedByUser = false
        void reloadCreateMeta()
      })
      fg.appendChild(sel)
      body.appendChild(fg)
    }

    const meta = ov.meta
    const branches = meta?.branches?.length ? meta.branches : [ov.form.sourceBranch, ov.form.targetBranch].filter(Boolean)

    const branchRow = makeEl('div', 'field-row-2')
    const srcGroup = makeEl('div', 'field-group')
    srcGroup.appendChild(makeEl('label', 'field-label', tr('mrSourceBranch')))
    const srcSel = document.createElement('select')
    srcSel.className = 'select-input mono'
    for (const b of branches) {
      const opt = document.createElement('option')
      opt.value = b
      opt.textContent = b
      srcSel.appendChild(opt)
    }
    srcSel.value = ov.form.sourceBranch
    srcSel.addEventListener('change', () => {
      ov.form.sourceBranch = srcSel.value
      void reloadCreateMeta()
    })
    srcGroup.appendChild(srcSel)

    const tgtGroup = makeEl('div', 'field-group')
    tgtGroup.appendChild(makeEl('label', 'field-label', tr('mrTargetBranch')))
    const tgtSel = document.createElement('select')
    tgtSel.className = 'select-input mono'
    for (const b of branches) {
      const opt = document.createElement('option')
      opt.value = b
      opt.textContent = b
      tgtSel.appendChild(opt)
    }
    tgtSel.value = ov.form.targetBranch
    tgtSel.addEventListener('change', () => {
      ov.form.targetBranch = tgtSel.value
      void reloadCreateMeta()
    })
    tgtGroup.appendChild(tgtSel)
    branchRow.append(srcGroup, tgtGroup)
    body.appendChild(branchRow)

    // Unpushed commits & compare summary box
    const infoBox = makeEl('div', 'mr-section-box')
    const statRow = makeEl('div', 'mr-toolbar')
    statRow.appendChild(
      makeEl(
        'span',
        'mono',
        `${meta?.aheadOfTarget ?? 0} commits | ${meta?.changedFilesCount ?? 0} files`
      )
    )
    if ((meta?.unpushedCommits ?? 0) > 0) {
      statRow.appendChild(
        makeEl('span', 'pill pill-warning', tr('mrUnpushedWarn', { count: meta.unpushedCommits }))
      )
    }
    const autoPushLbl = makeEl('label', 'checkbox-label')
    const autoPushInp = document.createElement('input')
    autoPushInp.type = 'checkbox'
    autoPushInp.checked = Boolean(ov.form.pushBeforeCreate)
    autoPushInp.addEventListener('change', () => {
      ov.pushTouchedByUser = true
      ov.form.pushBeforeCreate = autoPushInp.checked
    })
    autoPushLbl.append(autoPushInp, document.createTextNode(tr('mrAutoPushLabel')))
    infoBox.append(statRow, autoPushLbl)
    body.appendChild(infoBox)

    // Local MR/PR Template selector (if templates exist)
    if (meta?.templates?.length > 0) {
      const tplGroup = makeEl('div', 'field-group')
      tplGroup.appendChild(makeEl('label', 'field-label', tr('mrTemplateLabel')))
      const tplSel = document.createElement('select')
      tplSel.className = 'select-input'
      const noneOpt = document.createElement('option')
      noneOpt.value = '-1'
      noneOpt.textContent = tr('mrTemplateNone')
      tplSel.appendChild(noneOpt)
      meta.templates.forEach((tpl, idx) => {
        const opt = document.createElement('option')
        opt.value = String(idx)
        opt.textContent = `${tpl.name} (${tpl.path})`
        tplSel.appendChild(opt)
      })
      tplSel.value = ov.form.templateIdx
      tplSel.addEventListener('change', () => {
        ov.form.templateIdx = tplSel.value
        const idx = Number(tplSel.value)
        if (idx >= 0 && meta.templates[idx]) {
          ov.form.description = meta.templates[idx].content
          persistMrDraft(ov.repo.id, ov.form.title, ov.form.description)
          renderMrOverlay()
        }
      })
      tplGroup.appendChild(tplSel)
      body.appendChild(tplGroup)
    }

    // AI Draft button row
    const aiRow = makeEl('div', 'mr-toolbar')
    aiRow.appendChild(makeEl('label', 'field-label', tr('mrTitleLabel')))
    const aiDraftBtn = makeEl('button', 'btn btn-xs')
    aiDraftBtn.type = 'button'
    aiDraftBtn.disabled = ov.draftingAi || ov.submitting
    aiDraftBtn.append(
      createSvgIconNode('sparkle'),
      makeEl('span', '', ov.draftingAi ? tr('mrAiDrafting') : tr('mrAiDraftBtn'))
    )
    aiDraftBtn.addEventListener('click', async () => {
      const startTitle = ov.form.title
      const startDesc = ov.form.description
      ov.draftingAi = true
      ov.error = null
      renderMrOverlay()
      try {
        const idx = Number(ov.form.templateIdx)
        const tplContent = idx >= 0 && meta?.templates?.[idx] ? meta.templates[idx].content : undefined
        const res = await pluginRequest(
          'scm.ai.draftMr',
          {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName,
            sourceBranch: ov.form.sourceBranch,
            targetBranch: ov.form.targetBranch,
            templateContent: tplContent,
            clientLocale: getEffectiveCommitLocale()
          },
          { timeoutMs: 120000 }
        )
        if (mrState.overlay !== ov) return
        const titleChanged = ov.form.title !== startTitle
        const descChanged = ov.form.description !== startDesc
        if (!titleChanged) ov.form.title = res.title
        if (!descChanged) ov.form.description = res.description
        if (!titleChanged || !descChanged) {
          persistMrDraft(ov.repo.id, ov.form.title, ov.form.description)
        }
        if (titleChanged || descChanged) {
          showToast('Kept your newer edits while applying AI draft.', 'warning', 4500)
        } else {
          showToast(
            `AI drafted via ${res.agentUsed} (${res.modelUsed}${res.effortUsed ? `, ${res.effortUsed}` : ''}).`,
            'success'
          )
        }
      } catch (err) {
        if (mrState.overlay !== ov) return
        ov.error = err?.message || String(err)
      } finally {
        if (mrState.overlay === ov) {
          ov.draftingAi = false
          renderMrOverlay()
        }
      }
    })
    aiRow.appendChild(aiDraftBtn)
    body.appendChild(aiRow)

    const titleInput = document.createElement('input')
    titleInput.type = 'text'
    titleInput.className = 'text-input'
    titleInput.placeholder = tr('mrTitlePlaceholder')
    titleInput.value = ov.form.title
    titleInput.addEventListener('input', () => {
      ov.form.title = titleInput.value
      persistMrDraft(ov.repo.id, ov.form.title, ov.form.description)
    })
    body.appendChild(titleInput)

    const descGroup = makeEl('div', 'field-group')
    descGroup.appendChild(makeEl('label', 'field-label', tr('mrDescLabel')))
    const descTa = document.createElement('textarea')
    descTa.className = 'commit-input'
    descTa.rows = 6
    descTa.placeholder = tr('mrDescPlaceholder')
    descTa.value = ov.form.description
    descTa.addEventListener('input', () => {
      ov.form.description = descTa.value
      persistMrDraft(ov.repo.id, ov.form.title, ov.form.description)
    })
    descGroup.appendChild(descTa)
    body.appendChild(descGroup)

    // Reviewers & Assignees (with datalist autocomplete from repo members)
    const peopleRow = makeEl('div', 'field-row-2')
    const membersListId = 'mr-members-datalist'
    const dl = document.createElement('datalist')
    dl.id = membersListId
    for (const m of meta?.members || []) {
      const opt = document.createElement('option')
      opt.value = m.username
      opt.label = m.name !== m.username ? `${m.name} (${m.username})` : m.username
      dl.appendChild(opt)
    }
    body.appendChild(dl)

    const revGroup = makeEl('div', 'field-group')
    revGroup.appendChild(makeEl('label', 'field-label', tr('mrReviewersLabel')))
    const revInp = document.createElement('input')
    revInp.className = 'text-input'
    revInp.setAttribute('list', membersListId)
    revInp.value = ov.form.reviewers
    revInp.addEventListener('input', () => {
      ov.form.reviewers = revInp.value
    })
    revGroup.appendChild(revInp)

    const asnGroup = makeEl('div', 'field-group')
    asnGroup.appendChild(makeEl('label', 'field-label', tr('mrAssigneesLabel')))
    const asnInp = document.createElement('input')
    asnInp.className = 'text-input'
    asnInp.setAttribute('list', membersListId)
    asnInp.value = ov.form.assignees
    asnInp.addEventListener('input', () => {
      ov.form.assignees = asnInp.value
    })
    asnGroup.appendChild(asnInp)
    peopleRow.append(revGroup, asnGroup)
    body.appendChild(peopleRow)

    // Milestone & Labels
    const metaRow = makeEl('div', 'field-row-2')
    const msGroup = makeEl('div', 'field-group')
    msGroup.appendChild(makeEl('label', 'field-label', tr('mrMilestoneLabel')))
    const msSel = document.createElement('select')
    msSel.className = 'select-input'
    const msEmpty = document.createElement('option')
    msEmpty.value = ''
    msEmpty.textContent = '-'
    msSel.appendChild(msEmpty)
    for (const ms of meta?.milestones || []) {
      const opt = document.createElement('option')
      opt.value = ms.id
      opt.textContent = ms.title
      msSel.appendChild(opt)
    }
    msSel.value = ov.form.milestone
    msSel.addEventListener('change', () => {
      ov.form.milestone = msSel.value
    })
    msGroup.appendChild(msSel)

    const lblGroup = makeEl('div', 'field-group')
    lblGroup.appendChild(makeEl('label', 'field-label', tr('mrLabelsLabel')))
    const lblInp = document.createElement('input')
    lblInp.className = 'text-input'
    lblInp.placeholder = (meta?.labels || []).slice(0, 4).join(', ')
    lblInp.value = ov.form.labels
    lblInp.addEventListener('input', () => {
      ov.form.labels = lblInp.value
    })
    lblGroup.appendChild(lblInp)
    metaRow.append(msGroup, lblGroup)
    body.appendChild(metaRow)

    // Checkboxes
    const optBox = makeEl('div', 'mr-section-box')
    const mkCheck = (labelText, key) => {
      const lbl = makeEl('label', 'checkbox-label')
      const inp = document.createElement('input')
      inp.type = 'checkbox'
      inp.checked = Boolean(ov.form[key])
      inp.addEventListener('change', () => {
        ov.form[key] = inp.checked
      })
      lbl.append(inp, document.createTextNode(labelText))
      return lbl
    }
    optBox.append(
      mkCheck(tr('mrOptDraft'), 'draft'),
      mkCheck(tr('mrOptSquash'), 'squash'),
      mkCheck(tr('mrOptDeleteSrc'), 'deleteSourceBranch')
    )
    body.appendChild(optBox)
    shell.appendChild(body)

    const footer = makeEl('div', 'mr-overlay-footer')
    const cancelBtn = makeEl('button', 'btn btn-ghost btn-sm', tr('cancel'))
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', closeMrOverlay)

    const submitBtn = makeEl(
      'button',
      'btn btn-primary btn-sm',
      isGL ? tr('mrSubmitCreate') : tr('prSubmitCreate')
    )
    submitBtn.type = 'button'
    submitBtn.disabled = ov.submitting || ov.draftingAi
    submitBtn.addEventListener('click', async () => {
      const submittedTitle = ov.form.title
      const submittedDesc = ov.form.description
      ov.submitting = true
      ov.error = null
      renderMrOverlay()
      try {
        const splitCsv = (s) =>
          String(s || '')
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean)
        const res = await pluginRequest(
          'scm.mr.create',
          {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName,
            sourceBranch: ov.form.sourceBranch,
            targetBranch: ov.form.targetBranch,
            title: ov.form.title.trim(),
            description: ov.form.description,
            draft: ov.form.draft,
            squash: ov.form.squash,
            deleteSourceBranch: ov.form.deleteSourceBranch,
            pushBeforeCreate: ov.form.pushBeforeCreate,
            reviewerUsernames: splitCsv(ov.form.reviewers),
            assigneeUsernames: splitCsv(ov.form.assignees),
            milestone: ov.form.milestone || null,
            labels: splitCsv(ov.form.labels)
          },
          { timeoutMs: 60000 }
        )
        if (ov.form.title === submittedTitle && ov.form.description === submittedDesc) {
          persistMrDraft(ov.repo.id, '', '')
        }
        showToast(`${ov.repo.name}: ${res.message}`, 'success', 4500)
        void loadMrsForRepo(ov.repo, true)
        void openReviewMrOverlay(ov.repo, res.mr.number, { remoteName: ov.remoteName })
      } catch (err) {
        const errMsg = err?.message || String(err)
        if (/timeout|timed out|abort|network|ECONNRESET|ETIMEDOUT/i.test(errMsg)) {
          try {
            const listRes = await pluginRequest(
              'scm.mr.list',
              {
                repoPath: ov.repo.path,
                remoteName: ov.remoteName,
                state: 'open',
                scope: 'all'
              },
              { timeoutMs: 20000 }
            )
            const existing = (listRes.items || []).find(
              (m) =>
                m.sourceBranch === ov.form.sourceBranch &&
                m.targetBranch === ov.form.targetBranch
            )
            if (existing) {
              if (ov.form.title === submittedTitle && ov.form.description === submittedDesc) {
                persistMrDraft(ov.repo.id, '', '')
              }
              showToast(`${ov.repo.name}: Opened existing ${existing.displayId}.`, 'success', 4500)
              void loadMrsForRepo(ov.repo, true)
              void openReviewMrOverlay(ov.repo, existing.number, { remoteName: ov.remoteName })
              return
            }
          } catch {
            // Reconciliation failed; fall through to display original error
          }
        }
        ov.error = errMsg
        ov.submitting = false
        renderMrOverlay()
      }
    })
    footer.append(cancelBtn, submitBtn)
    shell.appendChild(footer)
  }

  // ---------------- Review & Approve MR / PR Overlay ----------------

  async function openReviewMrOverlay(repo, number, options = {}) {
    const activeRemote = pickDefaultHostingRemote(repo, options.remoteName)
    mrState.overlay = {
      kind: 'review',
      repo,
      remoteName: activeRemote?.name || options.remoteName || '',
      number,
      loading: true,
      busy: false,
      error: null,
      detail: null,
      subTab: 'overview', // 'overview' | 'files' | 'commits'
      selectedFileIdx: 0,
      unresolvedCursor: 0,
      aiReviewing: false,
      aiReview: null,
      inlineComposer: null, // { filePath, oldPath, lineType, oldLine, newLine, text }
      generalCommentDraft: '',
      replyDrafts: {}, // threadId -> draft text
      replyingThreadId: null,
      requestChangesOpen: false,
      requestChangesDraft: '',
      mergeConfirmOpen: false,
      overlayConfirm: null, // { message, confirmLabel, danger, onConfirm }
      mergeStrategy: 'squash',
      mergeDeleteBranch: true
    }
    el.mrOverlay.classList.remove('hidden')
    renderMrOverlay()
    await reloadReviewDetail()
  }

  async function reloadReviewDetail() {
    const ov = mrState.overlay
    if (!ov || ov.kind !== 'review') return
    ov.loading = true
    ov.error = null
    renderMrOverlay()
    try {
      ov.detail = await pluginRequest(
        'scm.mr.detail',
        { repoPath: ov.repo.path, remoteName: ov.remoteName || undefined, number: ov.number },
        { timeoutMs: 35000 }
      )
      if (ov.selectedFileIdx >= (ov.detail.files?.length || 0)) {
        ov.selectedFileIdx = 0
      }
    } catch (err) {
      ov.error = err?.message || String(err)
    } finally {
      ov.loading = false
      renderMrOverlay()
    }
  }

  async function handleCheckoutMr(ov, stashFirst = false) {
    if (!ov.detail) return
    ov.busy = true
    renderMrOverlay()
    try {
      const res = await pluginRequest(
        'scm.mr.checkout',
        {
          repoPath: ov.repo.path,
          remoteName: ov.remoteName || undefined,
          number: ov.detail.number,
          sourceBranch: ov.detail.sourceBranch,
          isCrossFork: ov.detail.isCrossFork,
          stashFirst
        },
        { timeoutMs: 60000 }
      )
      if (res.status === 'checked_out') {
        if (res.repo) updateSingleRepo(res.repo)
        showToast(`${ov.repo.name}: ${res.message}`, 'success', 4500)
      } else if (res.status === 'dirty') {
        ov.overlayConfirm = {
          message: tr('mrStashCheckoutConfirm', { branch: res.branch }),
          confirmLabel: tr('confirm'),
          danger: false,
          onConfirm: () => handleCheckoutMr(ov, true)
        }
        renderMrOverlay()
      } else if (res.status === 'used_in_worktree') {
        if (res.worktreeWorkspaceId) {
          ov.overlayConfirm = {
            message: `${res.message}`,
            confirmLabel: tr('mrOpenWorktreeBtn'),
            danger: false,
            onConfirm: async () => {
              try {
                const wtRes = await pluginRequest('scm.openWorktree', {
                  workspaceId: res.worktreeWorkspaceId
                })
                if (wtRes && wtRes.opened === false && wtRes.message) {
                  showToast(wtRes.message, 'warning', 5000)
                }
              } catch (err) {
                showToast(err?.message || String(err), 'error', 5500)
              }
            }
          }
          renderMrOverlay()
        } else {
          showToast(res.message, 'warning', 6500)
        }
      }
    } catch (err) {
      showToast(err?.message || String(err), 'error', 6000)
    } finally {
      ov.busy = false
      renderMrOverlay()
    }
  }

  function jumpToNextUnresolved(ov) {
    if (!ov.detail) return
    const unresolved = (ov.detail.discussions || []).filter((d) => d.resolvable && !d.resolved)
    if (unresolved.length === 0) return
    const target = unresolved[ov.unresolvedCursor % unresolved.length]
    ov.unresolvedCursor = (ov.unresolvedCursor + 1) % unresolved.length
    if (target.isInline && target.filePath) {
      const fileIdx = (ov.detail.files || []).findIndex(
        (f) => f.path === target.filePath || f.oldPath === target.filePath
      )
      if (fileIdx >= 0) {
        ov.selectedFileIdx = fileIdx
        ov.subTab = 'files'
        renderMrOverlay()
        const threadEl = el.mrOverlayShell.querySelector(`[data-thread-id="${CSS.escape(target.id)}"]`)
        if (threadEl) threadEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
        return
      }
    }
    ov.subTab = 'overview'
    renderMrOverlay()
    const threadEl = el.mrOverlayShell.querySelector(`[data-thread-id="${CSS.escape(target.id)}"]`)
    if (threadEl) threadEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  function renderThreadCard(ov, thread) {
    const card = makeEl('div', `mr-thread-card ${thread.resolved ? 'resolved' : ''}`.trim())
    card.dataset.threadId = thread.id

    const first = thread.comments[0]
    const head = makeEl('div', 'mr-thread-head')
    const left = makeEl('div', 'mr-badges')
    left.appendChild(makeEl('strong', 'mono', first?.author || 'user'))
    if (thread.filePath) {
      const ln = thread.newLine ?? thread.oldLine
      left.appendChild(makeEl('span', 'pill pill-muted mono', `${thread.filePath}${ln ? `:${ln}` : ''}`))
    }
    if (thread.resolved) {
      left.appendChild(makeEl('span', 'pill pill-success', tr('mrResolvedBadge')))
    }

    const headActions = makeEl('div', 'mr-filter-chips')
    headActions.appendChild(
      makeIconBtn('copy', tr('mrCopyFixContext'), () =>
        copyTextToClipboard(buildFixContextSnippet(ov.detail, thread), showToast, tr)
      )
    )
    if (thread.resolvable) {
      const resBtn = makeEl('button', 'btn btn-ghost btn-xs', thread.resolved ? tr('mrReopen') : tr('mrResolve'))
      resBtn.type = 'button'
      resBtn.disabled = ov.busy
      resBtn.addEventListener('click', async () => {
        ov.busy = true
        renderMrOverlay()
        try {
          const out = await pluginRequest('scm.mr.resolveDiscussion', {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName || undefined,
            number: ov.detail.number,
            discussionId: thread.id,
            resolved: !thread.resolved
          })
          ov.detail = out.detail
          showToast(out.message, 'success')
        } catch (err) {
          showToast(err?.message || String(err), 'error', 5500)
        } finally {
          ov.busy = false
          renderMrOverlay()
        }
      })
      headActions.appendChild(resBtn)
    }
    head.append(left, headActions)
    card.appendChild(head)

    for (const c of thread.comments) {
      const cWrap = makeEl('div')
      if (thread.comments.length > 1) {
        cWrap.appendChild(
          makeEl('div', 'sub-row-meta mono', `${c.author} | ${formatShortDate(c.createdAt)}`)
        )
      }
      cWrap.appendChild(makeEl('div', 'mr-comment-body', c.body))
      card.appendChild(cWrap)
    }

    // Reply box toggle
    if (ov.replyingThreadId === thread.id) {
      const replyTa = document.createElement('textarea')
      replyTa.className = 'commit-input'
      replyTa.rows = 2
      replyTa.placeholder = tr('mrReplyPlaceholder')
      replyTa.value = ov.replyDrafts[thread.id] || ''
      replyTa.addEventListener('input', () => {
        ov.replyDrafts[thread.id] = replyTa.value
      })
      const row = makeEl('div', 'commit-buttons')
      const cancelR = makeEl('button', 'btn btn-ghost btn-xs', tr('cancel'))
      cancelR.type = 'button'
      cancelR.addEventListener('click', () => {
        delete ov.replyDrafts[thread.id]
        ov.replyingThreadId = null
        renderMrOverlay()
      })
      const sendR = makeEl('button', 'btn btn-primary btn-xs', tr('mrReply'))
      sendR.type = 'button'
      sendR.disabled = ov.busy
      sendR.addEventListener('click', async () => {
        const text = (ov.replyDrafts[thread.id] ?? replyTa.value).trim()
        if (!text) return
        ov.busy = true
        renderMrOverlay()
        try {
          const out = await pluginRequest('scm.mr.comment', {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName || undefined,
            number: ov.detail.number,
            body: text,
            discussionId: thread.id
          })
          ov.detail = out.detail
          delete ov.replyDrafts[thread.id]
          ov.replyingThreadId = null
          showToast(out.message, 'success')
        } catch (err) {
          showToast(err?.message || String(err), 'error', 5500)
        } finally {
          ov.busy = false
          renderMrOverlay()
        }
      })
      row.append(cancelR, sendR)
      card.append(replyTa, row)
    } else if (!thread.id.startsWith('issue:')) {
      const replyTrigger = makeEl('button', 'btn btn-ghost btn-xs', tr('mrReply'))
      replyTrigger.type = 'button'
      replyTrigger.style.alignSelf = 'flex-start'
      replyTrigger.addEventListener('click', () => {
        ov.replyingThreadId = thread.id
        renderMrOverlay()
      })
      card.appendChild(replyTrigger)
    }

    return card
  }

  function renderReviewOverlay(ov) {
    const shell = el.mrOverlayShell
    shell.replaceChildren()

    const detail = ov.detail
    const header = makeEl('div', 'diff-header')
    const titleWrap = makeEl('div', 'diff-title-wrap')
    titleWrap.append(
      makeEl(
        'div',
        'diff-title',
        detail ? `${detail.displayId} ${detail.title}` : `#${ov.number}`
      ),
      makeEl(
        'div',
        'diff-subtitle mono',
        detail
          ? `${ov.repo.name} | ${detail.sourceBranch} -> ${detail.targetBranch} | ${detail.author}`
          : ov.repo.name
      )
    )

    const actions = makeEl('div', 'diff-actions')
    if (detail) {
      actions.appendChild(
        makeIconBtn('refresh', tr('tipRefreshRepo'), () => reloadReviewDetail())
      )
      const coBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('mrCheckoutBtn'))
      coBtn.type = 'button'
      coBtn.disabled = ov.busy
      coBtn.addEventListener('click', () => void handleCheckoutMr(ov, false))
      actions.appendChild(coBtn)

      if (detail.webUrl) {
        actions.appendChild(
          makeIconBtn('external', tr('openOnWeb'), () => openExternalUrl(detail.webUrl))
        )
      }
    }
    actions.appendChild(makeIconBtn('close', tr('close'), closeMrOverlay))
    header.append(titleWrap, actions)
    shell.appendChild(header)

    if (ov.error) {
      const body = makeEl('div', 'mr-overlay-body')
      body.appendChild(makeEl('div', 'error-note', ov.error))
      shell.appendChild(body)
      return
    }

    if (ov.loading && !detail) {
      const body = makeEl('div', 'mr-overlay-body')
      body.appendChild(makeEl('div', 'clean-note', tr('mrLoading')))
      shell.appendChild(body)
      return
    }
    if (!detail) return

    // Status badges strip + Next Unresolved jump button
    const badgeStrip = makeEl('div', 'mr-toolbar')
    badgeStrip.style.padding = '5px 10px'
    badgeStrip.style.borderBottom = '1px solid var(--orca-border)'
    const badgeGroup = makeEl('div', 'mr-badges')
    badgeGroup.appendChild(
      makeEl(
        'span',
        `pill ${detail.state === 'merged' ? 'pill-info' : detail.state === 'closed' ? 'pill-danger' : 'pill-success'}`,
        detail.state
      )
    )
    const ci = ciPillMeta(detail.ciStatus, tr)
    if (ci) badgeGroup.appendChild(makeEl('span', `pill ${ci.cls}`, ci.text))
    badgeGroup.appendChild(
      makeEl(
        'span',
        `pill ${detail.approvalsCount >= Math.max(1, detail.approvalsRequired) ? 'pill-success' : 'pill-muted'}`,
        tr('mrApprovedCount', {
          count: detail.approvalsCount,
          req: Math.max(1, detail.approvalsRequired)
        })
      )
    )
    if (detail.hasConflicts) {
      badgeGroup.appendChild(makeEl('span', 'pill pill-danger', tr('mrConflicts')))
    }

    badgeStrip.appendChild(badgeGroup)
    const unresolvedThreads = (detail.discussions || []).filter((d) => d.resolvable && !d.resolved)
    if (unresolvedThreads.length > 0) {
      const nextBtn = makeEl(
        'button',
        'btn btn-xs',
        tr('mrNextUnresolved', {
          idx: (ov.unresolvedCursor % unresolvedThreads.length) + 1,
          total: unresolvedThreads.length
        })
      )
      nextBtn.type = 'button'
      nextBtn.addEventListener('click', () => jumpToNextUnresolved(ov))
      badgeStrip.appendChild(nextBtn)
    }
    shell.appendChild(badgeStrip)

    // Sub-tabs: Overview | Files | Commits
    const subTabs = makeEl('div', 'repo-tabs')
    const defs = [
      { id: 'overview', label: tr('mrRevOverview') },
      { id: 'files', label: tr('mrRevFiles', { count: detail.files.length }) },
      { id: 'commits', label: tr('mrRevCommits', { count: detail.commits.length }) }
    ]
    for (const d of defs) {
      const btn = makeEl('button', `repo-tab ${ov.subTab === d.id ? 'active' : ''}`.trim(), d.label)
      btn.type = 'button'
      btn.addEventListener('click', () => {
        ov.subTab = d.id
        renderMrOverlay()
      })
      subTabs.appendChild(btn)
    }
    shell.appendChild(subTabs)

    if (ov.subTab === 'overview') {
      const body = makeEl('div', 'mr-overlay-body')

      // Description + AI Review button
      const descBox = makeEl('div', 'mr-section-box')
      const descHead = makeEl('div', 'mr-toolbar')
      descHead.appendChild(makeEl('strong', '', tr('mrDescriptionTitle')))
      const aiRevBtn = makeEl('button', 'btn btn-xs')
      aiRevBtn.type = 'button'
      aiRevBtn.disabled = ov.aiReviewing || ov.busy
      aiRevBtn.append(
        createSvgIconNode('sparkle'),
        makeEl('span', '', ov.aiReviewing ? tr('mrAiReviewing') : tr('mrAiReviewBtn'))
      )
      aiRevBtn.addEventListener('click', async () => {
        ov.aiReviewing = true
        renderMrOverlay()
        try {
          ov.aiReview = await pluginRequest(
            'scm.ai.reviewMr',
            {
              repoPath: ov.repo.path,
              remoteName: ov.remoteName || undefined,
              number: detail.number,
              clientLocale: getEffectiveCommitLocale()
            },
            { timeoutMs: 130000 }
          )
        } catch (err) {
          showToast(err?.message || String(err), 'error', 6000)
        } finally {
          ov.aiReviewing = false
          renderMrOverlay()
        }
      })
      descHead.appendChild(aiRevBtn)
      descBox.append(
        descHead,
        makeEl('div', 'mr-comment-body', detail.description || tr('mrNoDescription'))
      )
      body.appendChild(descBox)

      // AI Review results box
      if (ov.aiReview) {
        const aiBox = makeEl('div', 'mr-ai-box')
        const modelStr = ov.aiReview.effortUsed
          ? `${ov.aiReview.modelUsed}, ${ov.aiReview.effortUsed}`
          : ov.aiReview.modelUsed
        aiBox.appendChild(
          makeEl(
            'strong',
            '',
            tr('mrAiReviewTitle', { agent: ov.aiReview.agentUsed, model: modelStr })
          )
        )
        aiBox.appendChild(makeEl('div', 'mr-comment-body', ov.aiReview.summary))
        for (const f of ov.aiReview.findings || []) {
          const fc = makeEl('div', 'mr-finding-card')
          const fHead = makeEl('div', 'mr-toolbar')
          const sevCls =
            f.severity === 'high'
              ? 'pill-danger'
              : f.severity === 'medium'
                ? 'pill-warning'
                : 'pill-muted'
          const fLeft = makeEl('div', 'mr-badges')
          fLeft.appendChild(makeEl('span', `pill ${sevCls}`, f.severity.toUpperCase()))
          if (f.file) {
            fLeft.appendChild(makeEl('span', 'mono', `${f.file}${f.line ? `:${f.line}` : ''}`))
          }
          const prefillBtn = makeEl('button', 'btn btn-xs', tr('mrPrefillComment'))
          prefillBtn.type = 'button'
          prefillBtn.addEventListener('click', () => {
            const matchedFileIdx = f.file
              ? detail.files.findIndex((df) => df.path === f.file || df.path.endsWith(f.file))
              : -1
            const targetFile = matchedFileIdx >= 0 ? detail.files[matchedFileIdx] : null
            const lineObj =
              targetFile && f.line
                ? targetFile.lines.find((l) => l.newLine === f.line) ||
                  targetFile.lines.find((l) => l.oldLine === f.line)
                : null
            if (targetFile && lineObj) {
              ov.selectedFileIdx = matchedFileIdx
              ov.subTab = 'files'
              ov.inlineComposer = {
                filePath: targetFile.path,
                oldPath: targetFile.oldPath,
                lineType: lineObj.type === 'del' ? 'del' : lineObj.type === 'context' ? 'context' : 'add',
                oldLine: lineObj.oldLine ?? null,
                newLine: lineObj.newLine ?? null,
                text: `[${f.severity.toUpperCase()}] ${f.title}\n\n${f.body}`
              }
              renderMrOverlay()
            } else {
              const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''
              ov.generalCommentDraft = `${loc}[${f.severity.toUpperCase()}] ${f.title}\n\n${f.body}`
              ov.subTab = 'overview'
              renderMrOverlay()
              const box = el.mrOverlayShell.querySelector('#mr-general-comment')
              if (box) {
                box.focus()
              }
            }
          })
          fHead.append(fLeft, prefillBtn)
          fc.append(fHead, makeEl('strong', '', f.title), makeEl('div', 'mr-comment-body', f.body))
          aiBox.appendChild(fc)
        }
        if (ov.aiReview.rawFallback) {
          aiBox.appendChild(makeEl('div', 'mr-comment-body', ov.aiReview.rawFallback))
        }
        body.appendChild(aiBox)
      }

      // Reviewers & CI checks
      if (detail.reviewerStatuses.length > 0 || detail.ciChecks.length > 0) {
        const metaBox = makeEl('div', 'mr-section-box')
        if (detail.reviewerStatuses.length > 0) {
          metaBox.appendChild(makeEl('strong', '', tr('mrReviewersTitle')))
          for (const rv of detail.reviewerStatuses) {
            const row = makeEl('div', 'mr-toolbar')
            row.appendChild(makeEl('span', 'mono', rv.isMe ? `${rv.username} (you)` : rv.username))
            const stCls =
              rv.state === 'approved'
                ? 'pill-success'
                : rv.state === 'changes_requested'
                  ? 'pill-danger'
                  : 'pill-muted'
            const stText =
              rv.state === 'approved'
                ? tr('mrApproved')
                : rv.state === 'changes_requested'
                  ? tr('mrChangesReq')
                  : tr('mrPending')
            row.appendChild(makeEl('span', `pill ${stCls}`, stText))
            metaBox.appendChild(row)
          }
        }
        if (detail.ciChecks.length > 0) {
          metaBox.appendChild(makeEl('strong', '', tr('mrCiTitle')))
          for (const ck of detail.ciChecks.slice(0, 12)) {
            const row = makeEl('div', 'mr-toolbar')
            const left = makeEl('span', 'mono', ck.name)
            const right = makeEl('div', 'mr-badges')
            const cMeta = ciPillMeta(ck.status, tr)
            if (cMeta) right.appendChild(makeEl('span', `pill ${cMeta.cls}`, cMeta.text))
            if (ck.webUrl) {
              right.appendChild(makeIconBtn('external', tr('openOnWeb'), () => openExternalUrl(ck.webUrl)))
            }
            row.append(left, right)
            metaBox.appendChild(row)
          }
        }
        body.appendChild(metaBox)
      }

      // Discussions + general comment box
      body.appendChild(
        makeEl('strong', '', tr('mrDiscussionsTitle', { count: detail.discussions.length }))
      )
      if (detail.discussions.length === 0) {
        body.appendChild(makeEl('div', 'clean-note', tr('mrNoDiscussions')))
      } else {
        for (const th of detail.discussions) {
          body.appendChild(renderThreadCard(ov, th))
        }
      }

      const commentTa = document.createElement('textarea')
      commentTa.id = 'mr-general-comment'
      commentTa.className = 'commit-input'
      commentTa.rows = 3
      commentTa.placeholder = tr('mrCommentPlaceholder')
      commentTa.value = ov.generalCommentDraft || ''
      commentTa.addEventListener('input', () => {
        ov.generalCommentDraft = commentTa.value
      })
      const commentBtnRow = makeEl('div', 'commit-buttons')
      const postBtn = makeEl('button', 'btn btn-primary btn-xs', tr('mrPostComment'))
      postBtn.type = 'button'
      postBtn.disabled = ov.busy
      postBtn.addEventListener('click', async () => {
        const text = (ov.generalCommentDraft ?? commentTa.value).trim()
        if (!text) return
        ov.busy = true
        renderMrOverlay()
        try {
          const out = await pluginRequest('scm.mr.comment', {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName || undefined,
            number: detail.number,
            body: text
          })
          ov.detail = out.detail
          ov.generalCommentDraft = ''
          showToast(out.message, 'success')
        } catch (err) {
          showToast(err?.message || String(err), 'error', 5500)
        } finally {
          ov.busy = false
          renderMrOverlay()
        }
      })
      commentBtnRow.appendChild(postBtn)
      body.append(commentTa, commentBtnRow)
      shell.appendChild(body)
    } else if (ov.subTab === 'files') {
      if (!detail.files || detail.files.length === 0) {
        const body = makeEl('div', 'mr-overlay-body')
        body.appendChild(makeEl('div', 'clean-note', tr('mrNoFiles')))
        shell.appendChild(body)
      } else {
        const curFile = detail.files[ov.selectedFileIdx] || detail.files[0]

        // Sticky narrow-sidebar file navigator
        const nav = makeEl('div', 'mr-file-nav')
        const prevBtn = makeIconBtn(
          'chevronLeft',
          'Previous file',
          () => {
            ov.selectedFileIdx = (ov.selectedFileIdx - 1 + detail.files.length) % detail.files.length
            ov.inlineComposer = null
            renderMrOverlay()
          }
        )
        const fileSel = document.createElement('select')
        fileSel.className = 'select-input mono mr-file-select'
        detail.files.forEach((f, idx) => {
          const cnt = detail.discussions.filter(
            (d) => d.isInline && (d.filePath === f.path || d.filePath === f.oldPath)
          ).length
          const opt = document.createElement('option')
          opt.value = String(idx)
          opt.textContent = `[${idx + 1}/${detail.files.length}] ${f.path} (+${f.additions}/-${f.deletions})${cnt > 0 ? ` [${cnt}]` : ''}`
          fileSel.appendChild(opt)
        })
        fileSel.value = String(ov.selectedFileIdx)
        fileSel.addEventListener('change', () => {
          ov.selectedFileIdx = Number(fileSel.value)
          ov.inlineComposer = null
          renderMrOverlay()
        })
        const nextBtn = makeIconBtn(
          'chevronRight',
          'Next file',
          () => {
            ov.selectedFileIdx = (ov.selectedFileIdx + 1) % detail.files.length
            ov.inlineComposer = null
            renderMrOverlay()
          }
        )
        const wrapBtn = makeEl(
          'button',
          `btn btn-ghost btn-xs ${state.uiState.diffWrap ? 'active' : ''}`.trim(),
          tr('mrWrapToggle')
        )
        wrapBtn.type = 'button'
        wrapBtn.addEventListener('click', () => {
          state.uiState.diffWrap = !state.uiState.diffWrap
          scheduleSaveUiState()
          renderMrOverlay()
        })
        const openBtn = makeIconBtn('file', tr('openFile'), () => openFileInOrca(ov.repo, curFile.path))
        nav.append(prevBtn, fileSel, nextBtn, wrapBtn, openBtn)
        shell.appendChild(nav)

        const diffWrap = makeEl('div', `mr-diff-wrap ${state.uiState.diffWrap ? 'wrap-code' : ''}`.trim())
        if (curFile.truncated) {
          diffWrap.appendChild(makeEl('div', 'toast-bar', tr('diffTruncated')))
        }
        if (curFile.binary || curFile.lines.length === 0) {
          diffWrap.appendChild(
            makeEl('div', 'empty-state', curFile.binary ? tr('diffBinary') : tr('diffEmpty'))
          )
        } else {
          const table = makeEl('table', 'diff-table')
          const tbody = document.createElement('tbody')
          const fileThreads = detail.discussions.filter(
            (d) => d.isInline && (d.filePath === curFile.path || d.filePath === curFile.oldPath)
          )

          for (const line of curFile.lines) {
            const trRow = document.createElement('tr')
            trRow.className = `diff-line-${line.type}`

            const tdAction = document.createElement('td')
            tdAction.style.width = '20px'
            if (line.type === 'add' || line.type === 'del' || line.type === 'context') {
              const targetLn = line.newLine ?? line.oldLine
              const addBtn = makeEl('button', 'diff-add-comment-btn', '+')
              addBtn.type = 'button'
              addBtn.title = tr('mrAddInlineTip', { line: targetLn ?? '' })
              addBtn.addEventListener('click', () => {
                ov.inlineComposer = {
                  filePath: curFile.path,
                  oldPath: curFile.oldPath,
                  lineType: line.type,
                  oldLine: line.oldLine,
                  newLine: line.newLine,
                  text: ''
                }
                renderMrOverlay()
              })
              tdAction.appendChild(addBtn)
            }

            const tdOld = makeEl('td', 'diff-ln', line.oldLine ?? '')
            const tdNew = makeEl('td', 'diff-ln', line.newLine ?? '')
            const sign = line.type === 'add' ? '+' : line.type === 'del' ? '-' : ''
            const tdSign = makeEl('td', 'diff-sign', sign)
            const tdCode = makeEl('td', 'diff-code', line.text)
            trRow.append(tdAction, tdOld, tdNew, tdSign, tdCode)
            tbody.appendChild(trRow)

            // Existing inline threads anchored to this line
            const matchedThreads = fileThreads.filter(
              (th) =>
                (line.newLine && th.newLine === line.newLine) ||
                (line.type === 'del' && line.oldLine && th.oldLine === line.oldLine && !th.newLine)
            )
            for (const th of matchedThreads) {
              const thRow = document.createElement('tr')
              const thCell = document.createElement('td')
              thCell.colSpan = 5
              thCell.className = 'inline-thread-cell'
              const sticky = makeEl('div', 'inline-thread-sticky')
              sticky.appendChild(renderThreadCard(ov, th))
              thCell.appendChild(sticky)
              thRow.appendChild(thCell)
              tbody.appendChild(thRow)
            }

            // Inline comment composer on this exact line
            const ic = ov.inlineComposer
            const composerHere =
              ic &&
              ic.filePath === curFile.path &&
              ic.lineType === line.type &&
              ic.oldLine === line.oldLine &&
              ic.newLine === line.newLine
            if (composerHere) {
              const cRow = document.createElement('tr')
              const cCell = document.createElement('td')
              cCell.colSpan = 5
              cCell.className = 'inline-thread-cell'
              const sticky = makeEl('div', 'inline-thread-sticky')
              const ta = document.createElement('textarea')
              ta.className = 'commit-input'
              ta.rows = 3
              ta.placeholder = tr('mrInlinePlaceholder', { line: ic.newLine ?? ic.oldLine ?? '' })
              ta.value = ic.text || ''
              ta.addEventListener('input', () => {
                ic.text = ta.value
              })
              const btns = makeEl('div', 'commit-buttons')
              const cancelBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('cancel'))
              cancelBtn.type = 'button'
              cancelBtn.addEventListener('click', () => {
                ov.inlineComposer = null
                renderMrOverlay()
              })
              const sendBtn = makeEl('button', 'btn btn-primary btn-xs', tr('mrPostComment'))
              sendBtn.type = 'button'
              sendBtn.disabled = ov.busy
              sendBtn.addEventListener('click', async () => {
                const bodyText = ta.value.trim()
                if (!bodyText) return
                ov.busy = true
                renderMrOverlay()
                try {
                  const out = await pluginRequest('scm.mr.comment', {
                    repoPath: ov.repo.path,
                    remoteName: ov.remoteName || undefined,
                    number: detail.number,
                    body: bodyText,
                    inline: {
                      filePath: ic.filePath,
                      oldPath: ic.oldPath,
                      lineType: ic.lineType,
                      oldLine: ic.oldLine,
                      newLine: ic.newLine,
                      headSha: detail.headSha,
                      baseSha: detail.baseSha,
                      startSha: detail.startSha
                    }
                  })
                  ov.detail = out.detail
                  ov.inlineComposer = null
                  showToast(out.message, 'success')
                } catch (err) {
                  showToast(err?.message || String(err), 'error', 6500)
                } finally {
                  ov.busy = false
                  renderMrOverlay()
                }
              })
              btns.append(cancelBtn, sendBtn)
              sticky.append(ta, btns)
              cCell.appendChild(sticky)
              cRow.appendChild(cCell)
              tbody.appendChild(cRow)
            }
          }
          table.appendChild(tbody)
          diffWrap.appendChild(table)
        }
        shell.appendChild(diffWrap)
      }
    } else {
      const body = makeEl('div', 'mr-overlay-body')
      if (!detail.commits || detail.commits.length === 0) {
        body.appendChild(makeEl('div', 'clean-note', tr('mrNoCommits')))
      } else {
        for (const c of detail.commits) {
          const card = makeEl('div', 'mr-thread-card')
          const head = makeEl('div', 'mr-thread-head')
          head.append(
            makeEl('span', 'pill pill-muted mono', c.shortSha),
            makeEl('span', 'sub-row-meta', `${c.author} | ${formatShortDate(c.createdAt)}`)
          )
          card.append(head, makeEl('div', '', c.subject))
          body.appendChild(card)
        }
      }
      shell.appendChild(body)
    }

    // Optional Request Changes drawer
    if (ov.requestChangesOpen) {
      const reqBar = makeEl('div', 'mr-merge-confirm')
      const ta = document.createElement('textarea')
      ta.className = 'commit-input'
      ta.rows = 2
      ta.placeholder = tr('mrRequestChangesPlaceholder')
      ta.value = ov.requestChangesDraft || ''
      ta.addEventListener('input', () => {
        ov.requestChangesDraft = ta.value
      })
      const btns = makeEl('div', 'commit-buttons')
      const cancelBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('cancel'))
      cancelBtn.type = 'button'
      cancelBtn.addEventListener('click', () => {
        ov.requestChangesDraft = ''
        ov.requestChangesOpen = false
        renderMrOverlay()
      })
      const sendBtn = makeEl('button', 'btn btn-danger btn-xs', tr('mrRequestChangesSubmit'))
      sendBtn.type = 'button'
      sendBtn.disabled = ov.busy
      sendBtn.addEventListener('click', async () => {
        const text = (ov.requestChangesDraft ?? ta.value).trim()
        if (!text) return
        ov.busy = true
        renderMrOverlay()
        try {
          const out = await pluginRequest('scm.mr.requestChanges', {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName || undefined,
            number: detail.number,
            body: text
          })
          ov.detail = out.detail
          ov.requestChangesDraft = ''
          ov.requestChangesOpen = false
          showToast(out.message, 'success')
        } catch (err) {
          showToast(err?.message || String(err), 'error', 6000)
        } finally {
          ov.busy = false
          renderMrOverlay()
        }
      })
      btns.append(cancelBtn, sendBtn)
      reqBar.append(ta, btns)
      shell.appendChild(reqBar)
    }

    // Optional inline confirm banner inside Review Overlay (Close MR, Stash & Checkout, Open Worktree)
    if (ov.overlayConfirm) {
      const cBar = makeEl('div', 'mr-merge-confirm')
      cBar.appendChild(makeEl('strong', '', ov.overlayConfirm.message))
      const cBtns = makeEl('div', 'commit-buttons')
      const cCancel = makeEl('button', 'btn btn-ghost btn-xs', tr('cancel'))
      cCancel.type = 'button'
      cCancel.addEventListener('click', () => {
        ov.overlayConfirm = null
        renderMrOverlay()
      })
      const cOk = makeEl(
        'button',
        `btn btn-xs ${ov.overlayConfirm.danger ? 'btn-danger' : 'btn-primary'}`,
        ov.overlayConfirm.confirmLabel || tr('confirm')
      )
      cOk.type = 'button'
      cOk.disabled = ov.busy
      cOk.addEventListener('click', async () => {
        const fn = ov.overlayConfirm?.onConfirm
        ov.overlayConfirm = null
        if (fn) await fn()
      })
      cBtns.append(cCancel, cOk)
      cBar.appendChild(cBtns)
      shell.appendChild(cBar)
    }

    // Optional Merge Confirmation bar (with strategy + delete branch + SHA guard)
    if (ov.mergeConfirmOpen) {
      const bar = makeEl('div', 'mr-merge-confirm')
      bar.appendChild(
        makeEl('strong', '', tr('mrMergeConfirmTitle', { id: detail.displayId, target: detail.targetBranch }))
      )
      const stratSel = document.createElement('select')
      stratSel.className = 'select-input'
      const strategies = [
        { v: 'merge', l: tr('mrMergeStrategyMerge') },
        { v: 'squash', l: tr('mrMergeStrategySquash') },
        ...(detail.provider === 'github' ? [{ v: 'rebase', l: tr('mrMergeStrategyRebase') }] : [])
      ]
      for (const s of strategies) {
        const opt = document.createElement('option')
        opt.value = s.v
        opt.textContent = s.l
        stratSel.appendChild(opt)
      }
      stratSel.value = ov.mergeStrategy
      stratSel.addEventListener('change', () => {
        ov.mergeStrategy = stratSel.value
      })

      const delLbl = makeEl('label', 'checkbox-label')
      const delInp = document.createElement('input')
      delInp.type = 'checkbox'
      delInp.checked = Boolean(ov.mergeDeleteBranch)
      delInp.addEventListener('change', () => {
        ov.mergeDeleteBranch = delInp.checked
      })
      delLbl.append(delInp, document.createTextNode(tr('mrOptDeleteSrc')))

      const btns = makeEl('div', 'commit-buttons')
      const cancelBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('cancel'))
      cancelBtn.type = 'button'
      cancelBtn.addEventListener('click', () => {
        ov.mergeConfirmOpen = false
        renderMrOverlay()
      })
      const okBtn = makeEl('button', 'btn btn-primary btn-xs', tr('mrMergeConfirmBtn'))
      okBtn.type = 'button'
      okBtn.disabled = ov.busy
      okBtn.addEventListener('click', async () => {
        ov.busy = true
        renderMrOverlay()
        try {
          const out = await pluginRequest('scm.mr.merge', {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName || undefined,
            number: detail.number,
            strategy: ov.mergeStrategy,
            deleteSourceBranch: ov.mergeDeleteBranch,
            expectedHeadSha: detail.headSha
          })
          ov.detail = out.detail
          ov.mergeConfirmOpen = false
          showToast(out.message, 'success', 4500)
          void loadMrsForRepo(ov.repo, true)
        } catch (err) {
          showToast(err?.message || String(err), 'error', 7000)
        } finally {
          ov.busy = false
          renderMrOverlay()
        }
      })
      btns.append(cancelBtn, okBtn)
      bar.append(stratSel, delLbl, btns)
      shell.appendChild(bar)
    }

    // Sticky review footer
    const footer = makeEl('div', 'mr-overlay-footer')
    const leftBtns = makeEl('div', 'commit-buttons')
    const isOpen = detail.state === 'open'

    const approveBtn = makeEl(
      'button',
      `btn btn-xs ${detail.approvedByMe ? 'btn-ghost' : 'btn-success'}`,
      detail.approvedByMe ? tr('mrRevokeApproveBtn') : tr('mrApproveBtn')
    )
    approveBtn.type = 'button'
    approveBtn.disabled = ov.busy || !isOpen || (!detail.approvedByMe && !detail.canApprove)
    approveBtn.addEventListener('click', async () => {
      ov.busy = true
      renderMrOverlay()
      try {
        const out = await pluginRequest('scm.mr.approve', {
          repoPath: ov.repo.path,
          remoteName: ov.remoteName || undefined,
          number: detail.number,
          revoke: detail.approvedByMe
        })
        ov.detail = out.detail
        showToast(out.message, 'success')
      } catch (err) {
        showToast(err?.message || String(err), 'error', 6000)
      } finally {
        ov.busy = false
        renderMrOverlay()
      }
    })

    const reqBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('mrRequestChangesBtn'))
    reqBtn.type = 'button'
    reqBtn.disabled = ov.busy || !isOpen || !detail.canApprove
    reqBtn.addEventListener('click', () => {
      ov.requestChangesOpen = !ov.requestChangesOpen
      ov.mergeConfirmOpen = false
      renderMrOverlay()
    })
    leftBtns.append(approveBtn, reqBtn)

    const rightBtns = makeEl('div', 'commit-buttons')
    const isGitLab = detail.provider === 'gitlab'
    if (isOpen) {
      const closeMrBtn = makeEl(
        'button',
        'btn btn-ghost btn-xs',
        isGitLab ? tr('mrCloseBtn') : tr('prCloseBtn')
      )
      closeMrBtn.type = 'button'
      closeMrBtn.disabled = ov.busy
      closeMrBtn.addEventListener('click', () => {
        ov.mergeConfirmOpen = false
        ov.requestChangesOpen = false
        ov.overlayConfirm = {
          message: tr('mrCloseConfirm', { id: detail.displayId }),
          confirmLabel: isGitLab ? tr('mrCloseBtn') : tr('prCloseBtn'),
          danger: true,
          onConfirm: async () => {
            ov.busy = true
            renderMrOverlay()
            try {
              const out = await pluginRequest('scm.mr.setState', {
                repoPath: ov.repo.path,
                remoteName: ov.remoteName || undefined,
                number: detail.number,
                state: 'closed'
              })
              ov.detail = out.detail
              showToast(out.message, 'success', 4500)
              void loadMrsForRepo(ov.repo, true)
            } catch (err) {
              showToast(err?.message || String(err), 'error', 6000)
            } finally {
              ov.busy = false
              renderMrOverlay()
            }
          }
        }
        renderMrOverlay()
      })
      rightBtns.appendChild(closeMrBtn)
    } else if (detail.state === 'closed') {
      const reopenBtn = makeEl(
        'button',
        'btn btn-xs',
        isGitLab ? tr('mrReopenBtn') : tr('prReopenBtn')
      )
      reopenBtn.type = 'button'
      reopenBtn.disabled = ov.busy
      reopenBtn.addEventListener('click', async () => {
        ov.busy = true
        renderMrOverlay()
        try {
          const out = await pluginRequest('scm.mr.setState', {
            repoPath: ov.repo.path,
            remoteName: ov.remoteName || undefined,
            number: detail.number,
            state: 'open'
          })
          ov.detail = out.detail
          showToast(out.message, 'success', 4500)
          void loadMrsForRepo(ov.repo, true)
        } catch (err) {
          showToast(err?.message || String(err), 'error', 6000)
        } finally {
          ov.busy = false
          renderMrOverlay()
        }
      })
      rightBtns.appendChild(reopenBtn)
    }

    const mergeBtn = makeEl('button', 'btn btn-primary btn-xs', tr('mrMergeBtn'))
    mergeBtn.type = 'button'
    mergeBtn.disabled = ov.busy || !isOpen || detail.hasConflicts || detail.draft
    mergeBtn.title = detail.mergeStatusText || ''
    mergeBtn.addEventListener('click', () => {
      ov.mergeConfirmOpen = !ov.mergeConfirmOpen
      ov.requestChangesOpen = false
      renderMrOverlay()
    })
    rightBtns.appendChild(mergeBtn)
    footer.append(leftBtns, rightBtns)
    shell.appendChild(footer)
  }

  function renderMrOverlay() {
    if (!mrState.overlay) return
    if (mrState.overlay.kind === 'create') {
      renderCreateOverlay(mrState.overlay)
    } else if (mrState.overlay.kind === 'review') {
      renderReviewOverlay(mrState.overlay)
    }
  }

  // ---------------- Host Auth Modal ----------------

  async function openHostsModal(refresh = false) {
    el.hostsModalTitle.textContent = tr('hostsModalTitle')
    el.hostsDone.textContent = tr('close')
    el.hostsModal.classList.remove('hidden')
    mrState.hostsLoading = true
    renderHostsModal()
    try {
      mrState.hostsData = await pluginRequest('scm.hosts.list', { refresh }, { timeoutMs: 25000 })
    } catch (err) {
      showToast(err?.message || String(err), 'error', 5500)
    } finally {
      mrState.hostsLoading = false
      renderHostsModal()
    }
  }

  function closeHostsModal() {
    el.hostsModal.classList.add('hidden')
  }

  function renderHostsModal() {
    const body = el.hostsModalBody
    body.replaceChildren()
    body.appendChild(makeEl('p', 'field-hint', tr('hostsModalHint')))

    if (mrState.hostsData?.protectionStatus === 'unavailable') {
      body.appendChild(makeEl('div', 'error-note', tr('hostsKeyringWarn')))
    }

    // Quick add/map custom host (for self-hosted GitLab on custom domains)
    const addForm = makeEl('div', 'inline-form')
    const addHostInp = document.createElement('input')
    addHostInp.type = 'text'
    addHostInp.className = 'text-input mono'
    addHostInp.placeholder = tr('hostsAddHostLabel')
    const addProvSel = document.createElement('select')
    addProvSel.className = 'select-input'
    addProvSel.style.width = '100px'
    for (const p of ['gitlab', 'github']) {
      const opt = document.createElement('option')
      opt.value = p
      opt.textContent = providerLabel(p)
      addProvSel.appendChild(opt)
    }
    const addBtn = makeEl('button', 'btn btn-xs', tr('hostsAddBtn'))
    addBtn.type = 'button'
    addBtn.addEventListener('click', async () => {
      const h = addHostInp.value.trim()
      if (!h) return
      try {
        mrState.hostsData = await pluginRequest('scm.hosts.save', {
          host: h,
          provider: addProvSel.value,
          authMode: 'auto'
        })
        addHostInp.value = ''
        renderHostsModal()
        void loadWorkspaceState(false)
      } catch (err) {
        showToast(err?.message || String(err), 'error', 5500)
      }
    })
    addForm.append(addHostInp, addProvSel, addBtn)
    body.appendChild(addForm)

    if (mrState.hostsLoading && !mrState.hostsData) {
      body.appendChild(makeEl('div', 'clean-note', tr('loading')))
      return
    }

    const hosts = mrState.hostsData?.hosts || []
    for (const h of hosts) {
      const card = makeEl('div', 'host-card')
      const head = makeEl('div', 'host-card-head')
      const left = makeEl('div', 'mr-badges')
      left.appendChild(makeEl('strong', 'mono', h.host))
      left.appendChild(
        makeEl('span', `pill ${h.provider === 'gitlab' ? 'pill-gitlab' : 'pill-github'}`, providerLabel(h.provider))
      )
      if (h.insecureTls) {
        left.appendChild(makeEl('span', 'pill pill-warning', tr('hostsTlsWarnBadge')))
      }
      const statusPill =
        h.effectiveMode !== 'none'
          ? makeEl(
              'span',
              'pill pill-success',
              tr('hostsConnectedBadge', { mode: h.effectiveMode, user: h.effectiveUser || 'OK' })
            )
          : makeEl('span', 'pill pill-muted', tr('hostsNotAuthBadge'))
      head.append(left, statusPill)
      card.appendChild(head)

      const row2 = makeEl('div', 'field-row-2')
      const provGroup = makeEl('div', 'field-group')
      provGroup.appendChild(makeEl('label', 'field-label', tr('hostsProviderLabel')))
      const provSel = document.createElement('select')
      provSel.className = 'select-input'
      for (const p of ['gitlab', 'github']) {
        const opt = document.createElement('option')
        opt.value = p
        opt.textContent = providerLabel(p)
        provSel.appendChild(opt)
      }
      provSel.value = h.provider
      provGroup.appendChild(provSel)

      const modeGroup = makeEl('div', 'field-group')
      modeGroup.appendChild(makeEl('label', 'field-label', tr('hostsAuthModeLabel')))
      const modeSel = document.createElement('select')
      modeSel.className = 'select-input'
      for (const [val, lbl] of [
        ['auto', tr('hostsModeAuto')],
        ['cli', tr('hostsModeCli')],
        ['pat', tr('hostsModePat')]
      ]) {
        const opt = document.createElement('option')
        opt.value = val
        opt.textContent = lbl
        modeSel.appendChild(opt)
      }
      modeSel.value = h.authMode
      modeGroup.appendChild(modeSel)
      row2.append(provGroup, modeGroup)
      card.appendChild(row2)

      const tokGroup = makeEl('div', 'field-group')
      tokGroup.appendChild(
        makeEl(
          'label',
          'field-label',
          h.hasToken ? `${tr('hostsTokenLabel')} (${tr('hostsTokenSaved', { mask: h.tokenMask || '****' })})` : tr('hostsTokenLabel')
        )
      )
      const tokInp = document.createElement('input')
      tokInp.type = 'password'
      tokInp.className = 'text-input mono'
      tokInp.placeholder = h.provider === 'gitlab' ? 'glpat-...' : 'ghp_... / github_pat_...'
      tokGroup.appendChild(tokInp)
      card.appendChild(tokGroup)

      const apiInp = document.createElement('input')
      apiInp.type = 'text'
      apiInp.className = 'text-input mono'
      apiInp.placeholder = tr('hostsApiBaseLabel')
      apiInp.value = h.apiBaseUrl || ''

      const caInp = document.createElement('input')
      caInp.type = 'text'
      caInp.className = 'text-input mono'
      caInp.placeholder = tr('hostsCaPathLabel')
      caInp.value = h.caFilePath || ''

      const tlsLbl = makeEl('label', 'checkbox-label')
      const tlsInp = document.createElement('input')
      tlsInp.type = 'checkbox'
      tlsInp.checked = Boolean(h.insecureTls)
      tlsLbl.append(tlsInp, document.createTextNode(tr('hostsInsecureTlsLabel')))

      if (h.provider === 'gitlab' && h.host !== 'gitlab.com') {
        card.append(apiInp, caInp, tlsLbl)
      } else {
        card.append(apiInp)
      }

      const foot = makeEl('div', 'mr-toolbar')
      foot.appendChild(
        makeEl('span', 'sub-row-meta', h.repos.length > 0 ? `Repos: ${h.repos.join(', ')}` : h.cliTool)
      )
      const btns = makeEl('div', 'commit-buttons')
      if (h.hasToken) {
        const delBtn = makeEl('button', 'btn btn-ghost btn-xs', tr('hostsRemoveToken'))
        delBtn.type = 'button'
        delBtn.addEventListener('click', async () => {
          delBtn.disabled = true
          try {
            mrState.hostsData = await pluginRequest('scm.hosts.deleteToken', { host: h.host })
            showToast(`Removed saved token for ${h.host}.`, 'success')
            renderHostsModal()
          } catch (err) {
            showToast(err?.message || String(err), 'error', 5500)
          } finally {
            delBtn.disabled = false
          }
        })
        btns.appendChild(delBtn)
      }
      const testBtn = makeEl('button', 'btn btn-xs', tr('hostsTestBtn'))
      testBtn.type = 'button'
      testBtn.addEventListener('click', async () => {
        testBtn.disabled = true
        try {
          const res = await pluginRequest('scm.hosts.test', { host: h.host })
          showToast(res.message, res.ok ? 'success' : 'error', 5000)
        } catch (err) {
          showToast(err?.message || String(err), 'error', 5000)
        } finally {
          testBtn.disabled = false
        }
      })
      const saveBtn = makeEl('button', 'btn btn-primary btn-xs', tr('hostsSaveBtn'))
      saveBtn.type = 'button'
      saveBtn.addEventListener('click', async () => {
        saveBtn.disabled = true
        try {
          mrState.hostsData = await pluginRequest('scm.hosts.save', {
            host: h.host,
            provider: provSel.value,
            authMode: modeSel.value,
            apiBaseUrl: apiInp.value.trim(),
            caFilePath: caInp.value.trim(),
            insecureTls: tlsInp.checked,
            token: tokInp.value.trim() || undefined
          })
          showToast(`Saved host configuration for ${h.host}.`, 'success')
          renderHostsModal()
          void loadWorkspaceState(false)
        } catch (err) {
          showToast(err?.message || String(err), 'error', 6500)
        } finally {
          saveBtn.disabled = false
        }
      })
      btns.append(testBtn, saveBtn)
      foot.appendChild(btns)
      card.appendChild(foot)
      body.appendChild(card)
    }
  }

  function isOverlayOpen() {
    return Boolean(mrState.overlay) || !el.hostsModal.classList.contains('hidden')
  }

  function handleEscape() {
    if (mrState.overlay) {
      closeMrOverlay()
      return true
    }
    if (!el.hostsModal.classList.contains('hidden')) {
      closeHostsModal()
      return true
    }
    return false
  }

  return {
    loadMrsForRepo,
    renderMrsTab,
    openCreateMrOverlay,
    openReviewMrOverlay,
    closeMrOverlay,
    openHostsModal,
    closeHostsModal,
    loadNeedsReviewSummary,
    getNeedsReviewRepoIds,
    getCurrentBranchMrBadge,
    getNeedsReviewTotalCount,
    isOverlayOpen,
    handleEscape
  }
}
