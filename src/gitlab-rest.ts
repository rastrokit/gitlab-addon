import { createHash } from 'node:crypto'

import type {
  AddonObserverTimelineItem,
  CodeReviewActivityEventDTO,
  CodeReviewActivityKind,
  CodeReviewCommitDTO,
  CodeReviewConnectionContext,
  CodeReviewDecision,
  CodeReviewFileChangeDTO,
  CodeReviewItemDetailDTO,
  CodeReviewItemDTO,
  CodeReviewItemState,
  CodeReviewPipelineDTO,
  CodeReviewPipelineStatus,
  CodeReviewRepositoryDTO,
  CodeReviewReviewerDTO,
  IHttpClient,
  JsonValue,
} from '@rastrokit/sdk'
import { AppError, Either } from '@rastrokit/sdk'

import {
  countDiffLines,
  extractCorrelationKey,
  isGeneratedOrLockfilePath,
} from './gitlab-correlation'
import {
  type GitLabPendingTodoSummary,
  mapGitLabDoneTodoToTimelineItem,
  mapGitLabEventToTimelineItem,
  mapGitLabPendingTodoToOperationalItem,
} from './gitlab-observer'

export interface GitLabUserProfile {
  readonly id: number
  readonly name: string
  readonly username: string
  readonly email: string | null
  readonly avatarUrl: string | null
}

export interface GitLabProjectSummary {
  readonly id: number
  readonly name: string
  readonly pathWithNamespace: string
  readonly webUrl: string
}

export interface GitLabUserReviewEvent {
  readonly projectId: number
  readonly targetIid: number
  readonly decision: CodeReviewDecision
  readonly timestamp: string
}

function isJsonRecord(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isJsonArray(value: JsonValue): value is JsonValue[] {
  return Array.isArray(value)
}

function readString(
  record: { [key: string]: JsonValue },
  key: string,
): string {
  const value = record[key]
  if (typeof value === 'string') return value
  return ''
}

function readNumber(
  record: { [key: string]: JsonValue },
  key: string,
): number | null {
  const value = record[key]
  if (typeof value === 'number') return value
  return null
}

function readBoolean(
  record: { [key: string]: JsonValue },
  key: string,
): boolean {
  return record[key] === true
}

export function normalizeGitLabBaseUrl(
  rawUrl: string,
): Either<AppError, string> {
  const trimmed = rawUrl.trim().replace(/\/+$/, '')
  if (!URL.canParse(trimmed)) {
    return Either.failure(
      AppError.ValidationError('GITLAB_INVALID_BASE_URL', {
        apiUrl: ['Informe uma URL válida do GitLab.'],
      }),
    )
  }

  const parsed = new URL(trimmed)
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return Either.failure(
      AppError.ValidationError('GITLAB_INVALID_PROTOCOL', {
        apiUrl: ['A URL do GitLab deve usar http:// ou https://.'],
      }),
    )
  }

  return Either.success(trimmed)
}

function normalizePipelineStatus(rawStatus: string): CodeReviewPipelineStatus {
  const lower = rawStatus.trim().toLowerCase()
  if (lower === 'success') return 'success'
  if (lower === 'failed') return 'failed'
  if (lower === 'running') return 'running'
  if (
    lower === 'pending' ||
    lower === 'created' ||
    lower === 'waiting_for_resource'
  ) {
    return 'pending'
  }
  if (lower === 'canceled') return 'canceled'
  if (lower === 'skipped') return 'skipped'
  if (lower === 'manual') return 'manual'
  if (!lower) return 'none'
  return 'unknown'
}

function normalizeMrState(rawState: string): CodeReviewItemState {
  const lower = rawState.trim().toLowerCase()
  if (lower === 'merged') return 'merged'
  if (lower === 'closed') return 'closed'
  return 'open'
}

function buildHeaders(token: string): Record<string, string> {
  return {
    'PRIVATE-TOKEN': token,
    Accept: 'application/json',
    'Accept-Language': 'en-US,en;q=0.9',
  }
}

