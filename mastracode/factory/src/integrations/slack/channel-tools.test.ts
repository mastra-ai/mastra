import { MessageList } from '@mastra/core/agent';
import { AgentControllerChannels, REPLY_TOOL_NAME } from '@mastra/core/channels';
import type { ProcessInputStepArgs } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import { InMemoryStore } from '@mastra/core/storage';
import { describe, expect, it, vi } from 'vitest';

import { ALERT_THREAD_CONTEXT_KEY } from '../alerts/mention.js';
import { ALERT_INTEGRATION_ID } from '../alerts/rules.js';
import { SlackIntegration } from './integration.js';

function ctxWith(boundCard: Record<string, unknown> | null | 'missing' = null, bindingStatus = 'active') {
  const binding = boundCard ? { orgId: 'org-1', workItemId: 'card-1', status: bindingStatus } : null;
  return {
    storage: { channelIdentity: {}, projects: {}, memorySettings: {} },
    runtime: {
      workItems: {
        findRunBindingByThread: async () => null,
        findActiveRunBindingByThread: async () => (binding?.status === 'active' ? binding : null),
        listRunBindingsForSession: async () => (binding ? [binding] : []),
        get: async () => (boundCard === 'missing' ? null : boundCard),
      },
    },
  } as any;
}

/** Runs the channels' input processors on one step, as the agent does, and returns the step's tools. */
async function stepTools(
  channels: AgentControllerChannels,
  requestContext: RequestContext,
  agentTools: Record<string, unknown> = {},
) {
  let tools: Record<string, unknown> = { ...agentTools };
  for (const processor of channels.getInputProcessors()) {
    const result = await processor.processInputStep?.({
      messageList: new MessageList({}),
      requestContext,
      tools,
      state: {},
    } as unknown as ProcessInputStepArgs);
    if (result && 'tools' in result && result.tools) tools = result.tools as Record<string, unknown>;
  }
  return tools;
}

