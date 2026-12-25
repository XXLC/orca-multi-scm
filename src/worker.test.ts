import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, mockHost, mountWorker, test } from 'orca/testing'
import { checkoutMrBranch, detectMrTemplates, runGit } from './git.ts'
import * as main from './worker.ts'

const tempDirs: string[] = []

async function createMultiRepoWorkspace(): Promise<{ root: string; repoGitLab: string; repoGitHub: string; externalRepo: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-multi-scm-ws-'))
  const externalRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-multi-scm-ext-'))
  tempDirs.push(root, externalRepo)

  const repoGitLab = path.join(root, 'app-gitlab')
  const repoGitHub = path.join(root, 'lib-github')

  for (const [dir, remote] of [
    [repoGitLab, 'https://gitlab.com/team/app-gitlab.git'],
    [repoGitHub, 'https://github.com/team/lib-github.git'],
    [externalRepo, 'https://gitlab.example.com/team/ext-service.git']
  ] as const) {
    await fs.mkdir(dir, { recursive: true })
    await runGit(dir, ['init', '-b', 'main'])
    await runGit(dir, ['config', 'user.name', 'Test User'])
    await runGit(dir, ['config', 'user.email', 'test@example.com'])
    await runGit(dir, ['remote', 'add', 'origin', remote])
  }

  await fs.writeFile(path.join(repoGitLab, 'index.ts'), 'export const x = 1\n', 'utf8')
  await fs.writeFile(path.join(repoGitHub, 'README.md'), '# Lib\n', 'utf8')

  return { root, repoGitLab, repoGitHub, externalRepo }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

function assertStrictJson(value: unknown, trail = 'root'): void {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `Non-finite number at ${trail}`)
    return
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertStrictJson(item, `${trail}[${idx}]`))
    return
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assert.notEqual(v, undefined, `Undefined value at ${trail}.${k}`)
      assertStrictJson(v, `${trail}.${k}`)
    }
    return
  }
  assert.fail(`Non-JSON value (${typeof value}) at ${trail}`)
}

