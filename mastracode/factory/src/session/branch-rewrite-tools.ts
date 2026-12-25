import { randomUUID } from 'node:crypto';
import { mergeRequestNumberFromBranch } from '@internal/factory-contract';
import type { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { FACTORY_INTERACTIVE_KEY } from '../auth.js';
import { isCheckoutOf, sessionBranchGit } from '../integrations/github/sandbox.js';
import type { BranchRewrite } from '../storage/domains/source-control/base.js';
import { rewriteApprover } from './rewrite-approval.js';
import { branchRewriteGrant } from './self-review-gate.js';
import type { SessionTarget } from './source-control-tools.js';

const sha = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
const proposal = z.strictObject({
  expectedHead: sha.describe('The remote commit returned by source_control_fetch_branch before rebasing.'),
  commit: sha.describe('The full local commit to publish after resolving conflicts.'),
});
const suspension = proposal.extend({
  toolId: z.literal('source_control_rewrite_branch'),
  id: z.string().uuid(),
  repository: z.string(),
  branch: z.string(),
  changeRequestId: z.string(),
  reason: z.string(),
  resumeSchema: z.record(z.string(), z.unknown()).optional(),
});
const resume = z.object({
  action: z.enum(['approved', 'rejected']),
  proposalId: z.string().uuid(),
  feedback: z.string().optional(),
});

export function createBranchRewriteTools(options: {
  requestContext: RequestContext;
  resolve: () => Promise<SessionTarget>;
  checkout: (
    sandbox: unknown,
    target: SessionTarget,
  ) => Promise<{ sandbox: Parameters<typeof isCheckoutOf>[0]; workdir: string }>;
  policy: Pick<Parameters<typeof branchRewriteGrant>[0], 'boards' | 'workItems'>;
  record: (target: SessionTarget, metadata: Record<string, unknown>) => Promise<void>;
}) {
  async function load(candidate: unknown) {
    const target = await options.resolve();
    const { orgId, session, provider, projectRepository, repository } = target;
    const { branch, sessionId } = session;
    if (
      provider.id !== 'gitlab' ||
      !target.ownRepository ||
      session.originSessionId ||
      mergeRequestNumberFromBranch(branch) !== undefined ||
      branch === repository.defaultBranch ||
      session.factoryProjectId !== target.factoryProjectId ||
      projectRepository.repositoryId !== repository.id ||
      target.connectionInstallationId !== repository.installationId ||
      target.context.getState().untrustedCheckout
    ) {
      throw new Error('GitLab branch repair requires the session’s own trusted authoring checkout.');
    }
    const rows = provider.storage.sessionRepositories;
    const row = (await rows.listBySession({ sessionId })).find(
      entry => entry.projectRepositoryId === projectRepository.id,
    );
    if (!row?.changeRequestId || row.branch !== branch)
      throw new Error('No tracked merge request for this session branch.');
    const changeRequestId = row.changeRequestId;
    const ref = { orgId, repositoryId: repository.id };
    const mr = await provider.versionControl.getPullRequest({
      ...(await provider.versionControl.getRepositoryTarget(ref)),
      pullRequestId: changeRequestId,
      actingUserId: target.userId,
    });
    if (
      !mr ||
      mr.id !== changeRequestId ||
      mr.state !== 'open' ||
      mr.merged ||
      mr.headBranch !== branch ||
      mr.headRepositoryExternalId !== repository.externalId
    ) {
      throw new Error('The open GitLab merge request must come from this repository and session branch.');
    }
    const { sandbox, workdir } = await options.checkout(candidate, target);
    const access = await provider.versionControl.getRepositoryAccess(ref);
    if (!(await isCheckoutOf(sandbox, workdir, access.cloneUrl)))
      throw new Error('The checkout does not match the selected repository.');
    const git = sessionBranchGit(sandbox, workdir, branch, mr.baseBranch);
    const identity = {
      repositoryId: repository.id,
      externalId: repository.externalId,
      connectionId: projectRepository.connectionId,
      installationId: repository.installationId,
      cloneUrl: access.cloneUrl,
      baseBranch: mr.baseBranch,
      ownerId: session.userId,
    };
    const saved = row.branchRewrite;
    const change = (expectedId: string | null, next: BranchRewrite | null, bindingId?: string) =>
      rows.changeBranchRewrite({
        id: row.id,
        branch,
        changeRequestId,
        expectedId,
        next,
        ...(bindingId ? { binding: { id: bindingId, orgId, sessionId } } : {}),
      });
    const replace = async (next: BranchRewrite | null, bindingId?: string) => {
      if (!(await change(saved?.id ?? null, next, bindingId)))
        throw new Error('The session or rewrite changed. Review the branch before trying again.');
    };
    return { target, changeRequestId, mr, git, access, identity, saved, replace, change };
  }

  return {
    source_control_fetch_branch: createTool({
      id: 'source_control_fetch_branch',
      description:
        'Fetch the tracked GitLab merge request source and target into origin tracking refs without moving the checkout. Call before a local rebase. Only rebase when rewritePrepared is true. Keep expectedHead. Rebase onto targetHead using Git, resolve conflicts and continue or abort. If includesRemote is false, preserve your commits and reconcile with the rewritten remote first. Use ordinary push when possible.',
      inputSchema: z.strictObject({}),
      execute: async (_input, { workspace }) => {
        const { mr, git, access, identity, replace } = await load(workspace?.sandbox);
        const { expectedHead, targetHead, includesRemote } = await git.fetch(access);
        // A teammate's rewrite must be reconciled locally. Never issue a lease to overwrite unseen work.
        const ready = includesRemote && expectedHead === mr.headSha;
        await replace(ready ? { ...identity, id: randomUUID(), expectedHead, targetHead } : null);
        return {
          branch: mr.headBranch,
          baseBranch: mr.baseBranch,
          expectedHead,
          targetHead,
          includesRemote,
          rewritePrepared: ready,
        };
      },
    }),
    source_control_rewrite_branch: createTool({
      id: 'source_control_rewrite_branch',
      description:
        'Publish a locally rebased GitLab session branch to its existing merge request. Requires explicit phase permission or one-time human approval. Never refresh the original expectedHead to retry a stale push. Fetch, review and reconcile remote changes first.',
      inputSchema: proposal.refine(input => input.expectedHead !== input.commit, 'There is no rewrite to push.'),
      suspendSchema: suspension,
      resumeSchema: resume,
      // The ordinary gate can be automatically approved. Suspend inside execute instead.
      requireApproval: false,
      execute: async ({ expectedHead, commit }, { workspace, agent }) => {
        const { target, mr, changeRequestId, git, access, identity, saved, replace, change } = await load(
          workspace?.sandbox,
        );
        const { session, repository } = target;
        if (
          !saved ||
          saved.expectedHead !== expectedHead ||
          Object.entries(identity).some(([key, value]) => saved[key as keyof typeof identity] !== value)
        ) {
          throw new Error(
            'No matching pre-rebase fetch. Check the original branch and merge request before continuing.',
          );
        }
        if (mr.headSha !== expectedHead)
          throw new Error('The remote branch changed. Fetch and reconcile before trying again.');
        // Keep the original observations for a fresh request after a decline or failed transfer.
        const prepared = { ...identity, expectedHead, targetHead: saved.targetHead, id: randomUUID() };
        const grant = await branchRewriteGrant({
          ...options.policy,
          requestContext: options.requestContext,
          session,
          repository: repository.slug,
          changeRequestId,
        });
        let approver: string | undefined;
        if (agent?.resumeData !== undefined) {
          const answer = resume.parse(agent.resumeData);
          const pending = suspension.safeParse(agent.suspendPayload);
          if (
            grant ||
            !pending.success ||
            pending.data.id !== saved.id ||
            answer.proposalId !== saved.id ||
            saved.pending?.toolCallId !== agent.toolCallId ||
            saved.pending.commit !== commit ||
            pending.data.expectedHead !== expectedHead ||
            pending.data.commit !== commit
          ) {
            throw new Error('This rewrite approval is stale. Review the current checkout.');
          }
          if (answer.action !== 'approved') {
            await replace(prepared);
            throw new Error('The branch rewrite was declined.');
          }
          approver = rewriteApprover(session, agent.toolCallId, saved.id, 'consume');
        } else if (!grant) {
          if (!agent?.suspend || !agent.toolCallId || options.requestContext.get(FACTORY_INTERACTIVE_KEY) !== true) {
            throw new Error('Ask the session owner to request this rewrite interactively.');
          }
          await git.checkCommit(commit, saved.targetHead);
          const id = randomUUID();
          await replace({ ...saved, id, pending: { toolCallId: agent.toolCallId, commit } });
          await agent.suspend({
            toolId: 'source_control_rewrite_branch',
            id,
            // The existing schema form sends this literal with the answer, even after a reload.
            resumeSchema: z.toJSONSchema(resume.extend({ proposalId: z.literal(id) })),
            repository: repository.slug,
            branch: session.branch,
            changeRequestId,
            expectedHead,
            commit,
            reason: `Replace ${repository.slug} branch ${session.branch} (!${changeRequestId}) from ${expectedHead} to ${commit}? This rewrites published history.`,
          });
          return;
        }
        // Consume before the network write. A timeout, duplicate or resumed call cannot retry the push.
        const { upToDate } = await git.push(access, expectedHead, commit, saved.targetHead, () =>
          replace(prepared, grant?.bindingId),
        );
        // The approval is already spent. A cleanup failure cannot undo a confirmed remote update.
        const cleanupWarning = await change(prepared.id, null)
          .then(() => undefined)
          .catch(() => 'Could not clear rewrite preparation. Check the remote before making further changes.');
        const result = {
          branch: session.branch,
          repository: repository.slug,
          changeRequestId,
          commit,
          ...(cleanupWarning && { cleanupWarning }),
        };
        if (upToDate) return { ...result, pushed: false, upToDate };
        await options.record(target, {
          branch: session.branch,
          commit,
          previousHead: expectedHead,
          changeRequestId,
          rewrite: true,
          authorization: grant ? 'phase' : 'approval',
          ...(grant ?? { approver }),
        });
        return { ...result, pushed: true };
      },
    }),
  };
}
