import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import {
  buildCommitWebUrl,
  buildNewMrUrl,
  commitChanges,
  createBranch,
  createStash,
  discoverGitRepos,
  getFileDiff,
  getRepoSnapshot,
  listBranches,
  listCommits,
  listStashes,
  parseIgnoredDirs,
  parsePorcelainV2,
  parseRemotesOutput,
  parseRemoteUrl,
  parseUnifiedDiff,
  runGit,
  stageAll,
  stageFiles,
  switchBranch,
  unstageFiles
} from './git.ts'
import { buildFileTree, filterBranches, filterRepos } from './panel/tree.js'

const tempDirs: string[] = []

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-multi-scm-'))
  tempDirs.push(dir)
  return dir
}

async function initTempRepo(dir: string, remoteUrl?: string): Promise<void> {
  await fs.mkdir(dir, { recursive: true })
  await runGit(dir, ['init', '-b', 'main'])
  await runGit(dir, ['config', 'user.name', 'Người Kiểm Thử'])
  await runGit(dir, ['config', 'user.email', 'test@example.com'])
  if (remoteUrl) {
    await runGit(dir, ['remote', 'add', 'origin', remoteUrl])
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

test('parseRemoteUrl nhận diện GitLab, self-hosted GitLab, GitHub và bỏ thông tin xác thực', () => {
  const gh = parseRemoteUrl('git@github.com:stablyai/orca.git')
  assert.equal(gh.provider, 'github')
  assert.equal(gh.webUrl, 'https://github.com/stablyai/orca')

  const gl = parseRemoteUrl('https://user:secret@gitlab.com/team/sub/service.git')
  assert.equal(gl.provider, 'gitlab')
  assert.equal(gl.webUrl, 'https://gitlab.com/team/sub/service')

  const selfHosted = parseRemoteUrl('https://scm-git.example.com/team/sub/backend.git')
  assert.equal(selfHosted.provider, 'gitlab')
  assert.equal(selfHosted.webUrl, 'https://scm-git.example.com/team/sub/backend')

  const remotes = parseRemotesOutput(
    [
      'origin\thttps://scm-git.example.com/team/sub/backend.git (fetch)',
      'origin\thttps://scm-git.example.com/team/sub/backend.git (push)',
      'github\tgit@github.com:org/mirror.git (fetch)',
      'github\tgit@github.com:org/mirror.git (push)'
    ].join('\n')
  )
  assert.equal(remotes.length, 2)
  assert.equal(remotes[0].provider, 'gitlab')
  assert.equal(remotes[1].provider, 'github')
  assert.equal(
    buildNewMrUrl(remotes[0], 'feat/test'),
    'https://scm-git.example.com/team/sub/backend/-/merge_requests/new?merge_request[source_branch]=feat%2Ftest'
  )
  assert.equal(
    buildCommitWebUrl(remotes[1], 'abc1234'),
    'https://github.com/org/mirror/commit/abc1234'
  )
})

test('parsePorcelainV2 phân tích đầy đủ branch, staged, unstaged, rename, conflict, untracked', () => {
  const sample = [
    '# branch.oid 1234567890abcdef',
    '# branch.head feat/multi-repo',
    '# branch.upstream origin/feat/multi-repo',
    '# branch.ab +2 -1',
    '1 M. N... 100644 100644 100644 aaa bbb src/đã sửa.ts',
    '1 .M N... 100644 100644 100644 aaa bbb src/chưa stage.ts',
    '2 R. N... 100644 100644 100644 aaa bbb R100 src/moi.ts',
    'src/cu.ts',
    'u UU N... 100644 100644 100644 100644 a b c conflict.txt',
    '? notes/tệp mới.md',
    ''
  ].join('\0')

  const parsed = parsePorcelainV2(sample)
  assert.equal(parsed.branch, 'feat/multi-repo')
  assert.equal(parsed.upstream, 'origin/feat/multi-repo')
  assert.equal(parsed.ahead, 2)
  assert.equal(parsed.behind, 1)
  assert.equal(parsed.staged.length, 2)
  assert.equal(parsed.staged[1].origPath, 'src/cu.ts')
  assert.equal(parsed.unstaged.length, 1)
  assert.equal(parsed.conflicts.length, 1)
  assert.equal(parsed.untracked.length, 1)
  assert.equal(parsed.untracked[0].path, 'notes/tệp mới.md')
})

test('parseUnifiedDiff tính đúng số dòng cũ mới và additions/deletions', () => {
  const raw = [
    'diff --git a/a.txt b/a.txt',
    '@@ -1,3 +1,3 @@',
    ' line1',
    '-old line',
    '+new line',
    ' line3'
  ].join('\n')
  const parsed = parseUnifiedDiff(raw)
  assert.equal(parsed.additions, 1)
  assert.equal(parsed.deletions, 1)
  assert.equal(parsed.binary, false)
  const addLine = parsed.lines.find((l) => l.type === 'add')
  const delLine = parsed.lines.find((l) => l.type === 'del')
  assert.equal(delLine?.oldLine, 2)
  assert.equal(addLine?.newLine, 2)
})

test('discoverGitRepos và thao tác Git đầy đủ trên nhiều kho GitLab và GitHub trong cùng project', async () => {
  const root = await makeTempDir()
  const repoA = path.join(root, 'dich-vu-gitlab')
  const repoB = path.join(root, 'nested', 'cong-cu-github')
  const ignoredRepo = path.join(root, 'node_modules', 'bo-qua')

  await initTempRepo(repoA, 'https://gitlab.example.com/team/dich-vu-gitlab.git')
  await initTempRepo(repoB, 'https://github.com/octocat/cong-cu-github.git')
  await initTempRepo(ignoredRepo, 'https://github.com/octocat/ignored.git')

  const found = await discoverGitRepos(root, {
    maxDepth: 3,
    ignoredDirs: parseIgnoredDirs('node_modules,.git')
  })
  assert.equal(found.length, 2)
  assert.ok(found.some((p) => path.resolve(p) === path.resolve(repoA)))
  assert.ok(found.some((p) => path.resolve(p) === path.resolve(repoB)))
  assert.ok(!found.some((p) => path.resolve(p) === path.resolve(ignoredRepo)))

  await fs.writeFile(path.join(repoA, 'xin-chao.txt'), 'dòng 1\ndòng 2\n', 'utf8')
  let snapA = await getRepoSnapshot(repoA, root, false)
  assert.equal(snapA.primaryProvider, 'gitlab')
  assert.equal(snapA.untracked.length, 1)

  const untrackedDiff = await getFileDiff(repoA, 'xin-chao.txt', { staged: false, untracked: true })
  assert.equal(untrackedDiff.additions, 2)

  await stageFiles(repoA, ['xin-chao.txt'])
  snapA = await getRepoSnapshot(repoA, root, false)
  assert.equal(snapA.staged.length, 1)

  await unstageFiles(repoA, ['xin-chao.txt'])
  snapA = await getRepoSnapshot(repoA, root, false)
  assert.equal(snapA.staged.length, 0)
  assert.equal(snapA.untracked.length, 1)

  await stageAll(repoA)
  await commitChanges(repoA, 'Khởi tạo tệp xin chào tiếng Việt')

  const commits = await listCommits(repoA, 10)
  assert.equal(commits.length, 1)
  assert.equal(commits[0].subject, 'Khởi tạo tệp xin chào tiếng Việt')

  await createBranch(repoA, 'feat/bo-sung')
  const branches = await listBranches(repoA)
  assert.ok(branches.some((b) => b.name === 'feat/bo-sung' && b.isCurrent))

  await fs.writeFile(path.join(repoA, 'xin-chao.txt'), 'dòng 1\ndòng 2 sửa\n', 'utf8')
  const modDiff = await getFileDiff(repoA, 'xin-chao.txt', { staged: false })
  assert.equal(modDiff.additions, 1)
  assert.equal(modDiff.deletions, 1)

  await createStash(repoA, 'Lưu tạm công việc', true)
  const stashes = await listStashes(repoA)
  assert.equal(stashes.length, 1)

  await switchBranch(repoA, 'main')
  snapA = await getRepoSnapshot(repoA, root, false)
  assert.equal(snapA.branch, 'main')
  assert.equal(snapA.totalChanges, 0)
})

test('buildFileTree gộp thư mục đơn và filterRepos lọc theo provider', () => {
  const tree = buildFileTree([
    { path: 'src/panel/app.js', status: 'M', section: 'unstaged' },
    { path: 'src/panel/styles.css', status: 'A', section: 'unstaged' },
    { path: 'README.md', status: 'M', section: 'unstaged' }
  ])
  assert.equal(tree.folders.length, 1)
  assert.equal(tree.folders[0].name, 'src/panel')
  assert.equal(tree.folders[0].files.length, 2)
  assert.equal(tree.files.length, 1)

  const repos = [
    {
      name: 'backend',
      relativePath: 'backend',
      branch: 'main',
      primaryProvider: 'gitlab',
      remotes: [{ provider: 'gitlab' }],
      totalChanges: 2,
      conflicts: [],
      staged: [],
      unstaged: [{ path: 'api.go' }],
      untracked: []
    },
    {
      name: 'ui',
      relativePath: 'ui',
      branch: 'main',
      primaryProvider: 'github',
      remotes: [{ provider: 'github' }],
      totalChanges: 0,
      conflicts: [],
      staged: [],
      unstaged: [],
      untracked: []
    }
  ]

  const onlyGitlab = filterRepos(repos, {
    query: '',
    onlyChanged: false,
    providerFilter: 'gitlab',
    showCleanRepos: true
  })
  assert.equal(onlyGitlab.length, 1)
  assert.equal(onlyGitlab[0].name, 'backend')

  const onlyChanged = filterRepos(repos, {
    query: '',
    onlyChanged: true,
    providerFilter: 'all',
    showCleanRepos: true
  })
  assert.equal(onlyChanged.length, 1)
  assert.equal(onlyChanged[0].name, 'backend')

  const branches = [
    { name: 'main', shortName: 'main', remoteName: null, commitHash: 'aaa1111', commitSubject: 'init' },
    { name: 'origin/feature/dreport-maven', shortName: 'feature/dreport-maven', remoteName: 'origin', commitHash: 'bbb2222', commitSubject: 'cập nhật báo cáo' },
    { name: 'fix/login', shortName: 'fix/login', remoteName: null, commitHash: 'ccc3333', commitSubject: 'sửa đăng nhập' }
  ]
  assert.equal(filterBranches(branches, '').length, 3)
  assert.deepEqual(
    filterBranches(branches, 'dreport').map((b) => b.name),
    ['origin/feature/dreport-maven']
  )
  assert.deepEqual(
    filterBranches(branches, 'đăng nhập').map((b) => b.name),
    ['fix/login']
  )
  assert.deepEqual(
    filterBranches(branches, 'origin').map((b) => b.name),
    ['origin/feature/dreport-maven']
  )
  assert.equal(filterBranches(branches, 'khong-ton-tai').length, 0)
})
