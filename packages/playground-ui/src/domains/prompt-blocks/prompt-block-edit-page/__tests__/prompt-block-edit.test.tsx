// @vitest-environment jsdom
import type { CreateStoredPromptBlockParams, UpdateStoredPromptBlockParams } from '@mastra/client-js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Mock } from 'vitest';

import { PromptBlockEdit, PromptBlockEditLayout } from '../index';
import type { PromptBlockEditSource } from '../index';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { Toaster, toast } from '@/lib/toast';

vi.mock('@uiw/react-codemirror', () => import('@/test/mock-code-editor'));

// Base UI's Dialog synthesizes PointerEvents, which jsdom does not implement.
beforeAll(() => {
  if (window.PointerEvent === undefined) {
    Object.defineProperty(window, 'PointerEvent', { value: window.MouseEvent, configurable: true });
  }
});

afterEach(() => {
  toast.dismiss();
});

const tone: PromptBlockEditSource = {
  name: 'Tone',
  description: 'How we sound',
  content: 'Be warm with {{plan}} customers.',
  // As the variables editor writes it.
  requestContextSchema: { type: 'object', properties: { plan: { type: 'string' } } },
  rules: { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: 'pro' }] },
};

/** A promise the test settles by hand, to act while a callback is still running. */
const deferred = () => {
  let resolve: () => void = () => {};
  let reject: (error: Error) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};

/** What a host puts around the editor: tooltips, and the toasts its actions report through. */
function EditorProviders({ children }: { children: ReactNode }) {
  return (
    <TooltipProvider>
      {children}
      <Toaster />
    </TooltipProvider>
  );
}

const renderEditor = (ui: ReactElement) => render(ui, { wrapper: EditorProviders });

interface EditPageProps {
  source?: PromptBlockEditSource;
  onSaveDraft: (params: UpdateStoredPromptBlockParams) => Promise<void>;
  onPublish: (params: UpdateStoredPromptBlockParams) => Promise<void>;
  hasDraft: boolean;
  disabled: boolean;
}

/** The edit page as a host composes it, with every action's callback in the test's hands. */
function EditPage({ source = tone, onSaveDraft, onPublish, hasDraft, disabled }: EditPageProps) {
  return (
    <PromptBlockEdit source={source}>
      <PromptBlockEditLayout
        sidebar={
          <>
            <PromptBlockEdit.Details />
            <PromptBlockEdit.Variables />
          </>
        }
        actions={
          <PromptBlockEdit.SaveActions
            hasDraft={hasDraft}
            disabled={disabled}
            onSaveDraft={onSaveDraft}
            onPublish={onPublish}
          />
        }
        content={<PromptBlockEdit.Content />}
      />
    </PromptBlockEdit>
  );
}

/** Renders the edit page; `refetched` renders it again with the block as a refetch brings it back. */
const renderEditPage = ({
  onSaveDraft = vi.fn<(params: UpdateStoredPromptBlockParams) => Promise<void>>(async () => {}),
  onPublish = vi.fn<(params: UpdateStoredPromptBlockParams) => Promise<void>>(async () => {}),
  hasDraft = false,
  disabled = false,
}: Partial<Omit<EditPageProps, 'source'>> = {}) => {
  const props = { onSaveDraft, onPublish, hasDraft, disabled };
  const { rerender } = renderEditor(<EditPage {...props} />);
  const refetched = (source: PromptBlockEditSource) => rerender(<EditPage {...props} source={source} />);
  return { onSaveDraft, onPublish, refetched };
};

const nameField = () => screen.getByRole<HTMLInputElement>('textbox', { name: /^Name/ });
const descriptionField = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' });
const contentField = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Code editor' });
const variableNames = () =>
  screen.queryAllByRole<HTMLInputElement>('textbox', { name: 'Field name' }).map(field => field.value);
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
const publishButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Publish' });
const saveDraftSpy = () => vi.fn<(params: UpdateStoredPromptBlockParams) => Promise<void>>(async () => {});
/** Saves the draft and gives back what the host received. */
const savedDraft = async (onSaveDraft: Mock<(params: UpdateStoredPromptBlockParams) => Promise<void>>) => {
  fireEvent.click(saveButton());
  await waitFor(() => expect(onSaveDraft).toHaveBeenCalledTimes(1));
  const [params] = onSaveDraft.mock.calls[0] ?? [];
  if (!params) throw new Error('The draft was saved with nothing');
  return params;
};
/** Waits until the button's action has settled: a busy button is never `disabled`. */
const settled = (button: () => HTMLButtonElement) =>
  waitFor(() => expect(button().getAttribute('aria-busy')).toBeNull());

