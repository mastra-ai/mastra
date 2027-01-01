import { AGENT_IDS } from './agent-ids.js';

// Every text a person reads, from the server, the TUI and the desktop part; text for the model stays
// next to the code that sends it. All bundles and the TUI entry load it, so it imports nothing else.

type Role = keyof typeof AGENT_IDS;

// Status and summary, in both front ends
export const LOADING = 'Loading...';
export const NOT_INSTALLED = 'Memory is not installed for this project. Add @mastra/opencode to its plugins.';
export const STATUS_FAILED = 'Could not load the memory status.';
export const VERSIONS_DIFFER =
  'This window and the server run different versions of the memory plugin. Restart OpenCode after updating it.';
export const OBSERVATIONS_FAILED = 'Could not load the observations.';
export const SETTINGS_FAILED = 'Could not load the settings.';
export const SETTINGS_NOT_INSTALLED =
  "Could not load the settings. Check that @mastra/opencode is in this project's plugins.";
export const MODEL_HINT = `Set agents.${AGENT_IDS.observer}.model and agents.${AGENT_IDS.reflector}.model in opencode.json to change them.`;
export const attachingLabel = (done: number, total: number) => `attaching ${done}/${total}`;
export const MEMORY_OFF = 'memory: off';
export const memoryOff = (reason: string) => `memory: off (${reason})`;
/** Where a UI words its own way to act: a slash command in the TUI, a menu on the desktop. */
export interface OffHints {
  readonly backlog: string;
  readonly detached: string;
  readonly error: string;
  readonly attach: string;
}
export const TUI_HINTS: OffHints = {
  backlog: 'run /memory attach',
  detached: 'detached; run /memory attach',
  error: 'error, see /memory',
  attach: 'Run /memory attach to observe it in batches.',
};
export const DESKTOP_HINTS: OffHints = {
  backlog: 'attach from the menu',
  // The pill has room for one word; the menu says how to attach.
  detached: 'detached',
  error: 'error, see the menu',
  attach: 'Press Attach to observe it in batches.',
};
export const OFF_REASONS = { child: 'subagent', disabled: 'disabled', invalidOptions: 'fix plugin options' } as const;
export const OFF_EXPLANATIONS = {
  child: 'Memory is off for subagent sessions. The parent session keeps the memory.',
  backlog: (attach: string) => `This session had too much history when memory first saw it. ${attach}`,
  detached: (attach: string) => `Memory is detached from this session. ${attach}`,
  disabled: 'Memory is off: the plugin options in opencode.json set enabled to false.',
  invalidOptions: 'Memory is off: the plugin options in opencode.json are invalid. Fix them and save.',
  error: 'Memory is off: the plugin failed. The server log has the details.',
} as const;
export const readingHistory = (done: number, total: number) =>
  `Memory is reading this session's history in batches: ${done} of ${total} done.`;
export const usageOf = (used: string, threshold: string) => `${used} of ${threshold}`;
export const MEMORY_ON = 'Memory is on.';
export const UNDECIDED = "Memory decides whether to turn on at this session's next message.";
export const memoryOn = (messages: string, observations: string) =>
  `${MEMORY_ON} Messages ${messages}, observations ${observations}.`;
export const PHASE_EXPLANATIONS = {
  buffering: 'Observations are being prepared in the background. Requests do not wait.',
  observing: 'The Observer is writing observations. Requests wait until it finishes.',
  reflecting: 'The Reflector is shortening the observations. Requests wait until it finishes.',
  prepared: 'Prepared observations replace older messages when the messages reach the threshold.',
} as const;

