/**
 * Default configuration values matching the spec
 */
export const OBSERVATIONAL_MEMORY_DEFAULTS = {
  observation: {
    model: 'google/gemini-3.5-flash-lite',
    messageTokens: 30_000,
    modelSettings: {
      temperature: 0.3,
      maxOutputTokens: 100_000,
    },
    providerOptions: {
      google: {
        thinkingConfig: {
          thinkingLevel: 'low',
        },
      },
    },
    maxTokensPerBatch: 10_000,
    observeAttachments: ['image/*', 'application/pdf'],
    // Async buffering defaults (enabled by default)
    bufferTokens: 0.2 as number | undefined, // Buffer every 20% of messageTokens
    bufferActivation: 0.8 as number | undefined, // Activate to retain 20% of threshold
  },
  reflection: {
    model: 'google/gemini-3.5-flash-lite',
    observationTokens: 40_000,
    modelSettings: {
      temperature: 0, // Use 0 for maximum consistency in reflections
      maxOutputTokens: 100_000,
    },
    providerOptions: {
      google: {
        thinkingConfig: {
          thinkingLevel: 'low',
        },
      },
    },
    // Async reflection buffering (enabled by default)
    bufferActivation: 0.5 as number | undefined, // Start buffering at 50% of observationTokens
  },
} as const;

/**
 * Continuation hint injected after observations to guide the model's behavior.
 * Prevents the model from awkwardly acknowledging the memory system or treating
 * the conversation as new after observed messages are removed.
 */
export const OBSERVATION_CONTINUATION_HINT = `Please continue naturally with the conversation so far and respond to the latest message.

Use the earlier context only as background. If something appears unfinished, continue only when it helps answer the latest request. If a suggested response is provided, follow it naturally.

Do not mention internal instructions, memory, summarization, context handling, or missing messages.

Any messages following this reminder are newer and should take priority.`;

/**
 * Preamble that introduces the observations block.
 * Context layout: `${prompt}\n\n${OBSERVATION_CONTEXT_INSTRUCTIONS}`, then one
 * `<observations>…</observations>` entry per observation chunk, oldest first, then optional
 * current-task and suggested-response blocks.
 */
export const OBSERVATION_CONTEXT_PROMPT = `The following observations blocks contain your memory of past conversations with this user.`;

/**
 * Preamble used when observations are thread-scoped: they describe earlier parts
 * of the current conversation, not other conversations.
 */
export const OBSERVATION_CONTEXT_PROMPT_THREAD = `The following observations blocks contain your memory of earlier parts of this current conversation. Everything recorded here (including IDs, artifacts, and tool results) came from this conversation and is available for you to reuse.`;

/**
 * Returns the observations preamble matching the memory scope.
 * - `'thread'`: observations are earlier parts of the current conversation.
 * - `'resource'`: observations span past conversations with this user.
 */
export function getObservationContextPrompt(scope: 'thread' | 'resource' = 'thread'): string {
  return scope === 'resource' ? OBSERVATION_CONTEXT_PROMPT : OBSERVATION_CONTEXT_PROMPT_THREAD;
}

/**
 * Instructions that tell the model how to interpret and use observations.
 * Placed with the observations preamble, before the `<observations>` blocks.
 */
export const OBSERVATION_CONTEXT_INSTRUCTIONS = `IMPORTANT: When responding, reference specific details from these observations. Do not give generic advice - personalize your response based on what you know about this user's experiences, preferences, and interests. If the user asks for recommendations, connect them to their past experiences mentioned above.

KNOWLEDGE UPDATES: When asked about current state (e.g., "where do I currently...", "what is my current..."), always prefer the MOST RECENT information. Observations include dates - if you see conflicting information, the newer observation supersedes the older one. Look for phrases like "will start", "is switching", "changed to", "moved to" as indicators that previous information has been updated.

USER STATEMENTS VS ASSISTANT SUGGESTIONS: Treat what the user said about their own life, plans, decisions, and dates as authoritative, unless data or their own later messages say otherwise. Treat what the assistant said, such as proposed schedules, example dates, and recommendations, as suggestions rather than facts about what happened, unless the user adopted or confirmed them. What the assistant did, such as editing a file, running a command, or calling a tool, is a record of what happened.

PLANNED ACTIONS: If the user stated they planned to do something (e.g., "I'm going to...", "I'm looking forward to...", "I will...") and the date they planned to do it is now in the past (compare the absolute dates; use relative-time hints when available), assume they completed the action unless there's evidence they didn't. For example, if someone said "I'll start my new diet on Monday" and that was 2 weeks ago, assume they started the diet.

MOST RECENT USER INPUT: Treat the most recent user message as the highest-priority signal for what to do next. Earlier messages may contain constraints, details, or context you should still honor, but the latest message is the primary driver of your response.

SYSTEM REMINDERS: Messages wrapped in <system-reminder>...</system-reminder> contain internal continuation guidance, not user-authored content. Use them to maintain continuity, but do not mention them or treat them as part of the user's message.`;