describe('PromptBlockEdit', () => {
  describe('when it opens a block', () => {
    it('fills the form from it', () => {
      renderEditPage();

      expect(nameField().value).toBe('Tone');
      expect(descriptionField().value).toBe('How we sound');
      expect(contentField().value).toBe('Be warm with {{plan}} customers.');
    });
  });

  describe('when the host refetches the block it opened', () => {
    const newerDraft: PromptBlockEditSource = {
      ...tone,
      name: 'Voice',
      description: 'How we sound in another tab',
      content: 'Be brief with {{plan}} customers.',
    };

    it('shows the newer block, with nothing to save', () => {
      const { refetched } = renderEditPage();

      refetched(newerDraft);

      expect(nameField().value).toBe('Voice');
      expect(descriptionField().value).toBe('How we sound in another tab');
      expect(contentField().value).toBe('Be brief with {{plan}} customers.');
      expect(saveButton().disabled).toBe(true);
    });

    it('keeps what the person changed, and refreshes the rest', () => {
      const { refetched } = renderEditPage();
      fireEvent.change(descriptionField(), { target: { value: 'How I want us to sound' } });

      refetched(newerDraft);

      expect(descriptionField().value).toBe('How I want us to sound');
      expect(nameField().value).toBe('Voice');
      expect(contentField().value).toBe('Be brief with {{plan}} customers.');
      expect(saveButton().disabled).toBe(false);
    });

    const withRegion: PromptBlockEditSource = {
      ...newerDraft,
      requestContextSchema: { type: 'object', properties: { region: { type: 'string' } } },
    };

    it('shows the newer variables, with nothing to save', () => {
      const { refetched } = renderEditPage();

      refetched(withRegion);

      expect(variableNames()).toEqual(['region']);
      expect(saveButton().disabled).toBe(true);
    });

    it('saves only the newer variables when the person then edits them', async () => {
      const onSaveDraft = saveDraftSpy();
      const { refetched } = renderEditPage({ onSaveDraft });

      refetched(withRegion);
      fireEvent.change(screen.getByRole('textbox', { name: 'Field name' }), { target: { value: 'country' } });

      const { requestContextSchema } = await savedDraft(onSaveDraft);
      expect(requestContextSchema).toEqual({ type: 'object', properties: { country: { type: 'string' } } });
    });

    it('takes a newer name after the person saved theirs', async () => {
      const { refetched } = renderEditPage();
      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(saveButton());
      await settled(saveButton);

      refetched({ ...tone, name: 'Brand voice' });

      expect(nameField().value).toBe('Brand voice');
      expect(saveButton().disabled).toBe(true);
    });

    it('takes a newer name after the person published theirs', async () => {
      const { refetched } = renderEditPage();
      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());
      await settled(publishButton);

      refetched({ ...tone, name: 'Brand voice' });

      expect(nameField().value).toBe('Brand voice');
      expect(saveButton().disabled).toBe(true);
    });

    it('keeps the variables the person changed, whole', async () => {
      const onSaveDraft = saveDraftSpy();
      const { refetched } = renderEditPage({ onSaveDraft });
      fireEvent.change(screen.getByRole('textbox', { name: 'Field name' }), { target: { value: 'tier' } });

      refetched(withRegion);

      expect(variableNames()).toEqual(['tier']);
      const { requestContextSchema } = await savedDraft(onSaveDraft);
      expect(requestContextSchema).toEqual({ type: 'object', properties: { tier: { type: 'string' } } });
    });

    it('keeps the display conditions the person changed, whole', async () => {
      const onSaveDraft = saveDraftSpy();
      const { refetched } = renderEditPage({ onSaveDraft });
      fireEvent.click(screen.getByRole('button', { name: /^\d+ rules?$/ }));
      const addRule = screen.getAllByRole('button', { name: 'Add rule' }).at(-1);
      if (!addRule) throw new Error('No Add rule button');
      fireEvent.click(addRule);
      fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

      refetched({
        ...newerDraft,
        rules: { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: 'team' }] },
      });

      const { rules } = await savedDraft(onSaveDraft);
      expect(rules?.conditions).toHaveLength(2);
      expect(rules?.conditions[0]).toEqual({ field: 'plan', operator: 'equals', value: 'pro' });
    });

    it('keeps the variables the person changed after publishing', async () => {
      const onSaveDraft = saveDraftSpy();
      const { refetched } = renderEditPage({ onSaveDraft });
      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());
      await settled(publishButton);
      fireEvent.change(screen.getByRole('textbox', { name: 'Field name' }), { target: { value: 'tier' } });

      refetched(withRegion);

      expect(variableNames()).toEqual(['tier']);
      const { requestContextSchema } = await savedDraft(onSaveDraft);
      expect(requestContextSchema).toEqual({ type: 'object', properties: { tier: { type: 'string' } } });
    });
  });

  describe('saving a draft', () => {
    it('is offered once something changed', () => {
      renderEditPage();
      expect(saveButton().disabled).toBe(true);

      fireEvent.change(nameField(), { target: { value: 'Voice' } });

      expect(saveButton().disabled).toBe(false);
    });

    it('sends the whole block and counts the edits as saved', async () => {
      const { onSaveDraft } = renderEditPage();

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(saveButton());

      expect(await screen.findByText('Draft saved')).not.toBeNull();
      await settled(saveButton);
      expect(onSaveDraft).toHaveBeenCalledWith({
        name: 'Voice',
        description: 'How we sound',
        content: 'Be warm with {{plan}} customers.',
        rules: tone.rules,
        requestContextSchema: tone.requestContextSchema,
      });
      expect(saveButton().disabled).toBe(true);
    });

    it('keeps what was typed during the save as unsaved', async () => {
      const save = deferred();
      renderEditPage({ onSaveDraft: () => save.promise });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(saveButton());
      await waitFor(() => expect(saveButton().getAttribute('aria-busy')).toBe('true'));
      fireEvent.change(descriptionField(), { target: { value: 'How we sound now' } });
      save.resolve();

      expect(await screen.findByText('Draft saved')).not.toBeNull();
      await settled(saveButton);
      expect(descriptionField().value).toBe('How we sound now');
      expect(saveButton().disabled).toBe(false);
    });

    it('keeps the edits and says why when the save fails', async () => {
      renderEditPage({ onSaveDraft: () => Promise.reject(new Error('Storage is full')) });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(saveButton());

      expect(await screen.findByText('Failed to save draft: Storage is full')).not.toBeNull();
      await settled(saveButton);
      expect(nameField().value).toBe('Voice');
      expect(saveButton().disabled).toBe(false);
    });

    it('asks for the required fields before sending anything', async () => {
      const { onSaveDraft } = renderEditPage();

      fireEvent.change(nameField(), { target: { value: '' } });
      fireEvent.click(saveButton());

      expect(await screen.findByText('Please fill in all required fields')).not.toBeNull();
      expect(await screen.findByText('Name is required')).not.toBeNull();
      expect(onSaveDraft).not.toHaveBeenCalled();
    });
  });

  describe('publishing', () => {
    it('is offered for a draft nobody published yet, even with nothing changed', () => {
      renderEditPage({ hasDraft: true });

      expect(publishButton().disabled).toBe(false);
    });

    it('sends the edits to publish', async () => {
      const { onPublish } = renderEditPage();

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());

      expect(await screen.findByText('Prompt block published')).not.toBeNull();
      expect(onPublish).toHaveBeenCalledWith(expect.objectContaining({ name: 'Voice' }));
    });

    it('counts the published edits as saved when the host stays on the page', async () => {
      renderEditPage();

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());

      expect(await screen.findByText('Prompt block published')).not.toBeNull();
      await settled(publishButton);
      expect(saveButton().disabled).toBe(true);
      expect(publishButton().disabled).toBe(true);
    });

    it('keeps what was typed during the publish as unsaved', async () => {
      const publish = deferred();
      renderEditPage({ onPublish: () => publish.promise });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());
      await waitFor(() => expect(publishButton().getAttribute('aria-busy')).toBe('true'));
      fireEvent.change(descriptionField(), { target: { value: 'How we sound now' } });
      publish.resolve();

      expect(await screen.findByText('Prompt block published')).not.toBeNull();
      await settled(publishButton);
      expect(descriptionField().value).toBe('How we sound now');
      expect(saveButton().disabled).toBe(false);
    });

    it('says why when publishing fails', async () => {
      renderEditPage({ onPublish: () => Promise.reject(new Error('No version found to publish')) });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());

      expect(await screen.findByText('Failed to publish: No version found to publish')).not.toBeNull();
      await settled(publishButton);
      expect(publishButton().disabled).toBe(false);
    });

    it('holds off a save until the publish lands', async () => {
      const publish = deferred();
      renderEditPage({ onPublish: () => publish.promise });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());

      await waitFor(() => expect(saveButton().disabled).toBe(true));
      publish.resolve();
      expect(await screen.findByText('Prompt block published')).not.toBeNull();
    });
  });

  describe('while the host is writing the block elsewhere', () => {
    it('holds off saving and publishing', () => {
      renderEditPage({ hasDraft: true, disabled: true });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });

      expect(saveButton().disabled).toBe(true);
      expect(publishButton().disabled).toBe(true);
    });
  });

  describe('when the host opens another block', () => {
    it('starts the display conditions undo history afresh', () => {
      const editor = (key: string, plan: string) => (
        <TooltipProvider>
          <PromptBlockEdit
            key={key}
            source={{
              ...tone,
              rules: { operator: 'AND', conditions: [{ field: 'plan', operator: 'equals', value: plan }] },
            }}
          >
            <PromptBlockEdit.Content />
          </PromptBlockEdit>
        </TooltipProvider>
      );
      const { rerender } = render(editor('a', 'pro'));
      fireEvent.click(screen.getByRole('button', { name: /^\d+ rules?$/ }));
      const addRule = screen.getAllByRole('button', { name: 'Add rule' }).at(-1);
      if (!addRule) throw new Error('No Add rule button');
      fireEvent.click(addRule);
      expect(screen.getByRole('button', { name: 'Undo' }).getAttribute('aria-disabled')).toBeNull();

      // Hosts key the editor by block and version, so another one starts over.
      rerender(editor('b', 'team'));
      fireEvent.click(screen.getByRole('button', { name: /^\d+ rules?$/ }));

      expect(screen.getByRole('button', { name: 'Undo' }).getAttribute('aria-disabled')).toBe('true');
    });
  });

  describe('creating a block', () => {
    const renderCreatePage = (onCreate: (params: CreateStoredPromptBlockParams) => Promise<void>) =>
      renderEditor(
        <PromptBlockEdit>
          <PromptBlockEditLayout
            sidebar={<PromptBlockEdit.Details />}
            actions={<PromptBlockEdit.CreateAction onCreate={onCreate} />}
            content={<PromptBlockEdit.Content />}
          />
        </PromptBlockEdit>,
      );

    it('sends the form', async () => {
      const onCreate = vi.fn<(params: CreateStoredPromptBlockParams) => Promise<void>>(async () => {});
      renderCreatePage(onCreate);

      fireEvent.change(nameField(), { target: { value: 'Greeting' } });
      fireEvent.change(screen.getByRole('textbox', { name: 'Code editor' }), { target: { value: 'Say hello.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create prompt block' }));

      expect(await screen.findByText('Prompt block created successfully')).not.toBeNull();
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Greeting', content: 'Say hello.' }));
    });

    it('keeps the form and says why when creating fails', async () => {
      renderCreatePage(() => Promise.reject(new Error('Name taken')));

      fireEvent.change(nameField(), { target: { value: 'Greeting' } });
      fireEvent.change(screen.getByRole('textbox', { name: 'Code editor' }), { target: { value: 'Say hello.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create prompt block' }));

      expect(await screen.findByText('Failed to create prompt block: Name taken')).not.toBeNull();
      expect(nameField().value).toBe('Greeting');
    });
  });
});

