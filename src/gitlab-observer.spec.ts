import { describe, expect, it } from 'vitest'

import {
  buildObserverStatusLabel,
  mapGitLabDoneTodoToTimelineItem,
  mapGitLabEventToTimelineItem,
  mapGitLabPendingTodoToOperationalItem,
  toLocalDateKey,
} from './gitlab-observer'

describe('gitlab-observer', () => {
  it('mapeia eventos de push, branch criada/removida e MR mesclado para o dia local', () => {
    const sampleDate = '2026-12-08T18:54:43.763Z'
    const localDay = toLocalDateKey(sampleDate)
    expect(localDay).not.toBeNull()

    const pushEvent = mapGitLabEventToTimelineItem(
      {
        id: 10,
        action_name: 'pushed to',
        created_at: sampleDate,
        push_data: {
          ref: '#79620-develop',
          commit_title: 'fix: validacao xml nfe',
          commit_count: 3,
        },
      },
      'Gustavo (gitlab2)',
      localDay as string,
    )

    expect(pushEvent?.title).toContain('Push em #79620-develop (3 commits)')
    expect(pushEvent?.metadata?.category).toBe('git_push')
    expect(pushEvent?.metadata?.correlationKey).toBe('#79620')

    const mergedEvent = mapGitLabEventToTimelineItem(
      {
        id: 11,
        action_name: 'accepted',
        target_type: 'MergeRequest',
        target_iid: 2201,
        target_title: '#79620 - Validações XML',
        created_at: sampleDate,
      },
      'Gustavo (gitlab2)',
      localDay as string,
    )

    expect(mergedEvent?.title).toBe('Mesclou MR !2201: #79620 - Validações XML')
    expect(mergedEvent?.metadata?.category).toBe('mr_merged')

    const deletedBranch = mapGitLabEventToTimelineItem(
      {
        id: 12,
        action_name: 'deleted',
        created_at: sampleDate,
        push_data: { ref: '#79620-develop' },
      },
      'Gustavo (gitlab2)',
      localDay as string,
    )

    expect(deletedBranch?.title).toBe('Removeu branch #79620-develop')
    expect(deletedBranch?.metadata?.category).toBe('branch_deleted')
  })

  it('mapeia todos?state=done (review_requested) na timeline retroativa', () => {
    const updatedAt = '2026-12-08T16:59:17.323Z'
    const localDay = toLocalDateKey(updatedAt) as string

    const item = mapGitLabDoneTodoToTimelineItem(
      {
        id: 500,
        action_name: 'review_requested',
        target_type: 'MergeRequest',
        body: '#81120 - DF-e Multa/Juros',
        target_url: 'http://gitlab2.atakone.com.br/mr/1',
        updated_at: updatedAt,
      },
      'Gustavo (gitlab2)',
      localDay,
    )

    expect(item?.title).toBe('Concluiu revisão: #81120 - DF-e Multa/Juros')
    expect(item?.metadata?.category).toBe('review_completed')
    expect(item?.metadata?.correlationKey).toBe('#81120')
  })

  it('prioriza build_failed e unmergeable no Snapshot ao vivo e monta resumo', () => {
    const failed = mapGitLabPendingTodoToOperationalItem(
      {
        id: 1,
        action_name: 'build_failed',
        body: 'Pipeline falhou em develop',
        created_at: '2026-12-08T15:00:00Z',
        target_type: 'MergeRequest',
      },
      'GitLab',
    )
    const review = mapGitLabPendingTodoToOperationalItem(
      {
        id: 2,
        action_name: 'review_requested',
        body: 'Revisar MR #81107',
        created_at: '2026-12-08T16:00:00Z',
        target_type: 'MergeRequest',
      },
      'GitLab',
    )

    expect(failed?.priority).toBeLessThan(review?.priority ?? 99)
    expect(failed?.item.status).toBe('error')

    const label = buildObserverStatusLabel(1, [
      failed as NonNullable<typeof failed>,
      review as NonNullable<typeof review>,
    ])
    expect(label).toBe('1 revisão(ões) · 1 CI falhou')
  })
})
