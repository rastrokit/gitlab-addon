import type {
  AddonObserverTimelineItem,
  AddonOperationalItem,
  JsonValue,
} from '@rastrokit/sdk'

import { extractCorrelationKey } from './gitlab-correlation'

function isJsonRecord(
  value: JsonValue | undefined,
): value is { [key: string]: JsonValue } {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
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

/** Converts an ISO timestamp into local YYYY-MM-DD so late-night BRT events stay on the user's actual day. */
export function toLocalDateKey(iso: string): string | null {
  const parsed = new Date(iso)
  if (Number.isNaN(parsed.getTime())) return null

  const year = parsed.getFullYear()
  const month = String(parsed.getMonth() + 1).padStart(2, '0')
  const day = String(parsed.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function mapGitLabEventToTimelineItem(
  raw: JsonValue,
  connectionLabel: string,
  targetDateStr: string,
): AddonObserverTimelineItem | null {
  if (!isJsonRecord(raw)) return null

  const createdAt = readString(raw, 'created_at')
  if (!createdAt) return null
  if (toLocalDateKey(createdAt) !== targetDateStr) return null

  const startedMs = Date.parse(createdAt)
  if (Number.isNaN(startedMs)) return null

  const eventId = readNumber(raw, 'id')
  const action = readString(raw, 'action_name').toLowerCase()
  const targetType = readString(raw, 'target_type')
  const targetTitle = readString(raw, 'target_title')
  const targetIid = readNumber(raw, 'target_iid')

  let category = 'gitlab_activity'
  let actionLabel = 'Atividade no GitLab'

  if (action.includes('approv')) {
    category = 'review_approved'
    actionLabel = 'Aprovou MR'
  }
  if (action.includes('comment')) {
    category = 'review_comment'
    actionLabel = 'Comentou em MR'
  }
  if (action === 'opened' && targetType === 'MergeRequest') {
    category = 'mr_opened'
    actionLabel = 'Abriu MR'
  }
  if (action === 'accepted' || action === 'merged') {
    category = 'mr_merged'
    actionLabel = 'Mesclou MR'
  }
  if (action === 'closed' && targetType === 'MergeRequest') {
    category = 'mr_closed'
    actionLabel = 'Fechou MR'
  }
  if (action === 'pushed new') {
    category = 'branch_created'
    actionLabel = 'Criou branch'
  }
  if (action === 'pushed to') {
    category = 'git_push'
    actionLabel = 'Push de commits'
  }
  if (action === 'deleted') {
    category = 'branch_deleted'
    actionLabel = 'Removeu branch'
  }

  let refSuffix = ''
  if (targetIid !== null && targetType === 'MergeRequest') {
    refSuffix = ` !${targetIid}`
  }

  let title = `${actionLabel}${refSuffix}`
  if (targetTitle) {
    title = `${actionLabel}${refSuffix}: ${targetTitle}`
  }

  let branchName = ''
  const pushData = raw['push_data']
  if (isJsonRecord(pushData)) {
    branchName = readString(pushData, 'ref')
    const commitTitle = readString(pushData, 'commit_title')
    const commitCount = readNumber(pushData, 'commit_count')

    if (category === 'git_push' && branchName) {
      let countTag = ''
      if (commitCount !== null && commitCount > 1) {
        countTag = ` (${commitCount} commits)`
      }
      title = `Push em ${branchName}${countTag}`
      if (commitTitle) {
        title = `Push em ${branchName}${countTag}: ${commitTitle}`
      }
    }

    if (category === 'branch_created' && branchName) {
      title = `Criou branch ${branchName}`
      if (commitTitle) title = `Criou branch ${branchName}: ${commitTitle}`
    }

    if (category === 'branch_deleted' && branchName) {
      title = `Removeu branch ${branchName}`
    }
  }

  const durationSeconds = 300
  const endedAt = new Date(startedMs + durationSeconds * 1000).toISOString()

  let itemIdKey = String(startedMs)
  if (eventId !== null) itemIdKey = String(eventId)

  let resolvedTargetType = 'Event'
  if (targetType) resolvedTargetType = targetType

  const correlationKey = extractCorrelationKey(title, branchName)

  return {
    itemId: `gitlab-evt-${itemIdKey}`,
    title,
    subtitle: connectionLabel,
    startedAt: createdAt,
    endedAt,
    durationSeconds,
    availableActions: [],
    metadata: {
      category,
      connectionLabel,
      actionName: action,
      targetType: resolvedTargetType,
      correlationKey,
    },
  }
}

export function mapGitLabDoneTodoToTimelineItem(
  raw: JsonValue,
  connectionLabel: string,
  targetDateStr: string,
): AddonObserverTimelineItem | null {
  if (!isJsonRecord(raw)) return null

  const updatedAt = readString(raw, 'updated_at')
  if (!updatedAt) return null
  if (toLocalDateKey(updatedAt) !== targetDateStr) return null

  const finishedMs = Date.parse(updatedAt)
  if (Number.isNaN(finishedMs)) return null

  const todoId = readNumber(raw, 'id')
  const action = readString(raw, 'action_name').toLowerCase()
  const targetType = readString(raw, 'target_type')
  const body = readString(raw, 'body').trim()
  const targetUrl = readString(raw, 'target_url')

  let category = 'todo_completed'
  let label = 'Concluiu pendência'
  if (action === 'review_requested') {
    category = 'review_completed'
    label = 'Concluiu revisão'
  }
  if (action === 'mentioned' || action === 'directly_addressed') {
    category = 'mention_resolved'
    label = 'Respondeu menção'
  }
  if (action === 'build_failed') {
    category = 'ci_resolved'
    label = 'Resolveu falha de CI'
  }
  if (action === 'unmergeable') {
    category = 'conflict_resolved'
    label = 'Resolveu conflito'
  }

  let title = label
  if (body) {
    title = `${label}: ${body.slice(0, 120)}`
  }

  const durationSeconds = 300
  const startedAt = new Date(finishedMs - durationSeconds * 1000).toISOString()

  let itemIdKey = String(finishedMs)
  if (todoId !== null) itemIdKey = String(todoId)

  let resolvedTargetType = 'Todo'
  if (targetType) resolvedTargetType = targetType

  const correlationKey = extractCorrelationKey(body, '')

  return {
    itemId: `gitlab-todo-${itemIdKey}`,
    title,
    subtitle: connectionLabel,
    startedAt,
    endedAt: updatedAt,
    durationSeconds,
    availableActions: [],
    metadata: {
      category,
      connectionLabel,
      actionName: action,
      targetType: resolvedTargetType,
      targetUrl,
      correlationKey,
    },
  }
}

export interface GitLabPendingTodoSummary {
  readonly item: AddonOperationalItem
  readonly action: string
  readonly priority: number
}

export function mapGitLabPendingTodoToOperationalItem(
  raw: JsonValue,
  connectionLabel: string,
): GitLabPendingTodoSummary | null {
  if (!isJsonRecord(raw)) return null

  const todoId = readNumber(raw, 'id')
  const action = readString(raw, 'action_name').toLowerCase()
  const body = readString(raw, 'body').trim()
  const createdAt = readString(raw, 'created_at')
  const targetUrl = readString(raw, 'target_url')
  const targetType = readString(raw, 'target_type')

  if (todoId === null || !createdAt) return null

  let priority = 5
  let status: AddonOperationalItem['status'] = 'pending'
  let reason = 'Pendência no GitLab'

  if (action === 'build_failed') {
    priority = 1
    status = 'error'
    reason = 'Pipeline falhou'
  }
  if (action === 'unmergeable') {
    priority = 2
    status = 'error'
    reason = 'Conflito de merge'
  }
  if (action === 'review_requested') {
    priority = 3
    status = 'pending'
    reason = 'Revisão solicitada'
  }
  if (action === 'mentioned' || action === 'directly_addressed') {
    priority = 4
    status = 'pending'
    reason = 'Você foi mencionado'
  }
  if (action === 'assigned') {
    priority = 5
    status = 'pending'
    reason = 'Atribuído a você'
  }

  let title = reason
  if (body) {
    title = body.slice(0, 110)
  }

  let resolvedTargetType = 'MergeRequest'
  if (targetType) resolvedTargetType = targetType

  return {
    action,
    priority,
    item: {
      itemId: `gitlab-pending-${todoId}`,
      title,
      subtitle: `${reason} · ${connectionLabel}`,
      status,
      reason,
      timestamp: createdAt,
      data: {
        action,
        targetType: resolvedTargetType,
        targetUrl,
        connectionLabel,
      },
      availableActions: [],
    },
  }
}

export function buildObserverStatusLabel(
  connectedCount: number,
  pendingSummaries: readonly GitLabPendingTodoSummary[],
): string {
  if (connectedCount === 0) return 'Nenhuma conta GitLab conectada'
  if (pendingSummaries.length === 0) {
    return `${connectedCount} conta(s) · Tudo em dia`
  }

  let reviews = 0
  let conflicts = 0
  let ciFailed = 0

  for (const entry of pendingSummaries) {
    if (entry.action === 'review_requested') reviews += 1
    if (entry.action === 'unmergeable') conflicts += 1
    if (entry.action === 'build_failed') ciFailed += 1
  }

  const parts: string[] = []
  if (reviews > 0) parts.push(`${reviews} revisão(ões)`)
  if (conflicts > 0) parts.push(`${conflicts} conflito(s)`)
  if (ciFailed > 0) parts.push(`${ciFailed} CI falhou`)

  if (parts.length === 0) {
    return `${pendingSummaries.length} pendência(s) no GitLab`
  }

  return parts.join(' · ')
}