// Activity, models and the observations record, in both front ends
export const AGE_NOW = 'now';
export const ACTIVITY_FALLBACK = {
  activation: 'Observations activated',
  observation: 'Messages observed',
  reflection: 'Observations reflected',
  failure: 'Memory failed',
  revert: 'Conversation reverted',
  fork: 'Session forked',
} as const;
export function failureHint(role: Role | undefined): string {
  const setting =
    role !== undefined
      ? `agents.${AGENT_IDS[role]}.model`
      : `agents.${AGENT_IDS.observer}.model or agents.${AGENT_IDS.reflector}.model`;
  return `To use another model, set ${setting} in opencode.json.`;
}
export const NOT_USED_YET = 'not used yet';
export const withReasoning = (name: string, variant: string) => `${name} (reasoning: ${variant})`;
export const recordTokens = (tokens: string) => `${tokens} tokens`;
export const reflectedTimes = (generation: number) => `reflected ${generation}x`;
export const UPDATED_JUST_NOW = 'updated just now';
export const updatedAgo = (age: string) => `updated ${age} ago`;
// Worded as in Mastra Code's `/om` settings.
export const THRESHOLD_TEXTS = {
  messageTokens: {
    title: 'Messages before observation',
    description: 'Unobserved message tokens that start an observation.',
  },
  observationTokens: {
    title: 'Observations before reflection',
    description: 'Observation tokens that start a reflection.',
  },
} as const;
export const wholeNumberHint = (min: number, max: number) =>
  `Enter a whole number of tokens from ${min} to ${max}, or leave it empty for the default.`;
export const ofWindow = (percent: number) => `${percent}% of context window`;

// Titles, actions and the observations view, in both front ends
export const MEMORY = 'Memory';
export const OBSERVATIONS_TITLE = 'Memory observations';
export const NOTHING_OBSERVED = 'Nothing observed yet.';
export const CURRENT_TASK = 'Current task';
export const SUGGESTED_RESPONSE = 'Suggested response';
export const ROLE_TITLES = { observer: 'Observer', reflector: 'Reflector' } as const;
export const CLEAR_TITLE = 'Clear memory?';
export const CLEAR_MESSAGE = 'This deletes the observations of this session. The conversation stays as it is.';
export const CLEAR_CONFIRM = 'Clear';
export const CLEAR_FAILED = 'Could not clear memory';
export const ATTACH_UNAVAILABLE = 'Attaching is not available';
export const ATTACH_FAILED = 'Could not attach memory';
export const SAVE_FAILED = 'Could not save the setting';

// TUI: toasts and the /memory command
export const TUI_LOAD_FAILED = 'Memory could not load in this terminal. See the log.';
export const MEMORY_USAGE = 'Use /memory, /memory view, /memory attach, /memory detach or /memory clear.';
export const DETACHED = 'Memory detached. OpenCode sends this session as it is from now on.';
export const DETACH_FAILED = 'Could not detach memory';
export const DETACH_NOT_MANAGED = 'Memory does not manage this session.';
export const unknownArgument = (input: string) => `Unknown argument "${input}". ${MEMORY_USAGE}`;
export const COMMAND_FAILED = 'The memory command failed';
export const OPEN_SESSION_FIRST = 'Open a session first.';
export const ATTACH_RUNNING = 'Attaching is already running.';
export const ALREADY_ON = 'Memory is already on for this session.';
export const NO_SUBAGENT_MEMORY = 'Subagent sessions do not have their own memory.';
export const ATTACH_STARTED = 'Attaching memory. Progress shows under the prompt.';
export const CLEARED = 'Memory cleared.';
export const OPTIONS_INVALID = 'The plugin options are invalid';
export const memoryIsOff = (sentence: string) => `Memory is off. ${sentence}`;
export const THRESHOLD_PLACEHOLDER = '60000';
export const COMMANDS = {
  settings: {
    title: 'Memory settings',
    description: 'Memory status and thresholds. Also /memory view, attach, detach and clear.',
  },
  view: { title: 'View memory observations' },
  attach: { title: 'Attach memory to this session', description: "Observe this session's earlier history in batches." },
  clear: { title: 'Clear memory of this session' },
} as const;

// TUI: footer, dialogs and key hints
export const MEMORY_LABEL = 'memory';
export const FOOTER_PREFIX = `${MEMORY_LABEL} `;
export const ESC = 'esc';
export const OPEN_SESSION_FOR_MEMORY = 'Open a session to see its memory.';
export const UNAVAILABLE = 'unavailable';
export const THRESHOLDS_HEADING = 'Thresholds';
export const MODELS_HEADING = 'Models';
export const PER_SESSION = 'per session';
export const CHANGED_HERE = 'changed here';
export const FROM_NEXT_MESSAGE = "A change applies from each session's next message.";
export const SETTINGS_COMMANDS = {
  previous: 'Previous setting',
  next: 'Next setting',
  type: 'Type a value',
  smaller: 'Smaller value',
  larger: 'Larger value',
  observations: 'Show observations',
} as const;
export const SCROLL_COMMANDS = {
  up: 'Scroll up',
  down: 'Scroll down',
  pageUp: 'Previous page',
  pageDown: 'Next page',
  top: 'Scroll to top',
  bottom: 'Scroll to bottom',
} as const;
export const KEY_HINTS = {
  change: { key: 'left/right', action: 'change' },
  type: { key: 'enter', action: 'type a value' },
  observations: { key: 'm', action: 'observations' },
  scroll: { key: 'up/down', action: 'scroll' },
} as const;