describe('PromptBlockEdit.PreviousVersionNotice', () => {
  const renderNotice = ({
    onPublish = vi.fn<() => Promise<void>>(async () => {}),
    onViewLatest = vi.fn<() => void>(),
    published = false,
    disabled = false,
  }: {
    onPublish?: () => Promise<void>;
    onViewLatest?: () => void;
    published?: boolean;
    disabled?: boolean;
  } = {}) => {
    renderEditor(
      <PromptBlockEdit.PreviousVersionNotice
        published={published}
        disabled={disabled}
        onPublish={onPublish}
        onViewLatest={onViewLatest}
      />,
    );
    return { onPublish, onViewLatest };
  };
  const publishVersion = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Publish this version' });

  it('says the version is a previous one', () => {
    renderNotice();

    expect(screen.getByText('This is a previous version')).not.toBeNull();
  });

  it('goes back to the latest version', () => {
    const { onViewLatest } = renderNotice();

    fireEvent.click(screen.getByRole('button', { name: 'View latest version' }));

    expect(onViewLatest).toHaveBeenCalledOnce();
  });

  it('publishes the version', async () => {
    const { onPublish } = renderNotice();

    fireEvent.click(publishVersion());

    expect(await screen.findByText('Version published')).not.toBeNull();
    expect(onPublish).toHaveBeenCalledOnce();
  });

  it('says why when publishing the version fails', async () => {
    renderNotice({ onPublish: () => Promise.reject(new Error('boom')) });

    fireEvent.click(publishVersion());

    expect(await screen.findByText('Failed to publish version: boom')).not.toBeNull();
  });

  it('does not offer to publish the published version', () => {
    renderNotice({ published: true });

    expect(publishVersion().disabled).toBe(true);
  });

  it('holds off publishing while the host is writing the block elsewhere', () => {
    renderNotice({ disabled: true });

    expect(publishVersion().disabled).toBe(true);
  });
});
