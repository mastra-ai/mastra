import { reviewedPullRequest, sourceExternalId } from '../boards/index.js';
import type { Card } from '../storage/domains/work-items/base.js';

/** What a session working a card linked to a change request needs to check it is reviewing the right one. */
export interface ChangeRequestFacts {
  /**
   * Browser-facing deep-link back to this Factory session, the only fact a review body publishes;
   * `null` when no browser-facing UI origin is configured, so nothing hostless is published.
   */
  sessionUrl: string | null;
  /**
   * The change request's author recorded on the card at intake: for GitHub `pullRequest.user.login`,
   * for GitLab the username. A mismatch with the fetched change request means the session is bound
   * to a different one.
   */
  triggeredBy: string | null;
  /** The change request the card's session is bound to. */
  reviewTarget: {
    integrationId: string;
    type: string;
    externalId: string;
    url: string | null;
  } | null;
  /**
   * Repository identity stamped on the card at intake, for checking the target when it has no URL.
   * Compare it with an identity resolved independently of the card; `null` when intake recorded none.
   */
  boundRepository:
    | { provider: 'github'; repositoryId: number }
    | { provider: 'gitlab'; host: string | null; projectId: number }
    | null;
}

/**
 * Normalizes the browser-facing UI origin (the `MASTRACODE_PUBLIC_URL` env var). Blank counts as
 * unset: `mastracode/web/.env.schema` ships `MASTRACODE_PUBLIC_URL=`, the "not configured" state.
 */
export function resolveSessionUiOrigin(raw: string | undefined): string | null {
  return raw?.trim().replace(/\/+$/, '') || null;
}

/** The facts for a card that is a change request or works one; `undefined` for any other card. */
export function changeRequestFacts(
  item: Card,
  session: { uiOrigin: string | null; factoryProjectId: string; sessionId: string; threadId: string },
): ChangeRequestFacts | undefined {
  if (item.externalSource?.type !== 'pull-request' && !reviewedPullRequest(item)) return undefined;
  return {
    sessionUrl: session.uiOrigin === null ? null : factorySessionUrl({ ...session, uiOrigin: session.uiOrigin }),
    triggeredBy: readPullRequestAuthor(item),
    reviewTarget: readReviewTarget(item),
    boundRepository: readBoundRepository(item),
  };
}

/** The browser-facing link to a Factory session's thread. */
export function factorySessionUrl(input: {
  uiOrigin: string;
  factoryProjectId: string;
  sessionId: string;
  threadId: string;
}): string {
  const origin = input.uiOrigin.replace(/\/+$/, '');
  return `${origin}/factories/${encodeURIComponent(input.factoryProjectId)}/workspaces/${encodeURIComponent(input.sessionId)}/threads/${encodeURIComponent(input.threadId)}`;
}

/** The pull request attached to an issue card; a card that is itself a pull request has none. */
function attachedReviewedPullRequest(item: Card) {
  if (item.externalSource?.type === 'pull-request') return null;
  return reviewedPullRequest(item);
}

function readReviewTarget(item: Card): ChangeRequestFacts['reviewTarget'] {
  const attached = attachedReviewedPullRequest(item);
  if (attached) {
    return {
      integrationId: attached.integrationId,
      type: attached.sourceType,
      externalId: sourceExternalId(attached),
      url: attached.url || null,
    };
  }
  const source = item.externalSource;
  if (!source) return null;
  return {
    integrationId: source.integrationId,
    type: source.type,
    externalId: source.externalId,
    url: typeof source.url === 'string' && source.url ? source.url : null,
  };
}

function readBoundRepository(item: Card): ChangeRequestFacts['boundRepository'] {
  const metadata = item.workItem.metadata;
  if (!metadata) return null;
  // Intake stamps repository identity on every PR/MR card: `github/default-rules.ts` writes
  // `githubRepositoryId`, `gitlab/default-rules.ts` writes `gitlabHost` + `gitlabProjectId`.
  if (typeof metadata.githubRepositoryId === 'number') {
    return { provider: 'github', repositoryId: metadata.githubRepositoryId };
  }
  if (typeof metadata.gitlabProjectId === 'number') {
    return {
      provider: 'gitlab',
      host: typeof metadata.gitlabHost === 'string' && metadata.gitlabHost ? metadata.gitlabHost : null,
      projectId: metadata.gitlabProjectId,
    };
  }
  return null;
}

function readPullRequestAuthor(item: Card): string | null {
  // An attached pull request's author is its own; the card's issue author never stands in for it.
  const attached = attachedReviewedPullRequest(item);
  const author = attached ? attached.author : item.workItem.author;
  if (typeof author === 'string' && author.trim()) return author.trim();
  return null;
}

/** The facts as `factory-phase` signal lines. */
export function changeRequestFactsText(facts: ChangeRequestFacts, escape: (value: string) => string): string {
  const target = facts.reviewTarget;
  const repository = facts.boundRepository;
  const lines = [
    `Change request: ${
      target
        ? escape(`${target.integrationId} ${target.type} ${target.externalId}, ${target.url ?? 'no URL recorded'}`)
        : 'not recorded'
    }`,
    `Change request author: ${facts.triggeredBy ? escape(facts.triggeredBy) : 'not recorded'}`,
    `Change request repository: ${
      !repository
        ? 'not recorded'
        : repository.provider === 'github'
          ? `GitHub repository id ${repository.repositoryId}`
          : `GitLab project id ${repository.projectId}${repository.host ? ` on ${escape(repository.host)}` : ''}`
    }`,
    ...(facts.sessionUrl ? [`Factory session link: ${escape(facts.sessionUrl)}`] : []),
  ];
  return `${lines.join('\n')}\n`;
}
