const TICKET_KEY_PATTERN = /\b([A-Z]{2,10}-\d{1,8})\b/i
const TITLE_HASH_PATTERN = /#(\d{2,8})\b/
const BRANCH_NUM_PATTERN = /(?:^|[\s([/#-])#?(\d{3,8})(?:$|[\s)\]/,.:_-])/

const GENERATED_OR_LOCKFILE_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)package-lock\.json$/i,
  /(?:^|\/)yarn\.lock$/i,
  /(?:^|\/)pnpm-lock\.yaml$/i,
  /(?:^|\/)composer\.lock$/i,
  /(?:^|\/)Gemfile\.lock$/i,
  /(?:^|\/)Cargo\.lock$/i,
  /(?:^|\/)poetry\.lock$/i,
  /\.min\.(?:js|css)$/i,
  /\.map$/i,
  /\.snap$/i,
  /\.generated\.[a-z]+$/i,
]

export function extractCorrelationKey(
  title: string,
  sourceBranch: string,
): string | null {
  const titleKey = TICKET_KEY_PATTERN.exec(title)
  if (titleKey && titleKey[1]) {
    return titleKey[1].toUpperCase()
  }

  const titleHash = TITLE_HASH_PATTERN.exec(title)
  if (titleHash && titleHash[1]) {
    return `#${titleHash[1]}`
  }

  const branchKey = TICKET_KEY_PATTERN.exec(sourceBranch)
  if (branchKey && branchKey[1]) {
    return branchKey[1].toUpperCase()
  }

  const branchNum = BRANCH_NUM_PATTERN.exec(sourceBranch)
  if (branchNum && branchNum[1]) {
    return `#${branchNum[1]}`
  }

  return null
}

export function isGeneratedOrLockfilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/')
  return GENERATED_OR_LOCKFILE_PATTERNS.some((pattern) =>
    pattern.test(normalized),
  )
}

export function countDiffLines(diff: string): {
  readonly additions: number
  readonly deletions: number
} {
  let additions = 0
  let deletions = 0

  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) additions += 1
    if (line.startsWith('-')) deletions += 1
  }

  return { additions, deletions }
}