// Desktop
export const UNKNOWN_ERROR = 'Unknown error';
export const SAVE = 'Save';
export const RECENT_ACTIVITY = 'Recent activity';
export const DESKTOP_ATTACH_STARTED = { title: 'Attaching memory', description: 'Progress shows in the memory pill.' };
export const DESKTOP_CLEARED = 'Memory cleared';
export const MORE_SUMMARY = 'Current task and suggested response';
// For screen readers: the row has no property for its state.
export const MORE_EXPANDED = `${MORE_SUMMARY}, expanded`;
export const MORE_COLLAPSED = `${MORE_SUMMARY}, collapsed`;
const DESKTOP_FAILURES = {
  observer: 'Memory could not write observations.',
  reflector: 'Memory could not shorten its observations.',
  other: 'A memory update failed.',
} as const;
/** Under the session's title. */
export const desktopFailure = (role: Role | undefined) =>
  `${DESKTOP_FAILURES[role ?? 'other']} The session's memory menu has the details.`;
export const OPEN_SESSION = 'Open session';
export const MENU_ACTIONS = { view: 'View', attach: 'Attach', settings: 'Settings', clear: 'Clear' } as const;
export const PAGE_NOT_INSTALLED =
  "Memory is not installed on this computer's server. Add @mastra/opencode to the plugins in opencode.json.";
export const SETTINGS_UNREACHABLE =
  'These settings cannot be changed while a session on another server is in front. Switch to a session on this computer, then open them again.';
export const SETTINGS_PAGE_DESCRIPTION = `These thresholds apply to sessions on this computer's server. ${FROM_NEXT_MESSAGE}`;
export const CHANGED_HERE_LABEL = 'Changed here';
export const DEFAULT_PLACEHOLDER = 'Default';
export const TRY_AGAIN = 'Try again';
export const projectDefault = (percent: number) =>
  `Default: ${percent}% of the model's context window, or the project's plugin option.`;
export const SETTINGS_KEYWORDS = 'observational memory observer reflector threshold tokens';

// Server: activity entries, in the sidebar, the desktop menu and the line above the prompt
export const OPERATION_NAMES = { observer: 'observation', reflector: 'reflection', other: 'memory update' } as const;
export const backgroundFailed = (name: string, error: string) => `Background ${name} failed: ${error}`;
export const operationFailed = (name: string, tokens: string, error: string) => `${name} failed${tokens}: ${error}`;
export const attemptedTokens = (tokens: string) => ` (${tokens} tokens)`;
export const observedText = (messages: string, observations: string) =>
  `${messages} tokens of messages condensed into ${observations} tokens of observations.`;
export const shortenedText = (before: string, after: string) =>
  `Observations shortened from ${before} to ${after} tokens.`;
export const replacedText = (messages: string, observations: string, reason: string) =>
  `${messages} tokens of messages replaced by ${observations} tokens of observations${reason}.`;
export const modelChangedReason = (change: string) => ` (model changed ${change})`;
export const afterIdleReason = (duration: string) => ` (after ${duration} idle)`;
export const attachFailed = (message: string) => `Attach failed: ${message}`;
export const FORK_COPIED = 'Memory was copied from the parent session.';
export const FORK_COPIED_PAST =
  'Memory was copied from the parent session, including observations of messages after the fork point.';
export const forkStartsEmpty = (reason: string) => `Memory starts empty in this fork: ${reason}.`;
export const forkCopyFailed = (message: string) => `copying failed (${message})`;
export const FORK_REFUSALS = {
  lineUp: "its messages could not be matched to the parent session's",
  compacted: "the fork point is older than the parent session's latest compaction",
  pastFork: "the parent session's observations cover messages after the fork point",
  unmatched: 'some messages memory had not observed yet could not be matched to the parent session',
} as const;
export const REVERT_ACTIVITY = 'Conversation reverted. Memory still holds observations of the undone messages.';

