// @vitest-environment jsdom
import type { CreateStoredPromptBlockParams, UpdateStoredPromptBlockParams } from '@mastra/client-js';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { PromptBlockEdit, PromptBlockEditLayout } from '..';
import type { PromptBlockEditSource } from '..';
import { TooltipProvider } from '@/ds/components/Tooltip';
import { toast } from '@/utils/toast';

vi.mock('@uiw/react-codemirror', () => import('@/test/mock-code-editor'));
vi.mock('@/utils/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

// Base UI's Dialog synthesizes PointerEvents, which jsdom does not implement.
beforeAll(() => {
  if (window.PointerEvent === undefined) {
    Object.defineProperty(window, 'PointerEvent', { value: window.MouseEvent, configurable: true });
  }
});

beforeEach(() => {
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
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

const renderEditor = (ui: ReactNode) => render(<TooltipProvider>{ui}</TooltipProvider>);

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
  const refetched = (source: PromptBlockEditSource) =>
    rerender(
      <TooltipProvider>
        <EditPage {...props} source={source} />
      </TooltipProvider>,
    );
  return { onSaveDraft, onPublish, refetched };
};

const nameField = () => screen.getByRole<HTMLInputElement>('textbox', { name: /^Name/ });
const descriptionField = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Description' });
const contentField = () => screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Code editor' });
const saveButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Save' });
const publishButton = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Publish' });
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

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft saved'));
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

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Draft saved'));
      await settled(saveButton);
      expect(descriptionField().value).toBe('How we sound now');
      expect(saveButton().disabled).toBe(false);
    });

    it('keeps the edits and says why when the save fails', async () => {
      renderEditPage({ onSaveDraft: () => Promise.reject(new Error('Storage is full')) });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(saveButton());

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to save draft: Storage is full'));
      await settled(saveButton);
      expect(nameField().value).toBe('Voice');
      expect(saveButton().disabled).toBe(false);
    });

    it('asks for the required fields before sending anything', async () => {
      const { onSaveDraft } = renderEditPage();

      fireEvent.change(nameField(), { target: { value: '' } });
      fireEvent.click(saveButton());

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Please fill in all required fields'));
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

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Prompt block published'));
      expect(onPublish).toHaveBeenCalledWith(expect.objectContaining({ name: 'Voice' }));
    });

    it('counts the published edits as saved when the host stays on the page', async () => {
      renderEditPage();

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Prompt block published'));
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

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Prompt block published'));
      await settled(publishButton);
      expect(descriptionField().value).toBe('How we sound now');
      expect(saveButton().disabled).toBe(false);
    });

    it('says why when publishing fails', async () => {
      renderEditPage({ onPublish: () => Promise.reject(new Error('No version found to publish')) });

      fireEvent.change(nameField(), { target: { value: 'Voice' } });
      fireEvent.click(publishButton());

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to publish: No version found to publish'));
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
      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Prompt block published'));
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

      await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Prompt block created successfully'));
      expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ name: 'Greeting', content: 'Say hello.' }));
    });

    it('keeps the form and says why when creating fails', async () => {
      renderCreatePage(() => Promise.reject(new Error('Name taken')));

      fireEvent.change(nameField(), { target: { value: 'Greeting' } });
      fireEvent.change(screen.getByRole('textbox', { name: 'Code editor' }), { target: { value: 'Say hello.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Create prompt block' }));

      await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to create prompt block: Name taken'));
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
    render(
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

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('Version published'));
    expect(onPublish).toHaveBeenCalledOnce();
  });

  it('says why when publishing the version fails', async () => {
    renderNotice({ onPublish: () => Promise.reject(new Error('boom')) });

    fireEvent.click(publishVersion());

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('Failed to publish version: boom'));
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
