import { assert, test } from 'orca/testing'
import { parseMrDraftOutput, parseMrReviewOutput } from './commit-ai.ts'
import { redactSecrets } from './exec.ts'
import { detectProvider, parseRemoteUrl, pickHostingRemote } from './git.ts'
import {
  aggregateCiStatuses,
  buildGitHubInlinePayload,
  buildGitLabInlinePosition,
  defaultApiBaseUrl,
  mapGitHubCheckStatus,
  mapGitLabCiStatus,
  maskSecretToken,
  normalizeHostKey
} from './hosting.ts'

test('hosting: GitLab inline position enforces add/del/context line rules', () => {
  const base = {
    filePath: 'src/app.ts',
    oldPath: 'src/app.ts',
    headSha: 'head123',
    baseSha: 'base123',
    startSha: 'start123'
  }

  const addPos = buildGitLabInlinePosition({ ...base, lineType: 'add', oldLine: null, newLine: 42 })
  assert.equal(addPos.new_line, 42)
  assert.equal('old_line' in addPos, false)

  const delPos = buildGitLabInlinePosition({ ...base, lineType: 'del', oldLine: 18, newLine: null })
  assert.equal(delPos.old_line, 18)
  assert.equal('new_line' in delPos, false)

  const ctxPos = buildGitLabInlinePosition({ ...base, lineType: 'context', oldLine: 19, newLine: 43 })
  assert.equal(ctxPos.old_line, 19)
  assert.equal(ctxPos.new_line, 43)

  assert.throws(() =>
    buildGitLabInlinePosition({ ...base, lineType: 'context', oldLine: null, newLine: 43 })
  )
  assert.throws(() =>
    buildGitLabInlinePosition({ ...base, baseSha: null, lineType: 'add', oldLine: null, newLine: 42 })
  )
})

test('hosting: GitHub inline comment payload selects RIGHT for add/context and LEFT for del', () => {
  const addPayload = buildGitHubInlinePayload({
    filePath: 'src/index.ts',
    lineType: 'add',
    oldLine: null,
    newLine: 55,
    headSha: 'abc1234',
    body: 'Check null case'
  })
  assert.equal(addPayload.side, 'RIGHT')
  assert.equal(addPayload.line, 55)
  assert.equal(addPayload.subject_type, 'line')

  const delPayload = buildGitHubInlinePayload({
    filePath: 'src/index.ts',
    lineType: 'del',
    oldLine: 12,
    newLine: null,
    headSha: 'abc1234',
    body: 'Why was this removed?'
  })
  assert.equal(delPayload.side, 'LEFT')
  assert.equal(delPayload.line, 12)
})

test('hosting: host normalization, token masking, secret redaction, and custom provider override', () => {
  assert.equal(normalizeHostKey('HTTPS://GitLab.Example.Org/group/repo'), 'gitlab.example.org')
  assert.equal(defaultApiBaseUrl('github.com', 'github'), 'https://api.github.com')
  assert.equal(defaultApiBaseUrl('git.example.org:8443', 'gitlab'), 'https://git.example.org:8443/api/v4')
  assert.equal(maskSecretToken('glpat-1234567890abcdef'), '****cdef')
  assert.equal(maskSecretToken(null), null)

  const redacted = redactSecrets(
    'Error PRIVATE-TOKEN: glpat-secret1234567890 and https://user:pass@git.example.org/a/b',
    ['glpat-secret1234567890']
  )
  assert.ok(!redacted.includes('glpat-secret1234567890'))
  assert.ok(!redacted.includes('user:pass'))
  assert.ok(redacted.includes('Error PRIVATE-TOKEN: [REDACTED]'))
  assert.ok(redacted.includes('git.example.org/a/b'))

  assert.equal(detectProvider('git.example.org'), 'git')
  assert.equal(detectProvider('git.example.org', { 'git.example.org': 'gitlab' }), 'gitlab')
  const parsed = parseRemoteUrl('https://git.example.org:8443/team/sub/service.git', {
    'git.example.org:8443': 'gitlab'
  })
  assert.equal(parsed.provider, 'gitlab')
  assert.equal(parsed.host, 'git.example.org:8443')
  assert.equal(parsed.repoSlug, 'team/sub/service')

  const chosen = pickHostingRemote([
    {
      name: 'origin',
      fetchUrl: '',
      pushUrl: '',
      provider: 'github',
      host: 'github.com',
      repoSlug: 'fork/repo',
      webUrl: 'https://github.com/fork/repo'
    },
    {
      name: 'upstream',
      fetchUrl: '',
      pushUrl: '',
      provider: 'github',
      host: 'github.com',
      repoSlug: 'org/repo',
      webUrl: 'https://github.com/org/repo'
    }
  ])
  assert.equal(chosen?.name, 'upstream')
})

test('hosting: CI status mapping and aggregation', () => {
  assert.equal(mapGitLabCiStatus('success'), 'passed')
  assert.equal(mapGitLabCiStatus('failed'), 'failed')
  assert.equal(mapGitHubCheckStatus('in_progress', null), 'running')
  assert.equal(mapGitHubCheckStatus('completed', 'failure'), 'failed')
  assert.equal(aggregateCiStatuses(['passed', 'running']), 'running')
  assert.equal(aggregateCiStatuses(['passed', 'failed', 'running']), 'failed')
  assert.equal(aggregateCiStatuses(['passed', 'passed']), 'passed')
})

test('commit-ai: parses structured AI MR draft and AI review JSON with safe fallback', () => {
  const draft = parseMrDraftOutput(
    '```json\n{"title":"feat(export): stream invoices","description":"## Summary\\n- Streams PDF chunks."}\n```',
    'fallback'
  )
  assert.equal(draft.title, 'feat(export): stream invoices')
  assert.ok(draft.description.includes('Streams PDF chunks.'))

  const review = parseMrReviewOutput(
    JSON.stringify({
      summary: 'One medium risk found.',
      findings: [
        {
          severity: 'medium',
          file: 'src/export.ts',
          line: 44,
          title: 'Stream reused on retry',
          body: 'Create the stream inside the retry callback.'
        }
      ]
    })
  )
  assert.equal(review.findings.length, 1)
  assert.equal(review.findings[0].file, 'src/export.ts')
  assert.equal(review.findings[0].line, 44)
  assert.equal(review.rawFallback, null)

  const fallbackReview = parseMrReviewOutput('Plain text review note without JSON.')
  assert.equal(fallbackReview.findings.length, 0)
  assert.equal(fallbackReview.rawFallback, 'Plain text review note without JSON.')
})
