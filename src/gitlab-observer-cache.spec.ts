import { Either, AppError, type IHttpClient, type JsonValue } from '@rastrokit/sdk'
import { describe, expect, it, vi } from 'vitest'

import { GitLabRestService } from './gitlab-rest'

function createMockHttp(
  handler: (url: string, headers?: Record<string, string>) => Promise<Either<AppError, JsonValue>>,
): IHttpClient {
  return {
    get: vi.fn((url, config) =>
      handler(url, config?.headers) as Promise<Either<AppError, never>>,
    ),
    post: vi.fn(),
    put: vi.fn(),
    patch: vi.fn(),
    delete: vi.fn(),
    withConfig: vi.fn(),
  } as unknown as IHttpClient
}

describe('Bloco 2 (RED) — GitLab observer snapshot caching & coalescing', () => {
  it('caches listObserverPendingTodos for a short TTL per (apiUrl, token, label) so repeated calls hit network once', async () => {
    const sampleTodos = [
      {
        id: 1,
        action_name: 'review_requested',
        target_type: 'MergeRequest',
        body: '#100 Test MR',
        created_at: '2026-12-19T05:00:00Z',
        target_url: 'https://gitlab.test/mr/100',
      },
    ]
    const http = createMockHttp(async () => Either.success(sampleTodos))
    const rest = new GitLabRestService(http)

    const first = await rest.listObserverPendingTodos(
      'https://gitlab.test',
      'token-a',
      'GitLab A',
    )
    const second = await rest.listObserverPendingTodos(
      'https://gitlab.test',
      'token-a',
      'GitLab A',
    )

    expect(first.isSuccess() && second.isSuccess()).toBe(true)
    expect(http.get).toHaveBeenCalledTimes(1)
  })

  it('coalesces simultaneous in-flight listObserverPendingTodos calls into one HTTP GET', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const http = createMockHttp(async () => {
      await gate
      return Either.success([])
    })
    const rest = new GitLabRestService(http)

    const pending = Promise.all([
      rest.listObserverPendingTodos('https://gitlab.test', 'token-a', 'GitLab'),
      rest.listObserverPendingTodos('https://gitlab.test', 'token-a', 'GitLab'),
    ])
    release()
    const [a, b] = await pending

    expect(a.isSuccess() && b.isSuccess()).toBe(true)
    expect(http.get).toHaveBeenCalledTimes(1)
  })

  it('adversarial: isolates cache across different tokens/urls and never caches errors', async () => {
    let failNext = true
    const http = createMockHttp(async () => {
      if (failNext) {
        return Either.failure(AppError.Internal('GITLAB_DOWN'))
      }
      return Either.success([])
    })
    const rest = new GitLabRestService(http)

    const failed = await rest.listObserverPendingTodos(
      'https://gitlab.test',
      'token-a',
      'GitLab A',
    )
    expect(failed.isFailure()).toBe(true)

    failNext = false
    const recovered = await rest.listObserverPendingTodos(
      'https://gitlab.test',
      'token-a',
      'GitLab A',
    )
    expect(recovered.isSuccess()).toBe(true)

    await rest.listObserverPendingTodos(
      'https://gitlab.test',
      'token-b',
      'GitLab B',
    )
    await rest.listObserverPendingTodos(
      'https://gitlab-other.test',
      'token-a',
      'GitLab A',
    )

    expect(http.get).toHaveBeenCalledTimes(4)
  })
})