export class GitLabRestService {
  private static readonly PENDING_TODOS_CACHE_TTL_MS = 45_000
  private readonly pendingTodosCache = new Map<
    string,
    { expiresAt: number; value: GitLabPendingTodoSummary[] }
  >()
  private readonly inFlightPendingTodos = new Map<
    string,
    Promise<Either<AppError, GitLabPendingTodoSummary[]>>
  >()

  constructor(private readonly http: IHttpClient) {}

  async getCurrentUser(
    rawBaseUrl: string,
    token: string,
  ): Promise<Either<AppError, GitLabUserProfile>> {
    const base = normalizeGitLabBaseUrl(rawBaseUrl)
    if (base.isFailure()) return base.forwardFailure()

    const res = await this.http.get<{ [key: string]: JsonValue }>(
      `${base.success}/api/v4/user`,
      {
        headers: buildHeaders(token),
        responseValidator: isJsonRecord,
      },
    )
    if (res.isFailure()) return res.forwardFailure()

    const id = readNumber(res.success, 'id')
    const username = readString(res.success, 'username')
    if (id === null || !username) {
      return Either.failure(AppError.Unauthorized('GITLAB_USER_INVALID'))
    }

    let name = readString(res.success, 'name')
    if (!name) name = username

    const rawEmail = readString(res.success, 'email')
    const rawAvatar = readString(res.success, 'avatar_url')

    return Either.success({
      id,
      name,
      username,
      email: rawEmail || null,
      avatarUrl: rawAvatar || null,
    })
  }

  async listProjects(
    baseUrl: string,
    token: string,
    search?: string,
  ): Promise<Either<AppError, GitLabProjectSummary[]>> {
    let url = `${baseUrl}/api/v4/projects?membership=true&simple=true&per_page=100&order_by=last_activity_at&sort=desc`
    if (search && search.trim().length > 0) {
      url = `${url}&search=${encodeURIComponent(search.trim())}`
    }

    const res = await this.http.get<JsonValue[]>(url, {
      headers: buildHeaders(token),
      responseValidator: isJsonArray,
    })
    if (res.isFailure()) return res.forwardFailure()

    const projects: GitLabProjectSummary[] = []

    for (const raw of res.success) {
      if (!isJsonRecord(raw)) continue
      const id = readNumber(raw, 'id')
      const name = readString(raw, 'name')
      const pathWithNamespace = readString(raw, 'path_with_namespace')
      if (id === null || !name || !pathWithNamespace) continue

      projects.push({
        id,
        name,
        pathWithNamespace,
        webUrl: readString(raw, 'web_url'),
      })
    }

    return Either.success(projects)
  }

  async listRepositories(
    context: CodeReviewConnectionContext,
    rawBaseUrl: string,
    token: string,
    search?: string,
  ): Promise<Either<AppError, CodeReviewRepositoryDTO[]>> {
    const base = normalizeGitLabBaseUrl(rawBaseUrl)
    if (base.isFailure()) return base.forwardFailure()

    const projectsRes = await this.listProjects(base.success, token, search)
    if (projectsRes.isFailure()) return projectsRes.forwardFailure()

    return Either.success(
      projectsRes.success.map((project) => ({
        id: String(project.id),
        name: project.name,
        pathWithNamespace: project.pathWithNamespace,
        webUrl: project.webUrl,
        connectionInstanceId: context.connectionInstanceId,
        connectionLabel: context.connectionLabel,
        providerId: context.providerId,
      })),
    )
  }

