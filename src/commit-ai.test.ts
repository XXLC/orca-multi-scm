import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import {
  buildCommitPrompt,
  parseAgyModelsOutput,
  sanitizeCommitMessage,
  validateModelName
} from './commit-ai.ts'
import { getCommitDiffContext, runGit, stageFiles } from './git.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined)
    }
  }
})

test('sanitizeCommitMessage làm sạch code fence, lời mở đầu và dấu ngoặc kép thừa', () => {
  assert.equal(
    sanitizeCommitMessage('```\nfeat(scm): thêm gợi ý nội dung commit\n```'),
    'feat(scm): thêm gợi ý nội dung commit'
  )
  assert.equal(
    sanitizeCommitMessage('Here is the suggested commit message:\n\n"fix(git): sửa lỗi đường dẫn UTF-8"'),
    'fix(git): sửa lỗi đường dẫn UTF-8'
  )
  assert.equal(
    sanitizeCommitMessage('\x1b[32mrefactor(panel): tách bộ dựng cây thư mục\x1b[0m'),
    'refactor(panel): tách bộ dựng cây thư mục'
  )
})

test('validateModelName chấp nhận tên model hợp lệ và từ chối ký tự shell nguy hiểm', () => {
  assert.equal(validateModelName(''), '')
  assert.equal(validateModelName('  claude-sonnet-5-5-high  '), 'claude-sonnet-5-5-high')
  assert.equal(validateModelName('openai/gpt-5.4-mini'), 'openai/gpt-5.4-mini')
  assert.throws(() => validateModelName('sonnet; rm -rf /'))
  assert.throws(() => validateModelName('model$(whoami)'))
})

test('parseAgyModelsOutput đọc danh sách model id và nhãn', () => {
  const sample = [
    'Fetching available models...',
    'gemini-4-neon-low\tGemini Neon (Low)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)'
  ].join('\n')
  const parsed = parseAgyModelsOutput(sample)
  assert.equal(parsed.length, 2)
  assert.deepEqual(parsed[0], { id: 'gemini-4-neon-low', label: 'Gemini Neon (Low)' })
  assert.deepEqual(parsed[1], { id: 'claude-sonnet-5-5-high', label: 'Claude Sonnet 5.5 (High)' })
})

test('getCommitDiffContext ưu tiên staged và bỏ qua nội dung lockfile lớn', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'orca-multi-scm-ai-'))
  tempDirs.push(dir)
  await runGit(dir, ['init', '-b', 'main'])
  await runGit(dir, ['config', 'user.name', 'Test'])
  await runGit(dir, ['config', 'user.email', 'test@example.com'])

  await fs.writeFile(path.join(dir, 'app.ts'), 'export const v = 1\n', 'utf8')
  await fs.writeFile(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8')
  await stageFiles(dir, ['app.ts', 'package-lock.json'])
  await runGit(dir, ['commit', '-m', 'chore: khởi tạo dự án'])

  await fs.writeFile(path.join(dir, 'app.ts'), 'export const v = 2\n', 'utf8')
  await fs.writeFile(path.join(dir, 'package-lock.json'), '{"lockfileVersion":3,"big":true}\n', 'utf8')

  const workingCtx = await getCommitDiffContext(dir)
  assert.equal(workingCtx.scope, 'working')
  assert.equal(workingCtx.fileCount, 2)
  assert.ok(workingCtx.diffText.includes('export const v = 2'))
  assert.ok(!workingCtx.diffText.includes('"big":true'))

  await stageFiles(dir, ['app.ts'])
  const stagedCtx = await getCommitDiffContext(dir)
  assert.equal(stagedCtx.scope, 'staged')
  assert.equal(stagedCtx.fileCount, 1)

  const prompt = buildCommitPrompt({
    context: stagedCtx,
    language: 'vi',
    style: 'conventional',
    extraPrompt: 'Giữ dòng đầu dưới 72 ký tự'
  })
  assert.ok(prompt.includes('Conventional Commits'))
  assert.ok(prompt.includes('Giữ dòng đầu dưới 72 ký tự'))
  assert.ok(prompt.includes('chore: khởi tạo dự án'))
})