test('worker quét đa kho GitLab/GitHub, hỗ trợ stage, commit, mở tệp, ghim kho ngoài và cập nhật status bar', async () => {
  const { root, repoGitLab, externalRepo } = await createMultiRepoWorkspace()

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-multi',
        branch: '',
        displayName: 'MultiProject',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-multi',
            kind: 'folder',
            name: 'MultiProject',
            path: root,
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'editor.open': { opened: true },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const state = await worker.request('scm.getWorkspaceState', { forceRescan: true })
  assertStrictJson(state, 'state')
  assert.equal(state.repos.length, 2)
  assert.equal(state.totalChanges, 2)
  assert.ok(state.repos.some((r) => r.name === 'app-gitlab' && r.primaryProvider === 'gitlab'))
  assert.ok(state.repos.some((r) => r.name === 'lib-github' && r.primaryProvider === 'github'))

  // Mở tệp trong editor của Orca
  const opened = await worker.request('scm.openFile', {
    repoPath: repoGitLab,
    filePath: 'index.ts'
  })
  assert.equal(opened.opened, true)
  const editorCalls = worker.host.callsOf('editor.open')
  assert.equal(editorCalls.length, 1)
  assert.deepEqual(editorCalls[0], {
    workspaceId: 'ws-multi',
    path: 'app-gitlab/index.ts'
  })

  // Xem diff của tệp mới chưa theo dõi
  const diffRes = await worker.request('scm.diff', {
    repoPath: repoGitLab,
    filePath: 'index.ts',
    staged: false,
    untracked: true
  })
  assert.equal(diffRes.binary, false)
  assert.ok(diffRes.additions >= 1)

  // Stage và commit
  await worker.request('scm.stage', { repoPath: repoGitLab, paths: ['index.ts'] })
  const committed = await worker.request('scm.commit', {
    repoPath: repoGitLab,
    message: 'Thêm tệp index.ts đầu tiên'
  })
  assert.equal(committed.ok, true)
  assert.equal(committed.repo?.totalChanges, 0)

  // Lịch sử commit và chi tiết commit
  const { commits } = await worker.request('scm.commits.list', { repoPath: repoGitLab, limit: 10 })
  assert.equal(commits.length, 1)
  assert.equal(commits[0].subject, 'Thêm tệp index.ts đầu tiên')
  const detail = await worker.request('scm.commits.detail', { repoPath: repoGitLab, hash: commits[0].hash })
  assert.equal(detail.files.length, 1)
  assert.equal(detail.files[0].path, 'index.ts')

  // Tạo nhánh và chuyển nhánh
  await worker.request('scm.branches.create', { repoPath: repoGitLab, name: 'feat/test-branch' })
  const { branches } = await worker.request('scm.branches.list', { repoPath: repoGitLab })
  assertStrictJson({ branches }, 'branches')
  assert.ok(branches.some((b) => b.name === 'feat/test-branch' && b.isCurrent))
  await worker.request('scm.branches.switch', { repoPath: repoGitLab, name: 'main' })

  // Lưu và đọc UI state
  await worker.request('scm.uiState.save', {
    collapsedRepos: {},
    drafts: { test: 'nháp commit' },
    viewMode: 'tree',
    onlyChanged: true,
    providerFilter: 'gitlab'
  })
  const uiState = await worker.request('scm.uiState.get')
  assertStrictJson(uiState, 'uiState')
  assert.equal(uiState.viewMode, 'tree')
  assert.equal(uiState.drafts.test, 'nháp commit')

  // Đọc và lưu cấu hình AI gợi ý commit (uiLanguage, agent và model)
  const savedAi = await worker.request('scm.ai.saveConfig', {
    uiLanguage: 'ja',
    agent: 'codex',
    model: 'gpt-5.4-mini',
    effort: 'low',
    language: 'auto',
    style: 'conventional',
    extraPrompt: 'Viết ngắn gọn'
  })
  assertStrictJson(savedAi, 'savedAi')
  assert.equal(savedAi.config.uiLanguage, 'ja')
  assert.equal(savedAi.config.agent, 'codex')
  assert.equal(savedAi.config.model, 'gpt-5.4-mini')
  assert.equal(savedAi.config.effort, 'low')
  assert.equal(savedAi.config.language, 'auto')
  assert.equal(savedAi.config.style, 'conventional')
  assert.ok(savedAi.agents.some((a) => a.id === 'claude'))
  assert.ok(savedAi.agents.some((a) => a.id === 'codex'))

  // Ghim kho ngoài vào workspace
  const afterPin = await worker.request('scm.pinRepo', { repoPath: externalRepo })
  assert.equal(afterPin.repos.length, 3)
  assert.ok(afterPin.repos.some((r) => r.pinned && r.primaryProvider === 'gitlab'))

  // Bỏ ghim kho ngoài
  const afterUnpin = await worker.request('scm.unpinRepo', { repoPath: externalRepo })
  assert.equal(afterUnpin.repos.length, 2)

  // Run refresh command
  const cmdOut = await worker.command('multi-scm.refresh')
  assert.ok(typeof cmdOut === 'string' && cmdOut.includes('2 Git repositories'))

  // Verify statusBar.update was called with accurate repo count
  const sbCalls = worker.host.callsOf('statusBar.update') as { id?: string; text?: string }[]
  assert.ok(sbCalls.length >= 1)
  assert.ok(sbCalls.some((c) => c.id === 'multi-scm-status' && c.text?.includes('2 repos')))

  // Verify out-of-workspace unpinned repository path is rejected by repository scope authorization
  await assert.rejects(() =>
    worker.request('scm.diff', {
      repoPath: externalRepo,
      filePath: 'README.md',
      staged: false
    })
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker stores host PAT in encrypted secrets only, maps custom GitLab domain, detects MR templates, and guards dirty checkout', async () => {
  const { root, repoGitLab, repoGitHub } = await createMultiRepoWorkspace()
  const customRepo = path.join(root, 'custom-gl')
  await fs.mkdir(customRepo, { recursive: true })
  await runGit(customRepo, ['init', '-b', 'main'])
  await runGit(customRepo, ['config', 'user.name', 'Test User'])
  await runGit(customRepo, ['config', 'user.email', 'test@example.com'])
  await runGit(customRepo, ['remote', 'add', 'origin', 'https://git.custom.example/team/service.git'])

  // Local MR/PR templates
  await fs.mkdir(path.join(repoGitLab, '.gitlab', 'merge_request_templates'), { recursive: true })
  await fs.writeFile(
    path.join(repoGitLab, '.gitlab', 'merge_request_templates', 'Feature.md'),
    '## Summary\n- [ ] Tests added\n',
    'utf8'
  )
  await fs.mkdir(path.join(repoGitHub, '.github'), { recursive: true })
  await fs.writeFile(path.join(repoGitHub, '.github', 'pull_request_template.md'), '## PR Checklist\n', 'utf8')

  const glTemplates = await detectMrTemplates(repoGitLab, 'gitlab')
  assert.equal(glTemplates.length, 1)
  assert.equal(glTemplates[0].name, 'Feature')
  const ghTemplates = await detectMrTemplates(repoGitHub, 'github')
  assert.equal(ghTemplates.length, 1)
  assert.equal(ghTemplates[0].name, 'Default')

  // Dirty checkout guard
  await runGit(repoGitLab, ['add', 'index.ts'])
  await runGit(repoGitLab, ['commit', '-m', 'init'])
  await fs.writeFile(path.join(repoGitLab, 'index.ts'), 'export const x = 2\n', 'utf8')
  const dirtyRes = await checkoutMrBranch(repoGitLab, {
    provider: 'gitlab',
    remoteName: 'origin',
    number: 10,
    sourceBranch: 'feat/test',
    isCrossFork: false,
    stashFirst: false
  })
  assert.equal(dirtyRes.status, 'dirty')

  const host = mockHost({
    capabilities: ['workspace:read', 'workspace:write', 'storage:own', 'settings:own', 'secrets:own'],
    results: {
      'workspace.readContext': {
        workspaceId: 'ws-multi',
        branch: '',
        displayName: 'MultiProject',
        terminals: []
      },
      'workspace.list': {
        workspaces: [
          {
            id: 'ws-multi',
            kind: 'folder',
            name: 'MultiProject',
            path: root,
            branch: null,
            hostId: 'local'
          }
        ],
        truncated: false
      },
      'secrets.protection': { status: 'os-keyring' },
      'statusBar.update': { ok: true }
    }
  })

  const worker = await mountWorker(main, { host })

  const secretToken = 'glpat-testSecretValue9876'
  const savedHosts = await worker.request('scm.hosts.save', {
    host: 'git.custom.example',
    provider: 'gitlab',
    authMode: 'pat',
    insecureTls: true,
    token: secretToken
  })
  assertStrictJson(savedHosts, 'savedHosts')
  assert.equal(JSON.stringify(savedHosts).includes(secretToken), false)
  const customHost = savedHosts.hosts.find((h) => h.host === 'git.custom.example')
  assert.ok(customHost)
  assert.equal(customHost.hasToken, true)
  assert.equal(customHost.tokenMask, '****9876')
  assert.equal(customHost.insecureTls, true)
  assert.equal(host.data().secrets['hostToken:git.custom.example'], secretToken)

  // Custom host override now makes custom-gl show up as gitlab
  const wsAfter = await worker.request('scm.getWorkspaceState', { forceRescan: true })
  const mappedRepo = wsAfter.repos.find((r) => r.name === 'custom-gl')
  assert.equal(mappedRepo?.primaryProvider, 'gitlab')

  // Delete token cleanly
  const afterDel = await worker.request('scm.hosts.deleteToken', { host: 'git.custom.example' })
  const customAfterDel = afterDel.hosts.find((h) => h.host === 'git.custom.example')
  assert.equal(customAfterDel?.hasToken, false)
  assert.equal(host.data().secrets['hostToken:git.custom.example'], undefined)

  // Reject plaintext http:// API URL when saving a PAT
  await assert.rejects(() =>
    worker.request('scm.hosts.save', {
      host: 'git.custom.example',
      provider: 'gitlab',
      authMode: 'pat',
      apiBaseUrl: 'http://git.custom.example/api/v4',
      token: 'glpat-shouldBeRejected'
    })
  )

  // Reject saving PAT when secrets.protection is unavailable
  host.respond('secrets.protection', { status: 'unavailable' })
  await assert.rejects(() =>
    worker.request('scm.hosts.save', {
      host: 'git.custom.example',
      provider: 'gitlab',
      authMode: 'pat',
      token: 'glpat-noKeyring'
    })
  )

  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})