  async listRecentUserReviewEvents(
    baseUrl: string,
    token: string,
    userId: number,
    daysBack: number,
  ): Promise<Map<string, GitLabUserReviewEvent>> {
    const sinceDate = new Date(Date.now() - daysBack * 86400000)
    const afterParam = sinceDate.toISOString().slice(0, 10)
    const url = `${baseUrl}/api/v4/users/${userId}/events?after=${afterParam}&per_page=100`

    const res = await this.http.get<JsonValue[]>(url, {
      headers: buildHeaders(token),
      responseValidator: isJsonArray,
    })

    const map = new Map<string, GitLabUserReviewEvent>()
    if (res.isFailure()) return map

    for (const raw of res.success) {
      if (!isJsonRecord(raw)) continue
      const action = readString(raw, 'action_name').toLowerCase()
      const targetType = readString(raw, 'target_type')
      const projectId = readNumber(raw, 'project_id')
      const createdAt = readString(raw, 'created_at')
      if (projectId === null || !createdAt) continue

      let targetIid = readNumber(raw, 'target_iid')
      const note = raw['note']
      if (targetIid === null && isJsonRecord(note)) {
        const noteableType = readString(note, 'noteable_type')
        if (noteableType === 'MergeRequest') {
          targetIid = readNumber(note, 'noteable_iid')
        }
      }

      if (targetIid === null) continue
      if (targetType !== 'MergeRequest' && targetType !== 'DiffNote' && targetType !== 'DiscussionNote' && targetType !== 'Note') {
        continue
      }

      let decision: CodeReviewDecision | null = null
      if (action.includes('approv')) decision = 'approved'
      if (!decision && action.includes('comment')) decision = 'commented'
      if (!decision) continue

      const key = `${projectId}::${targetIid}`
      const existing = map.get(key)
      if (!existing || createdAt > existing.timestamp) {
        map.set(key, {
          projectId,
          targetIid,
          decision,
          timestamp: createdAt,
        })
      }
    }

    return map
  }

  async listObserverTimelineItemsForDate(
    rawBaseUrl: string,
    token: string,
    userId: number,
    connectionLabel: string,
    dateStr: string,
  ): Promise<Either<AppError, AddonObserverTimelineItem[]>> {
    const base = normalizeGitLabBaseUrl(rawBaseUrl)
    if (base.isFailure()) return base.forwardFailure()
    const baseUrl = base.success

    const targetTime = Date.parse(`${dateStr}T12:00:00Z`)
    if (Number.isNaN(targetTime)) return Either.success([])

    const dayBefore = new Date(targetTime - 86400000).toISOString().slice(0, 10)
    const dayAfter = new Date(targetTime + 2 * 86400000)
      .toISOString()
      .slice(0, 10)

    const headers = buildHeaders(token)
    const eventsUrl = `${baseUrl}/api/v4/users/${userId}/events?after=${dayBefore}&before=${dayAfter}&per_page=100`
    const doneTodosUrl = `${baseUrl}/api/v4/todos?state=done&per_page=100`

    const [eventsRes, doneTodosRes] = await Promise.all([
      this.http.get<JsonValue[]>(eventsUrl, {
        headers,
        responseValidator: isJsonArray,
      }),
      this.http.get<JsonValue[]>(doneTodosUrl, {
        headers,
        responseValidator: isJsonArray,
      }),
    ])

    if (eventsRes.isFailure()) return eventsRes.forwardFailure()

    const items: AddonObserverTimelineItem[] = []

    for (const raw of eventsRes.success) {
      const mapped = mapGitLabEventToTimelineItem(raw, connectionLabel, dateStr)
      if (mapped) items.push(mapped)
    }

    if (doneTodosRes.isSuccess()) {
      for (const raw of doneTodosRes.success) {
        const mapped = mapGitLabDoneTodoToTimelineItem(
          raw,
          connectionLabel,
          dateStr,
        )
        if (mapped) items.push(mapped)
      }
    }

    items.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
    return Either.success(items)
  }

  async listObserverPendingTodos(
    rawBaseUrl: string,
    token: string,
    connectionLabel: string,
  ): Promise<Either<AppError, GitLabPendingTodoSummary[]>> {
    const base = normalizeGitLabBaseUrl(rawBaseUrl)
    if (base.isFailure()) return base.forwardFailure()

    const tokenDigest = createHash('sha256').update(token).digest('hex')
    const cacheKey = `${base.success}|${tokenDigest}|${connectionLabel}`
    const cached = this.pendingTodosCache.get(cacheKey)

    if (cached !== undefined && Date.now() < cached.expiresAt) {
      return Either.success(cached.value)
    }

    const pending = this.inFlightPendingTodos.get(cacheKey)
    if (pending !== undefined) return pending

    const url = `${base.success}/api/v4/todos?state=pending&per_page=50`
    const request = (async (): Promise<
      Either<AppError, GitLabPendingTodoSummary[]>
    > => {
      const res = await this.http.get<JsonValue[]>(url, {
        headers: buildHeaders(token),
        responseValidator: isJsonArray,
      })
      if (res.isFailure()) return res.forwardFailure()

      const summaries: GitLabPendingTodoSummary[] = []

      for (const raw of res.success) {
        const mapped = mapGitLabPendingTodoToOperationalItem(
          raw,
          connectionLabel,
        )
        if (mapped) summaries.push(mapped)
      }

      this.pendingTodosCache.set(cacheKey, {
        expiresAt: Date.now() + GitLabRestService.PENDING_TODOS_CACHE_TTL_MS,
        value: summaries,
      })
      return Either.success(summaries)
    })().finally(() => {
      this.inFlightPendingTodos.delete(cacheKey)
    })

    this.inFlightPendingTodos.set(cacheKey, request)
    return request
  }

