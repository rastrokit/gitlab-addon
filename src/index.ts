import type {
  AddonContext,
  AddonObserverTimelineItem,
  AddonSettingsGroup,
  AddonVaultScope,
  CodeReviewConnectionContext,
  CodeReviewProviderDisposable,
  IAddon,
} from '@rastrokit/sdk'
import { AppError, Either } from '@rastrokit/sdk'

import {
  buildObserverStatusLabel,
  type GitLabPendingTodoSummary,
} from './gitlab-observer'
import { GitLabRestService, normalizeGitLabBaseUrl } from './gitlab-rest'

const PROFILE_ID = 'gitlab-instance'
const PROVIDER_ID = 'rastrokit-gitlab'

const credentialFieldGroups: AddonSettingsGroup[] = [
  {
    id: 'gitlab-credentials',
    label: 'Acesso GitLab (Somente Leitura)',
    fields: [
      {
        id: 'personalAccessToken',
        label: 'Personal Access Token (read_api)',
        type: 'password',
        scope: 'credential',
        required: true,
        placeholder: 'glpat-...',
      },
    ],
  },
]

const configurationFieldGroups: AddonSettingsGroup[] = [
  {
    id: 'gitlab-server',
    label: 'Instância GitLab',
    fields: [
      {
        id: 'apiUrl',
        label: 'URL do GitLab',
        type: 'text',
        scope: 'configuration',
        required: true,
        placeholder: 'https://gitlab.empresa.com.br',
      },
    ],
  },
]

export class GitLabAddon implements IAddon {
  private activeContext: AddonContext | null = null
  private providerDisposable: CodeReviewProviderDisposable | null = null

  async activate(context: AddonContext): Promise<void> {
    this.activeContext = context
    const rest = new GitLabRestService(context.host.http)

    const profiles = context.contributions.connections.registerProfiles([
      {
        connectionProfileId: PROFILE_ID,
        cardinality: 'multi',
        default: true,
        capabilities: ['codeReview', 'observer'],
        allowedAuthProfileIds: [PROFILE_ID],
        defaultAuthProfileId: PROFILE_ID,
      },
    ])
    if (profiles.isFailure()) return

    const schema = context.contributions.connections.registerSchema(
      PROFILE_ID,
      [
        { id: 'access', label: 'Credenciais', groups: credentialFieldGroups },
        {
          id: 'server',
          label: 'Configurações',
          groups: configurationFieldGroups,
        },
      ],
    )
    if (schema.isFailure()) {
      context.contributions.connections.unregisterProfiles()
      return
    }

    const auth = context.contributions.connections.registerAuthenticator({
      method: 'credentials',
      authProfileId: PROFILE_ID,
      supportsRefresh: false,
      supportsRevocation: false,
      authenticate: async (credentials, configuration) => {
        let apiUrl = ''
        if (typeof configuration['apiUrl'] === 'string') {
          apiUrl = configuration['apiUrl']
        }

        let token = ''
        if (typeof credentials['personalAccessToken'] === 'string') {
          token = credentials['personalAccessToken']
        }

        const normalizedUrl = normalizeGitLabBaseUrl(apiUrl)
        if (normalizedUrl.isFailure()) return normalizedUrl.forwardFailure()
        if (!token.trim()) {
          return Either.failure(
            AppError.ValidationError('GITLAB_TOKEN_REQUIRED'),
          )
        }

        const userResult = await rest.getCurrentUser(
          normalizedUrl.success,
          token.trim(),
        )
        if (userResult.isFailure()) return userResult.forwardFailure()

        const user = userResult.success
        const host = new URL(normalizedUrl.success).host

        let avatarUrl: string | undefined = undefined
        if (user.avatarUrl) avatarUrl = user.avatarUrl

        return Either.success({
          kind: 'authorized',
          identity: {
            kind: 'human',
            providerId: PROVIDER_ID,
            tenantId: host,
            providerSubjectId: String(user.id),
            displayName: `${user.name} (${host})`,
            avatarUrl,
          },
          credentials: {
            personalAccessToken: token.trim(),
            apiUrl: normalizedUrl.success,
          },
        })
      },
    })

    if (auth.isFailure()) {
      context.contributions.connections.unregisterProfiles()
      return
    }

    this.providerDisposable = context.contributions.codeReview.registerProvider(
      {
        id: PROVIDER_ID,
        name: 'GitLab',
        connectionProfileId: PROFILE_ID,
        listRepositories: async (connContext, options) => {
          const resolved = await this.readConnectionConfig(
            context,
            connContext,
          )
          if (resolved.isFailure()) return resolved.forwardFailure()

          return rest.listRepositories(
            connContext,
            resolved.success.apiUrl,
            resolved.success.token,
            options?.search,
          )
        },
        listItems: async (connContext, options) => {
          const resolved = await this.readConnectionConfig(
            context,
            connContext,
          )
          if (resolved.isFailure()) return resolved.forwardFailure()

          const userRes = await rest.getCurrentUser(
            resolved.success.apiUrl,
            resolved.success.token,
          )
          if (userRes.isFailure()) return userRes.forwardFailure()

          return rest.listReviewItems(
            connContext,
            resolved.success.apiUrl,
            resolved.success.token,
            userRes.success,
            options?.repoIds,
            options?.includeRecentlyMerged === true,
          )
        },
        getItemDetail: async (connContext, repoId, number) => {
          const resolved = await this.readConnectionConfig(
            context,
            connContext,
          )
          if (resolved.isFailure()) return resolved.forwardFailure()

          const userRes = await rest.getCurrentUser(
            resolved.success.apiUrl,
            resolved.success.token,
          )
          if (userRes.isFailure()) return userRes.forwardFailure()

          return rest.getItemDetail(
            connContext,
            resolved.success.apiUrl,
            resolved.success.token,
            userRes.success,
            repoId,
            number,
          )
        },
      },
    )

    context.contributions.settings.register([], {
        observerSnapshotProvider: async ({ scope }) => {
          if (scope.kind !== 'workspace') {
            return Either.success({
              status: 'idle',
              statusLabel: 'Sem workspace ativo',
              items: [],
            })
          }

          const connsRes = await context.core.connections.list(
            scope.workspaceId,
            { scope: 'own' },
          )
          if (connsRes.isFailure()) return connsRes.forwardFailure()

          const connected = connsRes.success.filter(
            (conn) => conn.status === 'connected',
          )
          if (connected.length === 0) {
            return Either.success({
              status: 'idle',
              statusLabel: 'Nenhuma conta GitLab conectada',
              items: [],
            })
          }

          const perConnection = await Promise.all(
            connected.map(async (conn) => {
              let label = 'GitLab'
              if (conn.identity?.displayName) {
                label = conn.identity.displayName
              }

              const resolved = await this.readConnectionConfig(context, {
                workspaceId: scope.workspaceId,
                connectionInstanceId: conn.connectionInstanceId,
                connectionLabel: label,
                providerId: PROVIDER_ID,
              })
              if (resolved.isFailure()) return []

              const pendingRes = await rest.listObserverPendingTodos(
                resolved.success.apiUrl,
                resolved.success.token,
                label,
              )
              if (pendingRes.isFailure()) return []

              return pendingRes.success
            }),
          )
          const allPending: GitLabPendingTodoSummary[] = perConnection.flat()

          allPending.sort((a, b) => {
            if (a.priority !== b.priority) return a.priority - b.priority
            return b.item.timestamp.localeCompare(a.item.timestamp)
          })

          return Either.success({
            status: 'active',
            statusLabel: buildObserverStatusLabel(connected.length, allPending),
            items: allPending.slice(0, 15).map((entry) => entry.item),
          })
        },
        observerTimelineProvider: async ({ scope, date }) => {
          if (scope.kind !== 'workspace') {
            return Either.success({ items: [] })
          }

          const connsRes = await context.core.connections.list(
            scope.workspaceId,
            { scope: 'own' },
          )
          if (connsRes.isFailure()) return connsRes.forwardFailure()

          const connected = connsRes.success.filter(
            (conn) => conn.status === 'connected',
          )
          const collected: AddonObserverTimelineItem[] = []

          for (const conn of connected) {
            let label = 'GitLab'
            if (conn.identity?.displayName) {
              label = conn.identity.displayName
            }

            const resolved = await this.readConnectionConfig(context, {
              workspaceId: scope.workspaceId,
              connectionInstanceId: conn.connectionInstanceId,
              connectionLabel: label,
              providerId: PROVIDER_ID,
            })
            if (resolved.isFailure()) continue

            const userRes = await rest.getCurrentUser(
              resolved.success.apiUrl,
              resolved.success.token,
            )
            if (userRes.isFailure()) continue

            const eventsRes = await rest.listObserverTimelineItemsForDate(
              resolved.success.apiUrl,
              resolved.success.token,
              userRes.success.id,
              label,
              date,
            )
            if (eventsRes.isSuccess()) {
              collected.push(...eventsRes.success)
            }
          }

          collected.sort((a, b) => a.startedAt.localeCompare(b.startedAt))
          return Either.success({ items: collected })
        },
      },
    )
  }

