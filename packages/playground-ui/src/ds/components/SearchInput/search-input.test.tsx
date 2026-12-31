// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useLayoutEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SearchInput } from './search-input';
import type { SearchInputProps } from './search-input';

function ControlledSearch({ onClose }: { onClose?: () => void }) {
  const [value, setValue] = useState('');
  return <SearchInput label="Search code" value={value} onValueChange={setValue} onClose={onClose} />;
}

const setPlatform = (value: string) => {
  Object.defineProperty(navigator, 'platform', { value, configurable: true });
};

const originalPlatform = navigator.platform;

beforeEach(() => {
  setPlatform(originalPlatform);
});

afterEach(() => {
  cleanup();
  setPlatform(originalPlatform);
});

// A list page's search: it keeps its own text and reports it debounced.
const renderListSearch = (props: Partial<SearchInputProps> = {}) =>
  render(<SearchInput label="Search agents" onValueChange={vi.fn()} debounceMs={300} shortcut {...props} />);

describe('SearchInput keyboard shortcut', () => {
  it('focuses the search field on Cmd+Shift+F on mac', () => {
    setPlatform('MacIntel');
    renderListSearch();

    fireEvent.keyDown(window, { key: 'f', metaKey: true, shiftKey: true });

    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search agents' }));
  });

  it('focuses the search field on Ctrl+Shift+F off mac', () => {
    setPlatform('Win32');
    renderListSearch();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true, shiftKey: true });

    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search agents' }));
  });

  it('ignores Cmd+F without shift so the browser find bar keeps working', () => {
    setPlatform('MacIntel');
    renderListSearch();

    fireEvent.keyDown(window, { key: 'f', metaKey: true });

    expect(document.activeElement).not.toBe(screen.getByRole('searchbox', { name: 'Search agents' }));
  });

  it('selects the existing value so the next keystroke replaces it', () => {
    setPlatform('MacIntel');
    renderListSearch({ defaultValue: 'agent' });

    fireEvent.keyDown(window, { key: 'f', metaKey: true, shiftKey: true });

    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('agent'.length);
  });

  it('does not react to the shortcut when it is disabled', () => {
    setPlatform('MacIntel');
    renderListSearch({ shortcut: false });

    fireEvent.keyDown(window, { key: 'f', metaKey: true, shiftKey: true });

    expect(document.activeElement).not.toBe(screen.getByRole('searchbox', { name: 'Search agents' }));
  });

  it('leaves the disabled instance alone when two are mounted', () => {
    setPlatform('MacIntel');
    render(
      <>
        <SearchInput label="Search agents" onValueChange={vi.fn()} shortcut />
        <SearchInput label="Search skills" onValueChange={vi.fn()} />
      </>,
    );

    fireEvent.keyDown(window, { key: 'f', metaKey: true, shiftKey: true });

    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Search agents' }));
    expect(document.activeElement).not.toBe(screen.getByRole('searchbox', { name: 'Search skills' }));
  });

  it('still debounces search input', async () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    renderListSearch({ onValueChange: onSearch });

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search agents' }), { target: { value: 'abc' } });
    expect(onSearch).not.toHaveBeenCalled();

    vi.advanceTimersByTime(300);
    expect(onSearch).toHaveBeenCalledWith('abc');
    vi.useRealTimers();
  });
});

describe('SearchInput debounced clearing', () => {
  it('offers no clear button until there is something to clear', () => {
    renderListSearch();

    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
  });

  it('clears the field at once, drops the pending search and keeps focus in the field', () => {
    vi.useFakeTimers();
    const onSearch = vi.fn();
    renderListSearch({ onValueChange: onSearch });
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    vi.advanceTimersByTime(300);

    expect(input.value).toBe('');
    expect(onSearch.mock.calls).toEqual([['']]);
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    vi.useRealTimers();
  });
});

