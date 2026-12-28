// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest';

import { glideComposerStatus } from './composer-line-motion';

afterEach(() => {
  vi.useRealTimers();
  document.body.replaceChildren();
});

// jsdom has no Web Animations; like a browser, this one settles `finished` a task before it fires the event.
class TaskAnimation extends EventTarget {
  #settled = Promise.withResolvers<void>();
  finished = this.#settled.promise;

  constructor() {
    super();
    this.finished.catch(() => {});
  }

  finish() {
    this.#settled.resolve();
    setTimeout(() => this.dispatchEvent(new Event('finish')));
  }

  cancel() {
    this.#settled.reject(new DOMException('Cancelled', 'AbortError'));
    setTimeout(() => this.dispatchEvent(new Event('cancel')));
  }
}

function footer() {
  const status = document.createElement('div');
  status.style.opacity = '1';
  status.getBoundingClientRect = () => DOMRect.fromRect({ height: status.style.opacity === '0' ? 0 : 28 });
  Object.defineProperty(status, 'animate', { value: () => new TaskAnimation() });
  document.body.append(status);
  return status;
}

describe('Composer status glide', () => {
  it('keeps the row clipped when a glide is interrupted, until the newer glide ends', async () => {
    vi.useFakeTimers();
    const status = footer();

    const closing = glideComposerStatus(status, () => (status.style.opacity = '0'), []);
    glideComposerStatus(status, () => (status.style.opacity = '1'), closing);
    await vi.runAllTimersAsync();

    expect(status.style.overflow).toBe('hidden');
  });

  it('has dropped the held style by the time a caller waiting on the glide measures again (#34080)', async () => {
    const status = footer();

    const [closing] = glideComposerStatus(status, () => (status.style.opacity = '0'), []);
    expect(status.style.overflow).toBe('hidden');
    const measured = closing.finished.then(() => status.style.overflow);
    closing.finish();

    expect(await measured).toBe('');
  });
});
