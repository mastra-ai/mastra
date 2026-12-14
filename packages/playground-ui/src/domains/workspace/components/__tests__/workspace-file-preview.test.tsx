// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Workspace } from '../workspace';
import type { WorkspaceFile, WorkspaceImageSourceProps } from '../workspace-file-preview';
import { recordRequests } from '@/test/record-requests';

/** Stands in for the host's loader of a workspace image: names the path it is asked for. */
function HostImage({ path, alt }: WorkspaceImageSourceProps) {
  return <img alt={alt} data-path={path} />;
}

/** Previews `file` as the open file, the way the viewer does. */
const renderPreview = (file: WorkspaceFile) =>
  render(
    <Workspace.Root activeFilePath={file.path} onActiveFileChange={vi.fn()}>
      <Workspace.ActiveFileContent>
        <Workspace.FilePreview file={file} workspaceImage={HostImage} />
      </Workspace.ActiveFileContent>
    </Workspace.Root>,
  );

describe('Workspace.ActiveFileContent', () => {
  it('asks for a file until one is open', () => {
    render(
      <Workspace.Root onActiveFileChange={vi.fn()}>
        <Workspace.ActiveFileContent>
          <p>The preview</p>
        </Workspace.ActiveFileContent>
      </Workspace.Root>,
    );

    expect(screen.getByText('Select a file')).toBeTruthy();
    expect(screen.queryByText('The preview')).toBeNull();
  });
});

describe('Workspace.FilePreview', () => {
  describe('when the file is markdown', () => {
    it('renders it, without a request of its own', () => {
      const requests = recordRequests();
      renderPreview({ path: 'README.md', content: '# Hello workspace' });

      expect(screen.getByRole('heading', { name: 'Hello workspace' })).toBeTruthy();
      expect(requests).toEqual([]);
    });

    it('asks the host for the images it links inside the workspace and draws the others as they are', () => {
      renderPreview({
        path: 'docs/guides/images.md',
        content: '![Logo](../../logo.png)\n\n![Badge](https://example.com/badge.svg)\n\n![Notes](./notes.txt)',
      });

      expect(screen.getByRole('img', { name: 'Logo' }).getAttribute('data-path')).toBe('logo.png');
      expect(screen.getByRole('img', { name: 'Badge' }).getAttribute('src')).toBe('https://example.com/badge.svg');
      expect(screen.getByRole('img', { name: 'Notes' }).getAttribute('data-path')).toBeNull();
    });

    it('shows its frontmatter as YAML above the body', async () => {
      renderPreview({ path: 'skills/review/SKILL.md', content: '---\nname: review\n---\n# Review skill' });

      expect(screen.getByRole('heading', { name: 'Review skill' })).toBeTruthy();
      await waitFor(() => expect(screen.getByTestId('workspace-frontmatter').textContent).toContain('name: review'));
    });
  });

  describe('when the file is an image', () => {
    it('draws it from its base64 content', () => {
      renderPreview({ path: 'logo.png', content: 'iVBORw0KGgo=', mimeType: 'image/png' });

      expect(screen.getByRole('img', { name: 'logo.png' }).getAttribute('src')).toBe(
        'data:image/png;base64,iVBORw0KGgo=',
      );
    });
  });

  describe('when the file is binary', () => {
    it('says it cannot be previewed instead of printing its bytes', () => {
      renderPreview({ path: 'sfx/applause.wav', content: 'RIFF\u0000WAVEfmt ' });

      expect(screen.getByText('No preview available')).toBeTruthy();
      expect(document.body.textContent).not.toContain('WAVEfmt');
    });
  });

  describe('when the file is JSON', () => {
    it('offers it formatted and raw', async () => {
      renderPreview({ path: 'cache/digest.json', content: '{"a":1}' });

      await waitFor(() => expect(screen.getByRole('tab', { name: 'Formatted' })).toBeTruthy());
      expect(screen.getByRole('tab', { name: 'Raw' })).toBeTruthy();
    });
  });

  describe('when the file is source code', () => {
    it('highlights it', async () => {
      renderPreview({ path: 'src/index.ts', content: 'const answer = 42;' });

      await waitFor(() => expect(document.querySelector('[class^="syntax-"]')).toBeTruthy(), { timeout: 5000 });
    });
  });
});

describe('Workspace.Image', () => {
  it('draws an image file from its content', () => {
    render(<Workspace.Image file={{ content: 'iVBORw0KGgo=', mimeType: 'image/png' }} alt="Logo" />);

    expect(screen.getByRole('img', { name: 'Logo' }).getAttribute('src')).toBe('data:image/png;base64,iVBORw0KGgo=');
  });

  it('falls back to its text when the file is not an image', () => {
    render(<Workspace.Image file={{ content: 'hello', mimeType: 'text/plain' }} alt="Logo" />);

    expect(screen.queryByRole('img')).toBeNull();
    expect(screen.getByText('Logo')).toBeTruthy();
  });
});

describe('Workspace file states', () => {
  it('says why the file could not be read', () => {
    render(<Workspace.FileError error={new Error('boom')} />);

    expect(screen.getByText('Could not load file.')).toBeTruthy();
  });
});
