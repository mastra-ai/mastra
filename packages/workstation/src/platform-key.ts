import type { MastraProject } from '@mastra/platform';
import type { ViewState } from './components/chrome.js';
import { errorState } from './components/chrome.js';
import { TextField } from './components/text-field.js';
import { statusOf } from './conversation.js';

/** Where the organization's Platform API key is kept between runs. */
export interface PlatformKeyStore {
  load(): Promise<string | undefined>;
  /** `undefined` forgets the key. */
  save(apiKey: string | undefined): Promise<void>;
}

/**
 * The organization API key some project services are read with. Knowledge and the workspace proxy
 * (file systems, browser sessions) accept organization API keys and project tokens, but not a
 * person's CLI sign-in. One key serves every screen that needs it, so entering it once is enough.
 */
export class PlatformKey {
  #value?: string;
  #keyed?: { key: string; project: MastraProject };
  #listeners = new Set<() => void>();
  /** Settles once the stored key is known, so nothing is read without it. */
  readonly ready: Promise<void>;

  constructor(
    private readonly base: MastraProject,
    private readonly store?: PlatformKeyStore,
  ) {
    this.ready = (store?.load() ?? Promise.resolve(undefined)).then(
      key => {
        this.#value ||= key || undefined;
      },
      () => undefined,
    );
  }

  get value(): string | undefined {
    return this.#value;
  }

  /** The project reading with the key, or with the sign-in while there is none. */
  get project(): MastraProject {
    const key = this.#value;
    if (!key) return this.base;
    if (this.#keyed?.key !== key) this.#keyed = { key, project: this.base.withAccessToken(key) };
    return this.#keyed.project;
  }

  /** Called whenever the key changes. Returns the unsubscribe. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  set(key: string | undefined) {
    this.#value = key;
    for (const listener of this.#listeners) listener();
    void this.store?.save(key).catch(() => undefined);
  }

  /** A masked field that saves what's entered; empty forgets the key. `done` closes it. */
  editor(done: () => void): { label: string; field: TextField; help: string; action: string } {
    const field = new TextField({
      mask: true,
      placeholder: this.#value ? 'a new key, or empty to forget the saved one' : 'sk_…',
      onSubmit: text => {
        done();
        this.set(text.trim() || undefined);
      },
    });
    return {
      label: 'API key',
      field,
      help: 'Platform organization API key, for services the CLI sign-in cannot read',
      action: 'save',
    };
  }

  /**
   * A refused read of a service that needs the key: the service turning down the sign-in (or a bad
   * key), not an expired session. Any other failure reads as usual.
   */
  failure(error: unknown, what: string): ViewState {
    const state = errorState(error);
    if (statusOf(error) !== 401) return state;
    return this.#value
      ? { kind: 'signed-out', message: `${state.message} · The Platform API key was refused; k replaces it.` }
      : {
          kind: 'setup',
          message: `${what} need a Platform API key: they accept organization API keys, not a CLI sign-in. k enters one (create it under the organization settings on the Platform).`,
        };
  }
}
