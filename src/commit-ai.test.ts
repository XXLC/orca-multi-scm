import * as fs from 'node:fs/promises'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, assert, test } from 'orca/testing'
import {
  buildCommitPrompt,
  parseAgyModelsOutput,
  parseClaudeLiveModelsOutput,
  parseCodexModelsCache,
  parseCodewhaleModelsOutput,
  resolveEffortForAgent,
  resolveEffectiveLanguage,
  sanitizeCommitMessage,
  VALID_COMMIT_LANGUAGES,
  validateEffortLevel,
  validateModelName
} from './commit-ai.ts'
import { resolveUiLanguage, SUPPORTED_UI_LANGUAGES, t } from './panel/i18n.js'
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
  assert.ok(stagedCtx.diffText.includes('export const v = 2'))
  assert.ok(!stagedCtx.diffText.includes('"big":true'))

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

test('resolveEffectiveLanguage hỗ trợ đầy đủ ngôn ngữ Orca, tiếng Việt và chế độ auto theo locale', () => {
  assert.equal(VALID_COMMIT_LANGUAGES.length, 13)
  assert.equal(resolveEffectiveLanguage('ja').code, 'ja')
  assert.ok(resolveEffectiveLanguage('ja').instruction.includes('Japanese'))
  assert.equal(resolveEffectiveLanguage('zh-Hant').code, 'zh-Hant')
  assert.equal(resolveEffectiveLanguage('auto', 'zh-TW').code, 'zh-Hant')
  assert.equal(resolveEffectiveLanguage('auto', 'zh-CN').code, 'zh')
  assert.equal(resolveEffectiveLanguage('auto', 'ko-KR').code, 'ko')
  assert.equal(resolveEffectiveLanguage('auto', 'vi-VN').code, 'vi')
  assert.equal(resolveEffectiveLanguage('auto', 'pl-PL').code, 'pl-PL')
  assert.ok(resolveEffectiveLanguage('auto', 'pl-PL').instruction.includes('pl-PL'))
  assert.equal(resolveEffectiveLanguage('auto', '').code, 'en')

  // Panel UI i18n resolution & translations
  assert.equal(SUPPORTED_UI_LANGUAGES.length, 12)
  assert.equal(resolveUiLanguage('auto', 'vi-VN'), 'vi')
  assert.equal(resolveUiLanguage('auto', 'zh-TW'), 'zh-Hant')
  assert.equal(resolveUiLanguage('auto', 'zh_TW'), 'zh-Hant')
  assert.equal(resolveUiLanguage('auto', 'pt_BR'), 'pt')
  assert.equal(resolveUiLanguage('auto', 'zh-CN'), 'zh')
  assert.equal(resolveUiLanguage('auto', 'ja-JP'), 'ja')
  assert.equal(resolveUiLanguage('auto', 'unknown-XX'), 'en')
  assert.equal(resolveUiLanguage('fr', 'en-US'), 'fr')
  assert.equal(t('vi', 'tabBranches'), 'Nhánh')
  assert.equal(t('ja', 'tabBranches'), 'ブランチ')
  assert.equal(t('zh', 'tabBranches'), '分支')
  assert.equal(t('en', 'tabChanges', { count: 5 }), 'Changes (5)')
  assert.equal(t('en', 'confirmDiscardFile', { file: '{repo}-$&', repo: 'demo' }), 'Discard all unstaged changes in "{repo}-$&" (demo)?')
})

test('resolveEffortForAgent và bộ phân tích danh sách model/effort động từ provider', () => {
  assert.equal(validateEffortLevel(''), '')
  assert.equal(validateEffortLevel('  ULTRA  '), 'ultra')
  assert.throws(() => validateEffortLevel('high; rm -rf /'))

  assert.equal(resolveEffortForAgent('claude', ''), null)
  assert.equal(resolveEffortForAgent('claude', 'low'), 'low')
  assert.equal(resolveEffortForAgent('claude', 'max'), 'max')
  assert.equal(resolveEffortForAgent('codex', 'ultra'), 'ultra')
  assert.equal(resolveEffortForAgent('codex', 'persistent'), 'persistent')
  assert.equal(resolveEffortForAgent('agy', 'none'), 'none')
  assert.equal(resolveEffortForAgent('opencode', 'xhigh'), 'xhigh')
  assert.equal(resolveEffortForAgent('codewhale', 'high'), null)
  assert.equal(resolveEffortForAgent('gemini', 'high'), null)

  const claudeModels = parseClaudeLiveModelsOutput(
    JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        response: {
          models: [
            { value: 'default', displayName: 'Default' },
            {
              value: 'sonnet',
              displayName: 'Sonnet 5.6',
              supportsEffort: true,
              supportedEffortLevels: ['low', 'medium', 'high', 'xhigh', 'max']
            }
          ]
        }
      }
    })
  )
  assert.equal(claudeModels.length, 1)
  assert.equal(claudeModels[0].id, 'sonnet')
  assert.deepEqual(
    claudeModels[0].efforts?.map((e) => e.id),
    ['low', 'medium', 'high', 'xhigh', 'max']
  )

  const codexModels = parseCodexModelsCache(
    JSON.stringify({
      models: [
        {
          slug: 'gpt-6.3-astra',
          display_name: 'GPT-6.3-Astra',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'ultra' }, { effort: 'persistent' }]
        }
      ]
    })
  )
  assert.equal(codexModels.length, 1)
  assert.equal(codexModels[0].id, 'gpt-6.3-astra')
  assert.deepEqual(
    codexModels[0].efforts?.map((e) => e.id),
    ['low', 'ultra', 'persistent']
  )

  const cwModels = parseCodewhaleModelsOutput(
    'deepseek models (default: deepseek-flash)\n* deepseek-flash\n  deepseek-v4-pro\n'
  )
  assert.deepEqual(
    cwModels.map((m) => m.id),
    ['deepseek-flash', 'deepseek-v4-pro']
  )
})