  async listReviewItems(
    context: CodeReviewConnectionContext,
    rawBaseUrl: string,
    token: string,
    currentUser: GitLabUserProfile,
    repoIds: readonly string[] | undefined,
    includeRecentlyMerged: boolean,
  ): Promise<Either<AppError, CodeReviewItemDTO[]>> {
    const base = normalizeGitLabBaseUrl(rawBaseUrl)
    if (base.isFailure()) return base.forwardFailure()
    const baseUrl = base.success

    const [projectsRes, reviewEventsMap] = await Promise.all([
      this.listProjects(baseUrl, token),
      this.listRecentUserReviewEvents(baseUrl, token, currentUser.id, 7),
    ])
    if (projectsRes.isFailure()) return projectsRes.forwardFailure()

    let targetProjects = projectsRes.success.slice(0, 20)
    if (repoIds && repoIds.length > 0) {
      const requested = new Set(repoIds)
      targetProjects = projectsRes.success.filter((project) =>
        requested.has(String(project.id)),
      )
    }

    const headers = buildHeaders(token)
    const nowIso = new Date().toISOString()
    const items: CodeReviewItemDTO[] = []

    for (const project of targetProjects) {
      const openUrl = `${baseUrl}/api/v4/projects/${project.id}/merge_requests?state=opened&per_page=50&order_by=updated_at&sort=desc`
      const pipesUrl = `${baseUrl}/api/v4/projects/${project.id}/pipelines?per_page=100`

      const requests: Array<Promise<Either<AppError, JsonValue[]>>> = [
        this.http.get<JsonValue[]>(openUrl, {
          headers,
          responseValidator: isJsonArray,
        }),
        this.http.get<JsonValue[]>(pipesUrl, {
          headers,
          responseValidator: isJsonArray,
        }),
      ]

      if (includeRecentlyMerged) {
        const mergedUrl = `${baseUrl}/api/v4/projects/${project.id}/merge_requests?state=merged&per_page=10&order_by=updated_at&sort=desc`
        requests.push(
          this.http.get<JsonValue[]>(mergedUrl, {
            headers,
            responseValidator: isJsonArray,
          }),
        )
      }

      const [openRes, pipesRes, mergedRes] = await Promise.all(requests)
      if (openRes.isFailure()) return openRes.forwardFailure()

      const pipeByRef = new Map<
        string,
        { readonly status: CodeReviewPipelineStatus; readonly webUrl: string | null }
      >()
      const pipeBySha = new Map<
        string,
        { readonly status: CodeReviewPipelineStatus; readonly webUrl: string | null }
      >()

      if (pipesRes && pipesRes.isSuccess()) {
        for (const rawPipe of pipesRes.success) {
          if (!isJsonRecord(rawPipe)) continue
          const status = normalizePipelineStatus(readString(rawPipe, 'status'))
          const ref = readString(rawPipe, 'ref')
          const sha = readString(rawPipe, 'sha')
          const webUrl = readString(rawPipe, 'web_url') || null

          if (ref && !pipeByRef.has(ref)) pipeByRef.set(ref, { status, webUrl })
          if (sha && !pipeBySha.has(sha)) pipeBySha.set(sha, { status, webUrl })
        }
      }

      const rawMrs: JsonValue[] = [...openRes.success]
      if (mergedRes && mergedRes.isSuccess()) {
        rawMrs.push(...mergedRes.success)
      }

      for (const raw of rawMrs) {
        if (!isJsonRecord(raw)) continue
        const iid = readNumber(raw, 'iid')
        const title = readString(raw, 'title')
        if (iid === null || !title) continue

        const sourceBranch = readString(raw, 'source_branch')
        const targetBranch = readString(raw, 'target_branch')
        const sha = readString(raw, 'sha')
        const state = normalizeMrState(readString(raw, 'state'))
        const createdAt = readString(raw, 'created_at')
        let updatedAt = readString(raw, 'updated_at')
        if (!updatedAt) updatedAt = createdAt

        let authorName = 'Desconhecido'
        let authorUsername = ''
        const rawAuthor = raw['author']
        if (isJsonRecord(rawAuthor)) {
          const parsedName = readString(rawAuthor, 'name')
          if (parsedName) authorName = parsedName
          authorUsername = readString(rawAuthor, 'username')
        }

        const isDraft =
          readBoolean(raw, 'draft') ||
          readBoolean(raw, 'work_in_progress') ||
          /^(?:draft|wip)\s*:/i.test(title.trim())

        let pipelineStatus: CodeReviewPipelineStatus = 'none'
        let pipelineWebUrl: string | null = null

        const mrPipe = pipeByRef.get(`refs/merge-requests/${iid}/head`)
        if (mrPipe) {
          pipelineStatus = mrPipe.status
          pipelineWebUrl = mrPipe.webUrl
        }

        if (pipelineStatus === 'none' && sha) {
          const shaPipe = pipeBySha.get(sha)
          if (shaPipe) {
            pipelineStatus = shaPipe.status
            pipelineWebUrl = shaPipe.webUrl
          }
        }

        if (pipelineStatus === 'none' && sourceBranch) {
          const branchPipe = pipeByRef.get(sourceBranch)
          if (branchPipe) {
            pipelineStatus = branchPipe.status
            pipelineWebUrl = branchPipe.webUrl
          }
        }

        const isAuthoredByMe =
          authorUsername.toLowerCase() === currentUser.username.toLowerCase()

        const userEvent = reviewEventsMap.get(`${project.id}::${iid}`)
        let myReviewDecision: CodeReviewDecision | null = null
        let myReviewDecidedAt: string | null = null
        if (userEvent) {
          myReviewDecision = userEvent.decision
          myReviewDecidedAt = userEvent.timestamp
        }

        items.push({
          id: `${context.connectionInstanceId}::${project.id}::${iid}`,
          workspaceId: context.workspaceId,
          connectionInstanceId: context.connectionInstanceId,
          connectionLabel: context.connectionLabel,
          providerId: context.providerId,
          repoId: String(project.id),
          repoName: project.name,
          repoPath: project.pathWithNamespace,
          number: iid,
          displayNumber: `!${iid}`,
          title,
          description: readString(raw, 'description'),
          state,
          isDraft,
          hasConflicts: readBoolean(raw, 'has_conflicts'),
          sourceBranch,
          targetBranch,
          webUrl: readString(raw, 'web_url'),
          authorName,
          authorUsername,
          isAuthoredByMe,
          needsMyReview: !isAuthoredByMe && state === 'open',
          myReviewDecision,
          myReviewDecidedAt,
          pipelineStatus,
          pipelineDurationSec: null,
          pipelineQueuedSec: null,
          pipelineWebUrl,
          pipelineSummary: null,
          correlationKey: extractCorrelationKey(title, sourceBranch),
          additions: 0,
          deletions: 0,
          createdAt,
          updatedAt,
          lastSyncedAt: nowIso,
        })
      }
    }

    return Either.success(items)
  }

