import { describe, expect, it } from 'vitest'

import {
  countDiffLines,
  extractCorrelationKey,
  isGeneratedOrLockfilePath,
} from './gitlab-correlation'

describe('gitlab-correlation', () => {
  it('extrai referência de tarefa em título ou branch', () => {
    expect(
      extractCorrelationKey('#81129 - Tela Logs da Integração', '#81129-master'),
    ).toBe('#81129')
    expect(
      extractCorrelationKey('ajuste calculo imposto', 'fix/45210-imposto'),
    ).toBe('#45210')
    expect(
      extractCorrelationKey('ERP-104 ajuste fiscal', 'feat/erp-104'),
    ).toBe('ERP-104')
    expect(extractCorrelationKey('chore: cleanup', 'chore/cleanup')).toBeNull()
  })

  it('identifica lockfiles e arquivos gerados para omitir no Contexto IA', () => {
    expect(isGeneratedOrLockfilePath('package-lock.json')).toBe(true)
    expect(isGeneratedOrLockfilePath('apps/web/yarn.lock')).toBe(true)
    expect(isGeneratedOrLockfilePath('dist/bundle.min.js')).toBe(true)
    expect(isGeneratedOrLockfilePath('src/pages/code-review/index.tsx')).toBe(
      false,
    )
  })

  it('conta corretamente adições e remoções em unified diff', () => {
    const diff = [
      '--- a/file.ts',
      '+++ b/file.ts',
      '@@ -1,3 +1,4 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = 3',
      '+const c = 4',
    ].join('\n')

    expect(countDiffLines(diff)).toEqual({ additions: 2, deletions: 1 })
  })
})