  async deactivate(): Promise<void> {
    this.providerDisposable?.dispose()
    this.providerDisposable = null

    if (this.activeContext) {
      this.activeContext.contributions.connections.unregisterProfiles()
      this.activeContext.contributions.connections.unregisterAuthenticator(
        PROFILE_ID,
      )
      this.activeContext = null
    }
  }

  private async readConnectionConfig(
    context: AddonContext,
    connContext: CodeReviewConnectionContext,
  ): Promise<
    Either<
      AppError,
      {
        readonly apiUrl: string
        readonly token: string
      }
    >
  > {
    let token = ''
    let apiUrl = ''

    const credResult = await context.core.connections.withCredentials(
      {
        workspaceId: connContext.workspaceId,
        connectionInstanceId: connContext.connectionInstanceId,
      },
      async (credentials) => {
        const rawToken = credentials['personalAccessToken']
        if (typeof rawToken === 'string') {
          token = rawToken.trim()
        }

        const rawCredUrl = credentials['apiUrl']
        if (typeof rawCredUrl === 'string') {
          apiUrl = rawCredUrl.trim()
        }

        return Either.success()
      },
    )
    if (credResult.isFailure()) return credResult.forwardFailure()

    if (!apiUrl) {
      const scope: AddonVaultScope = {
        kind: 'connection',
        workspaceId: connContext.workspaceId,
        connectionInstanceId: connContext.connectionInstanceId,
      }
      const settingsRes = await context.host.vault.getSettings(scope)
      if (settingsRes.isSuccess()) {
        const rawUrl = settingsRes.success.values['apiUrl']
        if (typeof rawUrl === 'string') {
          apiUrl = rawUrl.trim()
        }
      }
    }

    if (!apiUrl || !token) {
      return Either.failure(
        AppError.Unauthorized('GITLAB_CONNECTION_INCOMPLETE'),
      )
    }

    return Either.success({
      apiUrl,
      token,
    })
  }
}

export default GitLabAddon
