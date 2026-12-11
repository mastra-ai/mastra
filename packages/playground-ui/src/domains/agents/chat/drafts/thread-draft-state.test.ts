// @vitest-environment node
import 'fake-indexeddb/auto';
import { IDBObjectStore } from 'fake-indexeddb';
import { deleteDB, openDB } from 'idb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearDraftsOnLogout, createThreadDraftState } from './thread-draft-state';
import { readThreadDraft, writeThreadDraft } from './thread-draft-storage';
import type { PendingSend, TabPendingSend } from './thread-draft-storage';

const unmounts: (() => void)[] = [];
function mount(key = 'scope', tab?: TabPendingSend) {
  const state = createThreadDraftState(key, tab);
  const unmount = state.subscribe(() => {});
  unmounts.push(unmount);
  return { state, unmount };
}
const ready = async (state: ReturnType<typeof createThreadDraftState>) => {
  await vi.waitFor(() => expect(state.getSnapshot().status.restoring).toBe(false));
};
const saved = async (state: ReturnType<typeof createThreadDraftState>) => {
  await vi.waitFor(() => expect(state.getSnapshot().status.saving).toBe(false));
};
// A tab that kept `send` for a reload, as a session's first prompt is kept before a draft record can hold it.
function tabHolding(send?: PendingSend) {
  const tab = {
    send,
    read: () => tab.send,
    release: (id: string) => {
      if (tab.send?.id === id) tab.send = undefined;
    },
  };
  return tab;
}
const plan: PendingSend = { id: 'send-1', text: 'Plan the launch' };
// Whether a composer opened on `key` now, as a reload would, finds a send still pending there.
const pendingAfterReload = async (key = 'scope') => {
  const { state, unmount } = mount(key);
  const taken = await state.takePendingSend();
  unmount();
  return taken;
};
afterEach(async () => {
  vi.restoreAllMocks();
  unmounts.splice(0).forEach(unmount => unmount());
  await readThreadDraft('__drain__');
  await deleteDB('mastra-composer-drafts');
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('draft persistence lifecycle', () => {
  describe('when an update leaves the text and attachments unchanged', () => {
    it('does not notify subscribers or schedule a save', async () => {
      const { state } = mount();
      await ready(state);
      state.updateDraft(previous => ({ ...previous, text: 'Same' }));
      await saved(state);
      const listener = vi.fn();
      unmounts.push(state.subscribe(listener));
      const put = vi.spyOn(IDBObjectStore.prototype, 'put');
      // Dictation re-applies the current transcript on every render; a new object with
      // identical content must not re-render the composer or the loop never settles.
      state.updateDraft(previous => ({ ...previous, text: 'Same' }));
      state.updateDraft({ text: 'Same', attachments: state.getSnapshot().draft.attachments });
      expect(listener).not.toHaveBeenCalled();
      expect(state.getSnapshot().status.saving).toBe(false);
      expect(put).not.toHaveBeenCalled();
    });
  });

  describe('when typing pauses', () => {
    it('updates memory immediately and saves after 300ms without edits', async () => {
      const { state } = mount();
      await ready(state);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      state.updateDraft(previous => ({ ...previous, text: 'First' }));
      await vi.advanceTimersByTimeAsync(200);
      state.updateDraft(previous => ({ ...previous, text: 'Latest' }));
      expect(state.getSnapshot().draft.text).toBe('Latest');
      await vi.advanceTimersByTimeAsync(299);
      expect((await readThreadDraft('scope')).text).toBe('');
      await vi.advanceTimersByTimeAsync(1);
      expect((await readThreadDraft('scope')).text).toBe('Latest');
    });
  });

  describe('when typing continues without pausing', () => {
    it('saves once per second instead of postponing indefinitely', async () => {
      const { state } = mount();
      await ready(state);
      const put = vi.spyOn(IDBObjectStore.prototype, 'put');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      for (let index = 0; index < 10; index++) {
        state.updateDraft(previous => ({ ...previous, text: `Edit ${index}` }));
        await vi.advanceTimersByTimeAsync(100);
      }
      expect((await readThreadDraft('scope')).text).toBe('Edit 9');
      expect(put).toHaveBeenCalledTimes(1);
      state.updateDraft(previous => ({ ...previous, text: 'Final' }));
      await vi.advanceTimersByTimeAsync(300);
      expect((await readThreadDraft('scope')).text).toBe('Final');
    });
  });

  describe('when leaving the conversation with a pending draft', () => {
    it('flushes before the replacement controller reads storage', async () => {
      const first = mount();
      await ready(first.state);
      first.state.updateDraft(previous => ({ ...previous, text: 'Last keystroke' }));
      first.unmount();
      const second = mount();
      await ready(second.state);
      expect(second.state.getSnapshot().draft.text).toBe('Last keystroke');
    });

    it('coalesces a burst of text edits into one flushed snapshot', async () => {
      const { state, unmount } = mount();
      await ready(state);
      const put = vi.spyOn(IDBObjectStore.prototype, 'put');
      for (let index = 0; index < 100; index++) {
        state.updateDraft(previous => ({ ...previous, text: `Edit ${index}` }));
      }
      unmount();
      expect((await readThreadDraft('scope')).text).toBe('Edit 99');
      expect(put).toHaveBeenCalledTimes(1);
    });
  });

  describe('when New Chat becomes a saved conversation', () => {
    it('moves the latest draft without recreating the old slot', async () => {
      const { state } = mount('new');
      await ready(state);
      state.updateDraft(previous => ({ ...previous, text: 'Follow-up' }));
      const moving = state.move('created');
      state.updateDraft(previous => ({ ...previous, text: 'Latest follow-up' }));
      await moving;
      await saved(state);
      expect((await readThreadDraft('created')).text).toBe('Latest follow-up');
      expect((await readThreadDraft('new')).text).toBe('');
    });

    it('leaves a fresh New Chat independent of the outgoing handoff', async () => {
      await writeThreadDraft('new', { text: 'Submitted', attachments: [] });
      const first = mount('new');
      await ready(first.state);
      first.state.updateDraft({ text: '', attachments: [] });
      const moving = first.state.move('created');
      const second = mount('new');
      await moving;
      await ready(second.state);
      expect(second.state.getSnapshot().draft.text).toBe('');
      second.state.updateDraft({ text: 'Independent question', attachments: [] });
      await saved(second.state);
      expect((await readThreadDraft('new')).text).toBe('Independent question');
      expect((await readThreadDraft('created')).text).toBe('');
    });
  });

  describe('when edits arrive during restoration', () => {
    it('applies them to the restored text without losing attachments', async () => {
      await writeThreadDraft('scope', {
        text: 'Saved',
        attachments: [
          {
            id: 'file',
            name: 'notes.txt',
            contentType: 'text/plain',
            kind: 'text',
            isUrl: false,
            file: new File(['Original'], 'notes.txt', { type: 'text/plain' }),
          },
        ],
      });
      const { state } = mount();
      state.updateDraft(previous => ({ ...previous, text: previous.text + ' edit' }));
      await ready(state);
      await saved(state);
      const draft = await readThreadDraft('scope');
      expect(draft.text).toBe('Saved edit');
      expect(await draft.attachments[0].file.text()).toBe('Original');
    });
  });

  describe('when the key arrives after typing started', () => {
    const mountWithoutKey = () => {
      const state = createThreadDraftState();
      unmounts.push(state.subscribe(() => {}));
      return state;
    };

    it('reads the saved draft first and saves what was typed after it', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const state = mountWithoutKey();
      state.updateDraft(previous => ({ ...previous, text: 'Typed' }));
      const persisting = state.persistUnder('scope');
      expect(state.getSnapshot().status.restoring).toBe(true);
      state.updateDraft(previous => ({ ...previous, text: `${previous.text} more` }));
      await persisting;
      expect(state.getSnapshot().draft.text).toBe('Saved\n\nTyped more');
      // The merge writes what was held; an edit made during it saves as any edit does.
      await saved(state);
      expect((await readThreadDraft('scope')).text).toBe('Saved\n\nTyped more');
    });

    it('leaves a newer save from another composer alone when nothing was typed', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const other = mount();
      await ready(other.state);
      const state = mountWithoutKey();
      const persisting = state.persistUnder('scope');
      other.state.updateDraft({ text: 'Newer', attachments: [] });
      await saved(other.state);
      await persisting;
      expect((await readThreadDraft('scope')).text).toBe('Newer');
    });

    it('leaves a draft another composer cleared alone when nothing was typed', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const other = mount();
      await ready(other.state);
      const state = mountWithoutKey();
      const persisting = state.persistUnder('scope');
      other.state.updateDraft({ text: '', attachments: [] });
      await persisting;
      await saved(other.state);
      expect((await readThreadDraft('scope')).text).toBe('');
    });

    it('lets a composer reopened on the key during the merge read the held text and keep it on edit', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const state = mountWithoutKey();
      state.updateDraft(previous => ({ ...previous, text: 'Typed' }));
      const persisting = state.persistUnder('scope');
      const reopened = mount();
      await ready(reopened.state);
      reopened.state.updateDraft(previous => ({ ...previous, text: `${previous.text} edit` }));
      reopened.unmount();
      await persisting;
      expect((await readThreadDraft('scope')).text).toBe('Saved\n\nTyped edit');
    });

    it('shows the merged text with the reason when it is too long to save, and writes nothing', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const held = 'a'.repeat(49_995);
      const state = mountWithoutKey();
      state.updateDraft(previous => ({ ...previous, text: held }));
      await state.persistUnder('scope');
      expect(state.getSnapshot()).toEqual({
        draft: { text: `Saved\n\n${held}`, attachments: [] },
        status: { restoring: false, saving: false, error: 'Draft text exceeds 50,000 characters.' },
      });
      expect((await readThreadDraft('scope')).text).toBe('Saved');
    });

    it('keeps a merge storage turned down editable and saves it with the next edit', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const state = mountWithoutKey();
      state.updateDraft(previous => ({ ...previous, text: 'Held' }));
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
        throw new DOMException('Full', 'QuotaExceededError');
      });
      await state.persistUnder('scope');
      expect(state.getSnapshot().draft.text).toBe('Saved\n\nHeld');
      expect(state.getSnapshot().status.error).toBe('Draft could not be saved locally.');
      expect((await readThreadDraft('scope')).text).toBe('Saved');
      state.updateDraft(previous => ({ ...previous, text: `${previous.text} edit` }));
      await saved(state);
      expect((await readThreadDraft('scope')).text).toBe('Saved\n\nHeld edit');
      expect(state.getSnapshot().status.error).toBeUndefined();
    });

    it('saves a merge storage turned down when the composer goes away', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const state = createThreadDraftState();
      const unmount = state.subscribe(() => {});
      state.updateDraft(previous => ({ ...previous, text: 'Held' }));
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
        throw new DOMException('Full', 'QuotaExceededError');
      });
      await state.persistUnder('scope');
      unmount();
      expect((await readThreadDraft('scope')).text).toBe('Saved\n\nHeld');
    });

    it('keeps saving under the first key when another arrives', async () => {
      const { state } = mount();
      await ready(state);
      state.updateDraft(previous => ({ ...previous, text: 'Typed' }));
      await state.persistUnder('other');
      await saved(state);
      expect((await readThreadDraft('scope')).text).toBe('Typed');
      expect((await readThreadDraft('other')).text).toBe('');
    });
  });

  describe('when the saved draft cannot be read', () => {
    it('keeps the text editable and never writes over the record it could not read', async () => {
      await writeThreadDraft('scope', { text: 'Original', attachments: [] });
      const get = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(() => {
        throw new DOMException('Broken', 'UnknownError');
      });
      const { state, unmount } = mount();
      state.updateDraft({ text: 'Given back', attachments: [] });
      await ready(state);
      get.mockRestore();
      state.updateDraft({ text: 'Edited', attachments: [] });
      unmount();
      expect(state.getSnapshot()).toEqual({
        draft: { text: 'Edited', attachments: [] },
        status: { restoring: false, saving: false, error: 'Draft could not be restored locally.' },
      });
      expect((await readThreadDraft('scope')).text).toBe('Original');
    });
  });

  describe('when a pending draft is submitted', () => {
    it('clears it immediately and cancels the old typing timer', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const { state } = mount();
      await ready(state);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      state.updateDraft(previous => ({ ...previous, text: 'New edit' }));
      state.updateDraft(previous => ({ ...previous, text: '' }));
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1000);
      expect((await readThreadDraft('scope')).text).toBe('');
    });
  });

  describe('when the browser hides the page', () => {
    it.each(['visibilitychange', 'pagehide'])('flushes pending text on %s without a prompt', async event => {
      vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'hidden' }));
      vi.stubGlobal('window', new EventTarget());
      const { state } = mount();
      await ready(state);
      state.updateDraft(previous => ({ ...previous, text: 'Before leaving' }));
      (event === 'pagehide' ? window : document).dispatchEvent(new Event(event));
      expect((await readThreadDraft('scope')).text).toBe('Before leaving');
    });
  });

  describe('when this tab signs out', () => {
    it('cancels pending writes before clearing that user’s drafts', async () => {
      const scope = ['http://localhost:4111', '/api', 'user'];
      const key = JSON.stringify([...scope, 'agent', 'new']);
      const { state, unmount } = mount(key);
      await ready(state);
      state.updateDraft(previous => ({ ...previous, text: 'Private edit' }));
      await clearDraftsOnLogout(JSON.stringify(scope));
      unmount();
      expect(state.getSnapshot().draft.text).toBe('');
      expect((await readThreadDraft(key)).text).toBe('');
    });
  });

  describe('when a save fails', () => {
    it('keeps editing usable and retries on the next edit', async () => {
      const { state } = mount();
      await ready(state);
      const put = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => {
        throw new DOMException('Full', 'QuotaExceededError');
      });
      state.updateDraft({ text: 'Still here', attachments: [] });
      await saved(state);
      expect(state.getSnapshot().status.error).toContain('could not be saved');
      expect(state.getSnapshot().draft.text).toBe('Still here');
      put.mockRestore();
      state.updateDraft({ text: 'Next edit', attachments: [] });
      await saved(state);
      expect(state.getSnapshot().status.error).toBeUndefined();
      expect((await readThreadDraft('scope')).text).toBe('Next edit');
    });

    it('restores only the last successful save after remounting', async () => {
      await writeThreadDraft('scope', { text: 'Last saved', attachments: [] });
      const first = mount();
      await ready(first.state);
      first.state.updateDraft({ text: 'x'.repeat(50_001), attachments: [] });
      await saved(first.state);
      expect(first.state.getSnapshot().status.error).toContain('50,000');
      first.unmount();
      const second = mount();
      await ready(second.state);
      expect(second.state.getSnapshot().draft.text).toBe('Last saved');
    });
  });

  describe('when a send may not have landed', () => {
    it('gives it back once before what was typed since, whoever asks', async () => {
      const tab = tabHolding(plan);
      const { state } = mount('scope', tab);
      await ready(state);
      expect(tab.send).toBeUndefined();
      state.updateDraft(previous => ({ ...previous, text: 'Typed' }));
      expect(await state.takePendingSend(plan)).toBe(true);
      expect(state.getSnapshot().draft.text).toBe('Plan the launch\n\nTyped');
      expect(await state.takePendingSend(plan)).toBe(false);
      expect(await state.takePendingSend()).toBe(false);
      expect(await pendingAfterReload()).toBe(false);
      expect((await readThreadDraft('scope')).text).toBe('Plan the launch\n\nTyped');
    });

    it('keeps it through saves of a composer that opened before it, and through a move', async () => {
      const { state: other } = mount();
      await ready(other);
      const { state } = mount('scope', tabHolding(plan));
      await ready(state);
      other.updateDraft({ text: 'Typed elsewhere', attachments: [] });
      await saved(other);
      await other.move('created');
      const reopened = mount('created');
      expect(await reopened.state.takePendingSend()).toBe(true);
      expect(reopened.state.getSnapshot().draft.text).toBe('Plan the launch\n\nTyped elsewhere');
    });

    it('forgets one that landed', async () => {
      const tab = tabHolding(plan);
      const { state } = mount('scope', tab);
      await ready(state);
      await state.dropPendingSend(plan.id);
      expect(await pendingAfterReload()).toBe(false);
      expect(tab.send).toBeUndefined();
    });

    it('saves it with the text on a retry when storage turned the first save down', async () => {
      const { state, unmount } = mount('scope', tabHolding(plan));
      await ready(state);
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
        throw new DOMException('Full', 'QuotaExceededError');
      });
      expect(await state.takePendingSend(plan)).toBe(true);
      expect(state.getSnapshot().status.error).toBe('Draft could not be saved locally.');
      expect(await state.takePendingSend()).toBe(false);
      unmount();
      expect((await readThreadDraft('scope')).text).toBe('Plan the launch');
      expect(await pendingAfterReload()).toBe(false);
    });

    it('lets the tab keep it while there is no key, then saves it once under the key', async () => {
      const tab = tabHolding(plan);
      const state = createThreadDraftState(undefined, tab);
      unmounts.push(state.subscribe(() => {}));
      expect(await state.takePendingSend(plan)).toBe(true);
      expect(await state.takePendingSend()).toBe(false);
      expect(tab.send).toBe(plan);
      await state.persistUnder('scope');
      expect(tab.send).toBeUndefined();
      expect((await readThreadDraft('scope')).text).toBe('Plan the launch');
      expect(await pendingAfterReload()).toBe(false);
    });

    it('moves the tab’s copy into the record when the key arrives', async () => {
      const tab = tabHolding(plan);
      const state = createThreadDraftState(undefined, tab);
      unmounts.push(state.subscribe(() => {}));
      await state.persistUnder('scope');
      expect(tab.send).toBeUndefined();
      expect(await state.takePendingSend(plan)).toBe(true);
      expect(state.getSnapshot().draft.text).toBe('Plan the launch');
    });

    it('lets the tab forget one given back without a key once the composer sent it', async () => {
      const tab = tabHolding(plan);
      const state = createThreadDraftState(undefined, tab);
      unmounts.push(state.subscribe(() => {}));
      expect(await state.takePendingSend()).toBe(true);
      state.updateDraft({ text: '', attachments: [] });
      await state.markDraftSent();
      expect(tab.send).toBeUndefined();
      const reloaded = createThreadDraftState(undefined, tab);
      unmounts.push(reloaded.subscribe(() => {}));
      expect(await reloaded.takePendingSend()).toBe(false);
    });

    it('keeps the one the record holds when the tab holds another', async () => {
      const earlier = mount('scope', tabHolding(plan));
      await ready(earlier.state);
      earlier.unmount();
      const later: PendingSend = { id: 'send-2', text: 'Ship it' };
      const tab = tabHolding(later);
      const { state } = mount('scope', tab);
      await ready(state);
      expect(tab.send).toBe(later);
      expect(await state.takePendingSend()).toBe(true);
      expect(state.getSnapshot().draft.text).toBe('Plan the launch');
    });

    it('forgets one the server holds when another composer recovers it, yet gives back its failed send', async () => {
      const { state: sender } = mount('scope', tabHolding(plan));
      await ready(sender);
      const { state: other } = mount();
      expect(await other.takePendingSend(undefined, send => send.id === plan.id)).toBe(false);
      expect(other.getSnapshot().draft.text).toBe('');
      expect(await pendingAfterReload()).toBe(false);
      expect(await sender.takePendingSend(plan)).toBe(true);
      expect(sender.getSnapshot().draft.text).toBe('Plan the launch');
    });

    it('gives back a failed send storage no longer keeps apart, to a composer someone sees', async () => {
      const { state, unmount } = mount();
      await ready(state);
      state.updateDraft(previous => ({ ...previous, text: 'Typed' }));
      expect(await state.takePendingSend(plan)).toBe(true);
      expect(state.getSnapshot().draft.text).toBe('Plan the launch\n\nTyped');
      unmount();
      expect((await readThreadDraft('scope')).text).toBe('Plan the launch\n\nTyped');
    });

    it('leaves a failed send to the composer that took it once this one is gone', async () => {
      const sender = mount('scope', tabHolding(plan));
      await ready(sender.state);
      sender.unmount();
      const reopened = mount();
      expect(await reopened.state.takePendingSend()).toBe(true);
      reopened.state.updateDraft(previous => ({ ...previous, text: `${previous.text}, Friday` }));
      reopened.unmount();
      expect(await sender.state.takePendingSend(plan)).toBe(false);
      expect((await readThreadDraft('scope')).text).toBe('Plan the launch, Friday');
    });

    it('forgets one that landed with the next save when storage turned the drop down', async () => {
      await writeThreadDraft('scope', { text: 'Saved', attachments: [] });
      const { state, unmount } = mount('scope', tabHolding(plan));
      await ready(state);
      vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementationOnce(() => {
        throw new DOMException('Full', 'QuotaExceededError');
      });
      await state.dropPendingSend(plan.id);
      expect(state.getSnapshot().status.error).toBe('Draft could not be saved locally.');
      state.updateDraft({ text: 'Typed', attachments: [] });
      await saved(state);
      unmount();
      expect(await pendingAfterReload()).toBe(false);
      expect((await readThreadDraft('scope')).text).toBe('Typed');
    });

    it('leaves one too long to save in the tab, so what is typed still saves', async () => {
      const long: PendingSend = { id: 'send-long', text: 'x'.repeat(50_001) };
      const tab = tabHolding(long);
      const state = createThreadDraftState(undefined, tab);
      unmounts.push(state.subscribe(() => {}));
      state.updateDraft({ text: 'Typed', attachments: [] });
      await state.persistUnder('scope');
      expect(state.getSnapshot().status.error).toBeUndefined();
      expect((await readThreadDraft('scope')).text).toBe('Typed');
      state.updateDraft({ text: 'Typed more', attachments: [] });
      await saved(state);
      expect(state.getSnapshot().status.error).toBeUndefined();
      expect((await readThreadDraft('scope')).text).toBe('Typed more');
      expect(tab.send).toBe(long);
    });
  });

  describe('when two tabs edit the same draft', () => {
    it('keeps the last saved snapshot without requiring conflict recovery', async () => {
      const { state: first } = mount('shared');
      await ready(first);
      vi.resetModules();
      const otherTab = await import('./thread-draft-state');
      const second = otherTab.createThreadDraftState('shared');
      unmounts.push(second.subscribe(() => {}));
      await ready(second);
      first.updateDraft({ text: 'First tab', attachments: [] });
      await saved(first);
      second.updateDraft({ text: 'Last tab', attachments: [] });
      await saved(second);
      expect(second.getSnapshot().status.error).toBeUndefined();
      expect((await readThreadDraft('shared')).text).toBe('Last tab');
    });
  });

  describe('when a saved record is unreadable', () => {
    it('starts empty and replaces the record on the next edit', async () => {
      await readThreadDraft('__init__');
      const db = await openDB('mastra-composer-drafts');
      await db.put('drafts', { key: 'broken', text: 42 });
      db.close();
      const { state } = mount('broken');
      await ready(state);
      expect(state.getSnapshot().draft).toEqual({ text: '', attachments: [] });
      expect(state.getSnapshot().status.error).toBeUndefined();
      state.updateDraft({ text: 'New draft', attachments: [] });
      await saved(state);
      expect((await readThreadDraft('broken')).text).toBe('New draft');
    });
  });
});