  async getItemDetail(
    context: CodeReviewConnectionContext,
    rawBaseUrl: string,
    token: string,
    currentUser: GitLabUserProfile,
    repoId: string,
    number: number,
  ): Promise<Either<AppError, CodeReviewItemDetailDTO>> {
    const base = normalizeGitLabBaseUrl(rawBaseUrl)
    if (base.isFailure()) return base.forwardFailure()
    const baseUrl = base.success
    const headers = buildHeaders(token)

    const [mrRes, changesRes, notesRes, pipesRes, commitsRes] = await Promise.all([
      this.http.get<{ [key: string]: JsonValue }>(
        `${baseUrl}/api/v4/projects/${repoId}/merge_requests/${number}`,
        { headers, responseValidator: isJsonRecord },
      ),
      this.http.get<{ [key: string]: JsonValue }>(
        `${baseUrl}/api/v4/projects/${repoId}/merge_requests/${number}/changes`,
        { headers, responseValidator: isJsonRecord },
      ),
      this.http.get<JsonValue[]>(
        `${baseUrl}/api/v4/projects/${repoId}/merge_requests/${number}/notes?per_page=50&sort=asc`,
        { headers, responseValidator: isJsonArray },
      ),
      this.http.get<JsonValue[]>(
        `${baseUrl}/api/v4/projects/${repoId}/merge_requests/${number}/pipelines?per_page=10`,
        { headers, responseValidator: isJsonArray },
      ),
      this.http.get<JsonValue[]>(
        `${baseUrl}/api/v4/projects/${repoId}/merge_requests/${number}/commits?per_page=50`,
        { headers, responseValidator: isJsonArray },
      ),
    ])

    if (mrRes.isFailure()) return mrRes.forwardFailure()
    const raw = mrRes.success

    const files: CodeReviewFileChangeDTO[] = []
    let totalAdd = 0
    let totalDel = 0

    if (changesRes.isSuccess()) {
      const rawChanges = changesRes.success['changes']
      if (Array.isArray(rawChanges)) {
        for (const change of rawChanges) {
          if (!isJsonRecord(change)) continue
          const path = readString(change, 'new_path')
          if (!path) continue
          const oldPath = readString(change, 'old_path')
          const diff = readString(change, 'diff')
          const counts = countDiffLines(diff)
          totalAdd += counts.additions
          totalDel += counts.deletions

          files.push({
            path,
            oldPath: oldPath && oldPath !== path ? oldPath : null,
            additions: counts.additions,
            deletions: counts.deletions,
            diff,
            isGeneratedOrLockfile: isGeneratedOrLockfilePath(path),
          })
        }
      }
    }

    const pipelines: CodeReviewPipelineDTO[] = []
    const headPipe = raw['head_pipeline']
    if (isJsonRecord(headPipe)) {
      const pipeId = readNumber(headPipe, 'id')
      if (pipeId !== null) {
        pipelines.push({
          id: String(pipeId),
          status: normalizePipelineStatus(readString(headPipe, 'status')),
          durationSec: readNumber(headPipe, 'duration'),
          queuedSec: readNumber(headPipe, 'queued_duration'),
          webUrl: readString(headPipe, 'web_url') || null,
          summary: null,
          createdAt: readString(headPipe, 'created_at'),
        })
      }
    }

    if (pipesRes.isSuccess()) {
      for (const rawPipe of pipesRes.success) {
        if (!isJsonRecord(rawPipe)) continue
        const pipeId = readNumber(rawPipe, 'id')
        if (pipeId === null) continue
        if (pipelines.some((p) => p.id === String(pipeId))) continue
        pipelines.push({
          id: String(pipeId),
          status: normalizePipelineStatus(readString(rawPipe, 'status')),
          durationSec: readNumber(rawPipe, 'duration'),
          queuedSec: readNumber(rawPipe, 'queued_duration'),
          webUrl: readString(rawPipe, 'web_url') || null,
          summary: null,
          createdAt: readString(rawPipe, 'created_at'),
        })
      }
    }

    const activity: CodeReviewActivityEventDTO[] = []
    if (notesRes.isSuccess()) {
      for (const rawNote of notesRes.success) {
        if (!isJsonRecord(rawNote)) continue
        const noteId = readNumber(rawNote, 'id')
        const body = readString(rawNote, 'body').trim()
        if (noteId === null || !body) continue

        let actorName = 'GitLab'
        let actorUsername = ''
        const rawAuthor = rawNote['author']
        if (isJsonRecord(rawAuthor)) {
          const parsedName = readString(rawAuthor, 'name')
          if (parsedName) actorName = parsedName
          actorUsername = readString(rawAuthor, 'username')
        }

        let kind: CodeReviewActivityKind = 'comment'
        const lowerBody = body.toLowerCase()
        if (lowerBody.includes('approved this merge request')) kind = 'approved'
        if (lowerBody.includes('merged')) kind = 'merged'

        activity.push({
          id: String(noteId),
          kind,
          actorName,
          actorUsername,
          body,
          timestamp: readString(rawNote, 'created_at'),
          commitSha: null,
          pipelineStatus: null,
        })
      }
    }

    const reviewers: CodeReviewReviewerDTO[] = []
    const rawReviewers = raw['reviewers']
    if (Array.isArray(rawReviewers)) {
      for (const rawRev of rawReviewers) {
        if (!isJsonRecord(rawRev)) continue
        const username = readString(rawRev, 'username')
        if (!username) continue
        let name = readString(rawRev, 'name')
        if (!name) name = username
        reviewers.push({
          name,
          username,
          decision: 'pending',
          decidedAt: null,
        })
      }
    }

    const title = readString(raw, 'title')
    const sourceBranch = readString(raw, 'source_branch')
    const targetBranch = readString(raw, 'target_branch')
    const rawAuthor = raw['author']
    let authorName = 'Desconhecido'
    let authorUsername = ''
    if (isJsonRecord(rawAuthor)) {
      const parsedName = readString(rawAuthor, 'name')
      if (parsedName) authorName = parsedName
      authorUsername = readString(rawAuthor, 'username')
    }

    const latestPipe = pipelines[0]
    const isAuthoredByMe =
      authorUsername.toLowerCase() === currentUser.username.toLowerCase()
    const state = normalizeMrState(readString(raw, 'state'))

    const item: CodeReviewItemDTO = {
      id: `${context.connectionInstanceId}::${repoId}::${number}`,
      workspaceId: context.workspaceId,
      connectionInstanceId: context.connectionInstanceId,
      connectionLabel: context.connectionLabel,
      providerId: context.providerId,
      repoId,
      repoName: repoId,
      repoPath: readString(raw, 'references') || repoId,
      number,
      displayNumber: `!${number}`,
      title,
      description: readString(raw, 'description'),
      state,
      isDraft: readBoolean(raw, 'draft') || readBoolean(raw, 'work_in_progress'),
      hasConflicts: readBoolean(raw, 'has_conflicts'),
      sourceBranch,
      targetBranch,
      webUrl: readString(raw, 'web_url'),
      authorName,
      authorUsername,
      isAuthoredByMe,
      needsMyReview: !isAuthoredByMe && state === 'open',
      myReviewDecision: null,
      myReviewDecidedAt: null,
      pipelineStatus: latestPipe ? latestPipe.status : 'none',
      pipelineDurationSec: latestPipe ? latestPipe.durationSec : null,
      pipelineQueuedSec: latestPipe ? latestPipe.queuedSec : null,
      pipelineWebUrl: latestPipe ? latestPipe.webUrl : null,
      pipelineSummary: latestPipe ? latestPipe.summary : null,
      correlationKey: extractCorrelationKey(title, sourceBranch),
      additions: totalAdd,
      deletions: totalDel,
      createdAt: readString(raw, 'created_at'),
      updatedAt: readString(raw, 'updated_at'),
      lastSyncedAt: new Date().toISOString(),
    }

    const commits: CodeReviewCommitDTO[] = []
    if (commitsRes.isSuccess()) {
      for (const rawCommit of commitsRes.success) {
        if (!isJsonRecord(rawCommit)) continue
        const id = readString(rawCommit, 'id')
        const title = readString(rawCommit, 'title')
        if (!id || !title) continue

        let shortId = readString(rawCommit, 'short_id')
        if (!shortId) shortId = id.slice(0, 8)

        let message = readString(rawCommit, 'message')
        if (!message) message = title

        let commitAuthor = 'Desconhecido'
        const parsedAuthor = readString(rawCommit, 'author_name')
        if (parsedAuthor) commitAuthor = parsedAuthor

        commits.push({
          id,
          shortId,
          title,
          message,
          authorName: commitAuthor,
          createdAt: readString(rawCommit, 'created_at'),
        })
      }
    }

    return Either.success({
      item,
      reviewers,
      pipelines,
      activity,
      files,
      commits,
    })
  }
}