type Execute = { execute: (input: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown> };

/** Tools given to a confined run: only the reply into its own thread. */
const replyOnly = [REPLY_TOOL_NAME];

/**
 * A Factory with Slack attached: real channels reading the session's thread
 * from storage, the way a web prompt or a woken run finds its Slack thread.
 */
async function factoryWithSlack({
  threadMetadata = { channel_platform: 'slack', channel_externalThreadId: 'slack:C1:171.1' } as Record<string, unknown>,
  textDisplay,
  bindChannels = true,
  boundCard = null,
  bindingStatus = 'active',
  streaming,
}: {
  threadMetadata?: Record<string, unknown>;
  textDisplay?: 'show' | 'hidden';
  /** The caller's Slack `streaming` option; Factory streams unless it is `false`. */
  streaming?: false;
  bindChannels?: boolean;
  /** The card the session's active run works on. */
  boundCard?: Record<string, unknown> | null | 'missing';
  /** Whether the session's run binding is still active or was revoked when the run ended. */
  bindingStatus?: 'active' | 'revoked';
} = {}) {
  const storage = new InMemoryStore();
  const memory = await storage.getStore('memory');
  await memory!.saveThread({
    thread: {
      id: 'thread-1',
      resourceId: 'resource-1',
      title: 'session',
      createdAt: new Date(),
      updatedAt: new Date(),
      metadata: threadMetadata,
    },
  });
  const getThreadById = vi.spyOn(memory!, 'getThreadById');

  const post = vi.fn(async () => ({}));
  const adapter = { name: 'slack', startTyping: vi.fn() };
  const slack = new SlackIntegration({
    signingSecret: 'secret',
    adapterOptions: { ...(textDisplay ? { textDisplay } : {}), ...(streaming === false ? { streaming } : {}) },
  });
  // The display options Factory hands to channels, with the test adapter in place of Slack's.
  const { adapter: _real, ...options } = slack.channels(ctxWith(boundCard, bindingStatus)).adapters.slack as Record<
    string,
    unknown
  >;
  const channels = new AgentControllerChannels({
    adapters: { slack: { ...options, adapter, streaming: false } as any },
  });
  channels.__setController({ id: 'mastra-code', getMastra: () => ({ getStorage: () => storage }) } as any);
  (channels as any).chat = { thread: (id: string) => ({ id, adapter, post }), getAdapter: () => adapter };

  if (bindChannels) slack.initialize({ channels: () => channels });

  const requestContext = new RequestContext();
  requestContext.set('user', { organizationId: 'org-1' });
  requestContext.set('controller', {
    threadId: 'thread-1',
    sessionId: 'session-1',
    resourceId: 'resource-1',
    getState: () => ({}),
    workspace: {
      filesystem: {
        stat: vi.fn(async () => ({ type: 'file', size: 4, mimeType: 'application/pdf' })),
        readFile: vi.fn(async () => Buffer.from('data')),
      },
    },
  });
  return { slack, channels, requestContext, post, getThreadById };
}

describe('Slack channel tools', () => {
  it('gives a web prompt on a Slack-linked session attach_file and reply_in_thread, posting into the recorded thread', async () => {
    const { slack, channels, requestContext, post } = await factoryWithSlack();

    const tools = await slack.agentTools({ requestContext });
    expect(Object.keys(tools)).toEqual(expect.arrayContaining(['attach_file', REPLY_TOOL_NAME]));
    // Reply mode keeps the agent's reply tool rather than adding its own.
    const reply = (await stepTools(channels, requestContext, tools))[REPLY_TOOL_NAME];
    expect(reply).toBe(tools[REPLY_TOOL_NAME]);

    await (reply as unknown as Execute).execute({ text: 'Done: tests pass.' }, {});
    expect(post).toHaveBeenCalledWith({ markdown: 'Done: tests pass.' });
    await (tools.attach_file as unknown as Execute).execute({ path: '/workspace/report.pdf' }, {});
    expect(post).toHaveBeenCalledWith(
      expect.objectContaining({ files: [expect.objectContaining({ filename: 'report.pdf' })] }),
    );
  });

  // A streamed reply shows in Slack while the model writes it, so it can't also wait for approval.
  it('posts replies without asking for approval while Slack streams, and asks once streaming is off', async () => {
    // Core's approval check reads this mark on the tool.
    const skipsApproval = (tool: unknown) =>
      (tool as Record<symbol, unknown>)[Symbol.for('mastra.tool.approvalExempt')] === true;
    const streamed = await factoryWithSlack();
    const unstreamed = await factoryWithSlack({ streaming: false });

    const streamedTools = await streamed.slack.agentTools({ requestContext: streamed.requestContext });
    const unstreamedTools = await unstreamed.slack.agentTools({ requestContext: unstreamed.requestContext });

    expect(skipsApproval(streamedTools[REPLY_TOOL_NAME])).toBe(true);
    expect(skipsApproval(unstreamedTools[REPLY_TOOL_NAME])).toBe(false);
  });

  it('reads the thread once to decide, and not at all on a run that came from Slack', async () => {
    const linked = await factoryWithSlack();
    await linked.slack.agentTools({ requestContext: linked.requestContext });
    expect(linked.getThreadById).toHaveBeenCalledTimes(1);

    const fromSlack = await factoryWithSlack();
    fromSlack.requestContext.set('channel', { platform: 'slack', isDM: false });
    const tools = await fromSlack.slack.agentTools({ requestContext: fromSlack.requestContext });
    expect(Object.keys(tools)).toContain('attach_file');
    expect(fromSlack.getThreadById).not.toHaveBeenCalled();
  });

  it('gives a plain web session, a subagent fork, or an unmounted controller no channel tools', async () => {
    const plain = await factoryWithSlack({ threadMetadata: { forkedSubagent: true } });
    await expect(plain.slack.agentTools({ requestContext: plain.requestContext })).resolves.toEqual({});
    expect(await stepTools(plain.channels, plain.requestContext)).not.toHaveProperty(REPLY_TOOL_NAME);

    const unbound = await factoryWithSlack({ bindChannels: false });
    await expect(unbound.slack.agentTools({ requestContext: unbound.requestContext })).resolves.toEqual({});
  });

  it("confines an alert-triage run to replies in the alert's own thread: no reading or posting in other channels", async () => {
    const normal = await factoryWithSlack({ boundCard: { id: 'card-1', externalSource: { integrationId: 'linear' } } });
    expect(Object.keys(await normal.slack.agentTools({ requestContext: normal.requestContext }))).toEqual(
      expect.arrayContaining(['fetchChannelMessages', 'postChannelMessage']),
    );

    const { slack, channels, requestContext, post } = await factoryWithSlack({
      boundCard: { id: 'card-1', externalSource: { integrationId: ALERT_INTEGRATION_ID } },
    });
    const alertTools = await slack.agentTools({ requestContext });
    expect(Object.keys(alertTools)).toEqual(replyOnly);
    // A bound run whose card can't be found can't be told apart from an alert run.
    const unverified = await factoryWithSlack({ boundCard: 'missing' });
    expect(Object.keys(await unverified.slack.agentTools({ requestContext: unverified.requestContext }))).toEqual(
      replyOnly,
    );
    const reply = (await stepTools(channels, requestContext, alertTools))[REPLY_TOOL_NAME];
    expect(reply).toBe(alertTools[REPLY_TOOL_NAME]);
    await (reply as unknown as Execute).execute({ text: 'Diagnosis posted.' }, {});
    expect(post).toHaveBeenCalledWith({ markdown: 'Diagnosis posted.' });
  });

  it("withholds Slack tools from a human's session in an alert's thread, on that turn and later ones", async () => {
    const { slack, requestContext } = await factoryWithSlack();
    const settings = new Map<string, unknown>();
    const controller = requestContext.get('controller') as Record<string, unknown>;
    const withSettings = {
      ...controller,
      getThreadSetting: async (key: string) => settings.get(key),
      setThreadSetting: async ({ key, value }: { key: string; value: unknown }) => void settings.set(key, value),
    };
    requestContext.set('controller', withSettings);
    requestContext.set('channel', { platform: 'slack', isDM: false });
    requestContext.set(ALERT_THREAD_CONTEXT_KEY, true);
    expect(Object.keys(await slack.agentTools({ requestContext }))).toEqual(replyOnly);

    // A later web prompt on the same session carries no Slack marker, but the thread kept it.
    const later = new RequestContext();
    later.set('user', { organizationId: 'org-1' });
    later.set('controller', withSettings);
    expect(Object.keys(await slack.agentTools({ requestContext: later }))).toEqual(replyOnly);

    const ordinary = await factoryWithSlack();
    expect(Object.keys(await ordinary.slack.agentTools({ requestContext: ordinary.requestContext }))).toContain(
      'attach_file',
    );
  });

  it("confines a turn whose alert lookup failed, without keeping the thread an alert's", async () => {
    const { slack, requestContext } = await factoryWithSlack();
    const setThreadSetting = vi.fn(async () => {});
    requestContext.set('controller', {
      ...(requestContext.get('controller') as Record<string, unknown>),
      getThreadSetting: async () => undefined,
      setThreadSetting,
    });
    requestContext.set('channel', { platform: 'slack', isDM: false });
    requestContext.set(ALERT_THREAD_CONTEXT_KEY, 'unknown');
    expect(Object.keys(await slack.agentTools({ requestContext }))).toEqual(replyOnly);
    expect(setThreadSetting).not.toHaveBeenCalled();
  });

  it("still confines an alert thread's turn when its marker can't be saved", async () => {
    const { slack, requestContext } = await factoryWithSlack();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    requestContext.set('controller', {
      ...(requestContext.get('controller') as Record<string, unknown>),
      getThreadSetting: async () => undefined,
      setThreadSetting: async () => {
        throw new Error('db down');
      },
    });
    requestContext.set('channel', { platform: 'slack', isDM: false });
    requestContext.set(ALERT_THREAD_CONTEXT_KEY, true);
    expect(Object.keys(await slack.agentTools({ requestContext }))).toEqual(replyOnly);
    expect(error).toHaveBeenCalled();
    error.mockRestore();
  });

  it('keeps an alert-triage session confined after its run ends and the binding is revoked', async () => {
    const revoked = await factoryWithSlack({
      boundCard: { id: 'card-1', externalSource: { integrationId: ALERT_INTEGRATION_ID } },
      bindingStatus: 'revoked',
    });
    expect(Object.keys(await revoked.slack.agentTools({ requestContext: revoked.requestContext }))).toEqual(replyOnly);

    const ordinary = await factoryWithSlack({
      boundCard: { id: 'card-1', externalSource: { integrationId: 'linear' } },
      bindingStatus: 'revoked',
    });
    expect(Object.keys(await ordinary.slack.agentTools({ requestContext: ordinary.requestContext }))).toEqual(
      expect.arrayContaining(['fetchChannelMessages', 'postChannelMessage']),
    );
  });

  it('leaves out the reply tool when reply text is shown', async () => {
    const { slack, channels, requestContext } = await factoryWithSlack({ textDisplay: 'show' });
    expect(await slack.agentTools({ requestContext })).not.toHaveProperty(REPLY_TOOL_NAME);
    expect(await stepTools(channels, requestContext)).not.toHaveProperty(REPLY_TOOL_NAME);
  });

  it('posts a reply from a server that rebuilt the tools, without the step that offered it', async () => {
    const { slack, requestContext, post } = await factoryWithSlack();
    // Another server runs the tool call: it has the run's controller but none of the step's live state.
    const elsewhere = new RequestContext();
    elsewhere.set('user', { organizationId: 'org-1' });
    elsewhere.set('controller', requestContext.get('controller'));
    const tools = await slack.agentTools({ requestContext: elsewhere });

    await (tools[REPLY_TOOL_NAME] as unknown as Execute).execute({ text: 'Still working on it.' }, {});
    expect(post).toHaveBeenCalledTimes(1);
    expect(post).toHaveBeenCalledWith({ markdown: 'Still working on it.' });
  });

  it('adds only the pull request announcer as its own output processor', async () => {
    const { slack } = await factoryWithSlack();
    expect(slack.processors.output.map(p => p.id)).toEqual(['channel-tool-announcement']);
  });
});