// Server: errors and refusals, as a session's last error, a toast or an RPC error
export const TOO_SMALL_MESSAGE = `Memory is off: the context window of this model, the Observer's or the Reflector's is too small. Switch to a model with a larger window, or set one under agents.${AGENT_IDS.observer}.model or agents.${AGENT_IDS.reflector}.model.`;
export const stepFailed = (cause: string) =>
  `Memory could not update before this request, so it used the saved observations. Cause: ${cause} Details are in the server log.`;
export const COMPACTION_FALLBACK =
  'Memory could not catch up before compaction, so OpenCode summarized the conversation itself.';
export const pausedText = (time: string, role: Role, error: string) =>
  `Memory is paused until ${time} because the ${ROLE_TITLES[role]} model failed (${error}). ` +
  `Check that model's provider settings and key; memory tries again after that time.`;
export const cannotAttach = (refused: string) => `Memory cannot attach to this session: ${refused}`;
export const ATTACH_REFUSALS = {
  disabled: 'Memory is off. The plugin options set enabled to false.',
  noWindow: 'No OpenCode window has this session open. Open it and try again.',
  subagent: 'Subagent sessions have no memory.',
  managed: 'Memory already manages this session.',
  unseen: 'Memory has not seen this session yet. Send a message, then attach.',
  running: 'Attaching is already running for this session.',
  tooSmall: "This model's context window is too small for memory. Switch to a model with a larger window.",
} as const;
export const attachModelFailed = (role: Role, error: string) => `The ${ROLE_TITLES[role]} model failed: ${error}`;
export const ATTACH_INCOMPLETE =
  'The Observer returned no observations for part of the history. Run attach again to continue.';
export const runtimeFailed = (message: string) => `Creating the memory runtime failed: ${message}`;
export const databaseFailed = (message: string) => `The memory database could not be opened: ${message}`;
export const helperTitle = (role: Role) => `Observational Memory: ${role}`;
export const MODEL_ERRORS = {
  network: (role: Role) =>
    `The ${role} model call failed because the provider could not be reached or the connection dropped. Check your network and the provider's status.`,
  noSession: (role: Role) => `The ${role} call carried no session id. This is a plugin bug; please report it.`,
  notServed: (role: Role, sessionID: string) =>
    `The ${role} cannot run for session ${sessionID} until OpenCode serves it again. Send a message in the session to retry.`,
  notChosen: (role: Role, reason: string) =>
    `The ${role} model could not be chosen: ${reason} Check agents.${AGENT_IDS[role]}.model in opencode.json.`,
  noHelper: (role: Role, sessionID: string, message: string) =>
    `Could not create the hidden ${role} session for ${sessionID}: ${message}. Memory retries on the next message.`,
  changedByPlugin: (role: Role) =>
    `Another plugin changed the ${role} request before it reached the model, so the reply was discarded. Check plugins that use the generate hook.`,
  timedOut: (role: Role) =>
    `The ${role} model call took longer than 10 minutes and was stopped. If it keeps happening, set a faster model under agents.${AGENT_IDS[role]}.model.`,
  failed: (role: Role, message: string) => `The ${role} model call failed: ${message}`,
  deleted: (role: Role, sessionID: string) => `The ${role} was skipped because session ${sessionID} was deleted.`,
  noUserText: (role: Role) => `The ${role} request had no user text to send. This is a plugin bug; please report it.`,
  noModel: (role: Role) =>
    `No model is available for the ${role}. Set agents.${AGENT_IDS[role]}.model in opencode.json to a model from \`opencode models\`.`,
} as const;

// Server: invalid plugin options, in the off toast and the session's last error
export const OPTIONS_SUBJECT = 'The options';
export const unknownOption = (name: string) => `Unknown option "${name}"`;
export const mustBe = (subject: string, bound: string, value: string) => `${subject} must be ${bound} ${value}`;
export const BOUNDS = { atLeast: 'at least', moreThan: 'more than', atMost: 'at most', lessThan: 'less than' } as const;
export const mustBeType = (subject: string, type: string) => `${subject} must be ${type}`;
export const TYPE_NAMES: Record<string, string> = {
  number: 'a number',
  int: 'a whole number',
  boolean: 'true or false',
  object: 'an object',
  string: 'a string',
  array: 'a list',
};