describe('SearchInput clearing', () => {
  it('clears the field and keeps focus in it', () => {
    render(<ControlledSearch />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search code' });

    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
    fireEvent.change(input, { target: { value: 'span' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
  });
});

describe('SearchInput that collapses', () => {
  it('can be closed while empty', () => {
    const onClose = vi.fn();
    render(<ControlledSearch onClose={onClose} />);

    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));

    expect(onClose).toHaveBeenCalledOnce();
  });

  it('clears what was typed when closed', () => {
    render(<ControlledSearch onClose={() => {}} />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search code' });

    fireEvent.change(input, { target: { value: 'span' } });
    fireEvent.click(screen.getByRole('button', { name: 'Close search' }));

    expect(input.value).toBe('');
    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
  });
});

describe('SearchInput collapsible', () => {
  function CollapsibleSearch({ initial = '' }: { initial?: string }) {
    const [value, setValue] = useState(initial);
    return (
      <>
        <SearchInput label="Search cards" collapsible value={value} onValueChange={setValue} />
        <button type="button" onClick={() => setValue('from a view')}>
          Apply view
        </button>
        <button type="button" onClick={() => setValue('')}>
          Clear filters
        </button>
      </>
    );
  }
  const button = () => screen.queryByRole('button', { name: 'Search cards' });
  const field = () => screen.queryByRole<HTMLInputElement>('searchbox', { name: 'Search cards' });
  const openField = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Search cards' }));
    return screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search cards' });
  };

  it('rests as a collapsed button with no reachable field', () => {
    render(<CollapsibleSearch />);

    expect(button()?.getAttribute('aria-expanded')).toBe('false');
    expect(field()).toBeNull();
    expect(screen.getByLabelText('Search cards', { selector: 'input' }).hasAttribute('inert')).toBe(true);
  });

  it('opens into the focused field in place of the button', () => {
    render(<CollapsibleSearch />);

    const input = openField();

    expect(document.activeElement).toBe(input);
    expect(input.hasAttribute('inert')).toBe(false);
    expect(button()).toBeNull();
  });

  it('clears on Escape, then closes on the next one and gives focus back to the button', () => {
    render(<CollapsibleSearch />);
    const input = openField();
    fireEvent.change(input, { target: { value: 'voice' } });

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(document.activeElement).toBe(input);

    fireEvent.keyDown(input, { key: 'Escape' });
    expect(field()).toBeNull();
    expect(document.activeElement).toBe(button());
  });

  it('closes when it loses focus while empty', () => {
    render(<CollapsibleSearch />);
    openField();

    act(() => screen.getByRole('button', { name: 'Apply view' }).focus());

    expect(field()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Apply view' }));
  });

  it('stays open while it holds a query, and after the clear button empties it', () => {
    render(<CollapsibleSearch />);
    const input = openField();
    fireEvent.change(input, { target: { value: 'voice' } });

    act(() => input.blur());
    expect(field()?.value).toBe('voice');

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(field()?.value).toBe('');
    expect(document.activeElement).toBe(input);
  });

  it('starts open on a query, and follows one set or cleared from outside', () => {
    render(<CollapsibleSearch initial="voice" />);
    expect(field()?.value).toBe('voice');

    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(field()).toBeNull();
    expect(button()).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Apply view' }));
    expect(field()?.value).toBe('from a view');
  });

  it('stays open when the window loses focus', () => {
    render(<CollapsibleSearch />);
    const input = openField();

    // The field is blurred but is still the document's active element.
    fireEvent.blur(input);

    expect(field()).toBe(input);
  });

  it('opens on the keyboard shortcut', () => {
    setPlatform('MacIntel');
    render(<SearchInput label="Search cards" collapsible shortcut value="" onValueChange={vi.fn()} />);

    fireEvent.keyDown(window, { key: 'f', metaKey: true, shiftKey: true });

    expect(document.activeElement).toBe(field());
    expect(field()).toBeTruthy();
  });

  it('opens inside a form without submitting it', () => {
    const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
    render(
      <form onSubmit={onSubmit}>
        <SearchInput label="Search cards" collapsible value="" onValueChange={vi.fn()} />
      </form>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Search cards' }));

    expect(screen.getByRole('searchbox', { name: 'Search cards' })).toBe(document.activeElement);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe('SearchInput controlled and debounced', () => {
  function UrlSearch({ initial }: { initial: string }) {
    const [value, setValue] = useState(initial);
    return (
      <>
        <SearchInput label="Search agents" value={value} onValueChange={setValue} debounceMs={300} />
        <button type="button" onClick={() => setValue('from url')}>
          Navigate
        </button>
        <output>{value}</output>
      </>
    );
  }

  it('shows what is typed, then reports it after the pause', () => {
    vi.useFakeTimers();
    render(<UrlSearch initial="" />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'chef' } });
    expect(input.value).toBe('chef');
    expect(screen.getByRole('status').textContent).toBe('');

    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByRole('status').textContent).toBe('chef');
    expect(input.value).toBe('chef');
    vi.useRealTimers();
  });

  it('drops a pending search when the parent resets the value', () => {
    vi.useFakeTimers();
    function Resettable() {
      const [value, setValue] = useState('foo');
      return (
        <>
          <SearchInput label="Search agents" value={value} onValueChange={setValue} debounceMs={300} />
          <button type="button" onClick={() => setValue('')}>
            Reset
          </button>
          <output>{value}</output>
        </>
      );
    }
    render(<Resettable />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'foob' } });
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    act(() => vi.advanceTimersByTime(300));

    expect(input.value).toBe('');
    expect(screen.getByRole('status').textContent).toBe('');
    vi.useRealTimers();
  });

  it('shows an empty field after a search is applied and then reset', () => {
    vi.useFakeTimers();
    function Resettable() {
      const [value, setValue] = useState('');
      return (
        <>
          <SearchInput label="Search agents" value={value} onValueChange={setValue} debounceMs={300} />
          <button type="button" onClick={() => setValue('')}>
            Reset
          </button>
          <output>{value}</output>
        </>
      );
    }
    render(<Resettable />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'chef' } });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByRole('status').textContent).toBe('chef');
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));

    expect(input.value).toBe('');
    vi.useRealTimers();
  });

  it('does not bring back a cancelled draft when the value returns', () => {
    vi.useFakeTimers();
    function Navigable() {
      const [value, setValue] = useState('');
      return (
        <>
          <SearchInput label="Search agents" value={value} onValueChange={setValue} debounceMs={300} />
          <button type="button" onClick={() => setValue('nav')}>
            Navigate
          </button>
          <button type="button" onClick={() => setValue('')}>
            Back
          </button>
        </>
      );
    }
    render(<Navigable />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));
    expect(input.value).toBe('nav');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    act(() => vi.advanceTimersByTime(300));

    expect(input.value).toBe('');
    vi.useRealTimers();
  });

  // Applies the search a moment later, like a URL update through the router.
  function SlowParent() {
    const [value, setValue] = useState('');
    return (
      <>
        <SearchInput
          label="Search agents"
          value={value}
          onValueChange={next => setTimeout(() => setValue(next), 50)}
          debounceMs={300}
        />
        <output>{value}</output>
      </>
    );
  }

  it('keeps showing the typed text while the parent applies the search', () => {
    vi.useFakeTimers();
    render(<SlowParent />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'mast' } });
    act(() => vi.advanceTimersByTime(300));
    expect(input.value).toBe('mast');

    act(() => vi.advanceTimersByTime(50));
    expect(screen.getByRole('status').textContent).toBe('mast');
    expect(input.value).toBe('mast');
    vi.useRealTimers();
  });

  // SlowParent with a Back button. Reports each render it commits: its value and the text in the field.
  function GoesBack({ onCommit }: { onCommit: (value: string, text: string) => void }) {
    const [value, setValue] = useState('');
    const inputRef = useRef<HTMLInputElement>(null);
    useLayoutEffect(() => {
      onCommit(value, inputRef.current?.value ?? '');
    });
    return (
      <>
        <SearchInput
          ref={inputRef}
          label="Search agents"
          value={value}
          onValueChange={next => setTimeout(() => setValue(next), 50)}
          debounceMs={300}
        />
        <output>{value}</output>
        <button type="button" onClick={() => setValue('')}>
          Back
        </button>
      </>
    );
  }

  it('never shows the applied search once the parent goes back to its earlier value', () => {
    vi.useFakeTimers();
    const commits: string[][] = [];
    render(<GoesBack onCommit={(value, text) => commits.push([value, text])} />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'mast' } });
    act(() => vi.advanceTimersByTime(350));
    expect(input.value).toBe('mast');

    commits.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(commits).toEqual([['', '']]);
    vi.useRealTimers();
  });

  it('never shows newer typing once the parent goes back to its earlier value', () => {
    vi.useFakeTimers();
    const commits: string[][] = [];
    render(<GoesBack onCommit={(value, text) => commits.push([value, text])} />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'foo' } });
    act(() => vi.advanceTimersByTime(310));
    fireEvent.change(input, { target: { value: 'foobar' } });
    act(() => vi.advanceTimersByTime(40));
    // `foo` is applied; now `foobar` is sent but not applied yet.
    act(() => vi.advanceTimersByTime(270));
    expect(screen.getByRole('status').textContent).toBe('foo');
    expect(input.value).toBe('foobar');

    commits.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));

    expect(commits).toEqual([['', '']]);
    vi.useRealTimers();
  });

  it('keeps a typed space when the parent trims the search', () => {
    vi.useFakeTimers();
    function TrimmingParent() {
      const [value, setValue] = useState('foo');
      return (
        <>
          <SearchInput
            label="Search agents"
            value={value}
            onValueChange={next => setValue(next.trim())}
            debounceMs={300}
          />
          <output>{value}</output>
        </>
      );
    }
    render(<TrimmingParent />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'foo ' } });
    act(() => vi.advanceTimersByTime(300));
    expect(input.value).toBe('foo ');

    fireEvent.change(input, { target: { value: 'foo b' } });
    act(() => vi.advanceTimersByTime(300));
    expect(screen.getByRole('status').textContent).toBe('foo b');
    expect(input.value).toBe('foo b');
    vi.useRealTimers();
  });

  it('keeps typing that continues while the parent is still applying an earlier search', () => {
    vi.useFakeTimers();
    render(<SlowParent />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'foob' } });
    act(() => vi.advanceTimersByTime(300));
    fireEvent.change(input, { target: { value: 'foobar' } });
    act(() => vi.advanceTimersByTime(50));
    expect(input.value).toBe('foobar');

    act(() => vi.advanceTimersByTime(250));
    expect(input.value).toBe('foobar');

    act(() => vi.advanceTimersByTime(100));
    expect(screen.getByRole('status').textContent).toBe('foobar');
    expect(input.value).toBe('foobar');
    vi.useRealTimers();
  });

  it('follows navigation back to a search it sent before the parent moved elsewhere', () => {
    vi.useFakeTimers();
    function Navigable() {
      const [value, setValue] = useState('');
      return (
        <>
          <SearchInput label="Search agents" value={value} onValueChange={setValue} debounceMs={300} />
          <button type="button" onClick={() => setValue('bar')}>
            To bar
          </button>
          <button type="button" onClick={() => setValue('foo')}>
            To foo
          </button>
          <output>{value}</output>
        </>
      );
    }
    render(<Navigable />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.change(input, { target: { value: 'foo' } });
    act(() => vi.advanceTimersByTime(300));
    fireEvent.click(screen.getByRole('button', { name: 'To bar' }));
    fireEvent.change(input, { target: { value: 'barx' } });
    fireEvent.click(screen.getByRole('button', { name: 'To foo' }));
    act(() => vi.advanceTimersByTime(300));

    expect(input.value).toBe('foo');
    expect(screen.getByRole('status').textContent).toBe('foo');
    vi.useRealTimers();
  });

  it('follows a change the parent makes, such as a URL change', () => {
    render(<UrlSearch initial="chef" />);
    const input = screen.getByRole<HTMLInputElement>('searchbox', { name: 'Search agents' });

    fireEvent.click(screen.getByRole('button', { name: 'Navigate' }));

    expect(input.value).toBe('from url');
  });
});

describe('SearchInput that cannot be edited', () => {
  it.each(['disabled', 'readOnly'] as const)('offers no clear button when %s', prop => {
    render(<SearchInput label="Search agents" defaultValue="chef" onValueChange={vi.fn()} {...{ [prop]: true }} />);

    expect(screen.queryByRole('button', { name: 'Clear search' })).toBeNull();
  });
});

describe('SearchInput action', () => {
  it('keeps the action reachable while the field is empty and after text is typed', () => {
    render(
      <SearchInput
        label="Search threads"
        onValueChange={vi.fn()}
        action={
          <button type="button" aria-label="Filter threads">
            Filter
          </button>
        }
      />,
    );

    expect(screen.getByRole('button', { name: 'Filter threads' })).toBeTruthy();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search threads' }), { target: { value: 'deal' } });
    expect(screen.getByRole('button', { name: 'Filter threads' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear search' })).toBeTruthy();
  });
});