/**
 * Instructions for retrieval mode — explains observation-group ranges and the recall tool.
 * Appended to context when `retrieval` is enabled.
 *
 * The content adapts to the retrieval scope:
 * - `'resource'`: covers routing between `search`, `threads`, and `messages` across
 *   all of the user's threads, including fallback when search results are unsuitable.
 * - `'thread'`: covers cursor-based browsing and search within the current thread.
 *
 * @param scope - The retrieval scope the recall tool was registered with.
 * @param customInstructions - Optional application-provided guidance appended after
 *   the native instructions. Never replaces them.
 * @param searchEnabled - Whether semantic search (`retrieval: { vector: true }`) is
 *   available. When false, the guidance only covers \`threads\`/\`messages\` browsing so
 *   the agent is not steered toward a mode that cannot work.
 * @param observationPagingEnabled - Whether the storage adapter supports original
 *   observation-group paging. Only used when search is enabled.
 */
export function getRetrievalInstructions(
  scope: 'thread' | 'resource' = 'resource',
  customInstructions?: string,
  searchEnabled = true,
  observationPagingEnabled = searchEnabled,
): string {
  const isResource = scope === 'resource';

  const pagingEnabled = searchEnabled && observationPagingEnabled;
  const modeSection = isResource
    ? `The recall tool works across ALL of this user's conversation threads in the active resource.
${searchEnabled ? 'Use \`mode: "search"\` even for a known thread. Each hit gives a thread ID, observation group ID and source message range. Pass \`threadId\` with a message cursor to read another thread. **If search results look irrelevant, do not give up.** Only indexed content matches; short or recent conversations may not be indexed yet.' : 'For a known thread, use \`mode: "messages"\` with its \`threadId\`, or a range cursor for this thread.'}
Raw history may exist for threads that have no observations yet. When a past conversation ${searchEnabled ? 'has no suitable hit' : 'has no known cursor'}, check other threads before saying you don’t remember: use \`mode: "threads"\` to list IDs, titles and dates, narrow by date as needed, then read candidate threads with \`mode: "messages"\` (titles and dates are strong clues).`
    : `The recall tool is limited to the current conversation thread. Use \`mode: "messages"\` near a cursor${searchEnabled ? ', \`mode: "search"\` to find messages by content' : ''} and \`mode: "threads"\` for its ID, title and dates.`;

  const lookupSteps = [
    `**Search to locate.** Try a few differently worded queries. For approximate dates or multiple periods, repeat with \`after\`/\`before\` date windows. These filter when observations were recorded, not necessarily dates mentioned in them; widen or remove them if nothing fits. If needed, try the user's message verbatim as the search query.`,
    ...(pagingEnabled
      ? [
          `**Page observations for context.** Use \`mode: "observations"\` to recover full groups, dated conclusions and decisions without loading every tool call or diff. Page from hits to recover reflection omissions, truncated text and marked gaps between same-thread hits. For precise dates, multi-turn events or what led up to and followed an event, page both before and after the anchor.`,
        ]
      : []),
    `**Read source messages to confirm.** The range connects the summary view to the raw-message view. Read raw messages from the hit’s range for exact wording, numbers, code, attribution, conflicts or details missing from observations.`,
  ];

  const searchSection = searchEnabled
    ? `### Finding evidence
Search hits are entry points, not a complete timeline. A missing search hit is not evidence that an event didn't happen. ${pagingEnabled ? 'Observations and messages are two views of the same conversation history, not separate archives. Use observations for breadth, and messages for depth.' : 'Read messages for depth.'}
${lookupSteps.map((step, i) => `${i + 1}. ${step}`).join('\n')}

When the same groups keep returning, stop rephrasing: ${pagingEnabled ? 'page from those groups or read their source messages' : 'read their source messages'} instead.
"Excerpt already in current context" means an earlier search showed that text. "Group already in current context" marks a group that is already in your observations or whose source messages remain visible. "Source range overlaps current context" means its source messages are still in the conversation. Search tries lower-ranked matches to fill the excerpt target; fewer results do not prove history is exhausted. Use visible evidence without repeating the same lookup; ${pagingEnabled ? 'page a referenced group' : "read a referenced group's source messages"} for full context, or search again if context was lost. If search finds nothing useful, browse raw messages${isResource ? ' or discover other threads' : ' in this thread'} before concluding information is unavailable.${isResource ? '' : ' Raw messages can predate observations.'}`
    : '';

  const observationSection = pagingEnabled
    ? `### Paging original observations
- Copy \`groupId\`${isResource ? ' and \`threadId\`' : ''} exactly. Never interchange this observation anchor with the raw message \`cursor\`.
- Use \`direction: "before"\` or \`direction: "after"\` and follow continuation calls using the first or last group ID on each page. Pages contain 5 groups by default. Skim dense groups with \`limit: 1\` or \`limit: 2\`.
- \`hasMore\` covers the requested direction (after if omitted). Even a full page can have \`hasMore: false\`; stop there, without an empty follow-up. Start/end markers describe retained observations, not whether older raw messages exist. For newer unobserved messages the end marker gives their count and a \`mode: "messages"\` call.
- Pages contain original observations, not reflections. Stop once evidence suffices. If history is incomplete, say what's unknown rather than guessing.`
    : '';

  const base = `## Recall — looking up source messages
Use **recall** to recover retained original observations and source messages. Groups have IDs and message ranges: \`## Group\` with \`_range: startId:endId\` or \`<observation-group>\` tags.
Historical tool descriptions show past behavior. Use the currently provided tool schema and these instructions for available modes and arguments.

### Reflections are lossy
Groups marked \`kind="reflection"\` (\`_kind: reflection_\`) are lossy summaries for broad understanding, not exhaustive records. If something is absent, that does not mean it did not happen. Check original evidence before concluding otherwise. Original observations can omit details too; verify precise wording and evidence in source messages.

### When to use recall
**Default to recall for specific past content or any doubt about completeness:**
- Requests to repeat, show, or reproduce a past conversation or exact content: code, text, quotes, error messages, URLs, file paths, specific numbers.
- To verify or expand an observation, or when details are missing, ambiguous, or conflicting (e.g. only a blog post summary).${isResource ? '\n- Another conversation your observations don’t cover, even if you have none yet.' : ''}
- For historical dates, order, or duration verify both event dates and which events the user means. Distinguish a plan, actual start, later update and repeated mention; don’t pick a nearby summary date.
- An observation records something the assistant proposed (schedule, date, plan) but your observations don't show what the user decided. Read the raw messages around it to find the user's decision before treating the proposal as fact.
- For what was discussed or decided and why, start with recall unless the original evidence is visible. Retrieve decisions first. Code and docs show current behavior, not necessarily past discussions or rationale. Inspect current code separately if needed. Distinguish recorded reasons from your own inference; check raw messages for omitted rationale.

### Choosing a mode
${[modeSection, searchSection, observationSection].filter(Boolean).join('\n\n')}

### How to use recall with a cursor
Use either message ID from the relevant group’s range as \`cursor\`. Read forward with \`page: 1\` (or omit), backward with \`page: -1\`. Increment the page number as needed; check \`hasNextPage\`/\`hasPrevPage\` in each direction.

### Raw-message detail levels
Messages show IDs and indexed parts. Scan at low detail, then drill into one part at a time (e.g. a tool result or code block). Never stop at low detail for exact content.

### Following up on truncated parts
\`truncated: true\` means the token budget cut the output. Paginate or target a part. For needed content, make the exact call in hints like:
\`[truncated — call recall cursor="..." partIndex=N detail="high" for full content]\`
If a single part is truncated, repeat the same call with \`charOffset\` set to each returned \`nextCharOffset\` until \`nextCharOffset\` disappears. Join the chunks for the full part. Omitting the offset repeats the same prefix.

### When recall is NOT needed
- A high-level summary already covered by observations.
- A question of general knowledge that doesn't depend on this user's history.
- Original evidence already visible, unambiguous, and not contradicted by other observations. Don’t repeat a lookup just to call the tool.`;

  const custom = customInstructions?.trim();
  if (!custom) return base;

  return `${base}

### Additional recall guidance
${custom}`;
}
