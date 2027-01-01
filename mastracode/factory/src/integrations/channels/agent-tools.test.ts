import { describe, expect, it } from 'vitest';

import { factoryReplyInstructions } from './agent-tools.js';

describe('factoryReplyInstructions', () => {
  it('tells a run with the reply tool that pull request links are posted for it', () => {
    expect(factoryReplyInstructions({ canReply: true }).join('\n')).toContain("so don't post that link yourself");
    expect(factoryReplyInstructions({ canReply: false }).join('\n')).not.toContain("so don't post that link yourself");
  });

  it('limits the posted-for-you rule to pull requests the run opens, so it links ones a card or side session opened', () => {
    const text = factoryReplyInstructions({ canReply: true }).join('\n');
    expect(text).toContain('When you open a pull request yourself, its link is posted to this thread for you');
    expect(text).toContain('A pull request a work item or side session opened is not posted here: link it');
    expect(text).not.toContain("so don't post the link yourself");
  });

  it('tells every channel run how to link GitHub, Linear and Factory references', () => {
    for (const canReply of [true, false]) {
      const text = factoryReplyInstructions({ canReply }).join('\n');
      expect(text).toContain('the repositories listed in your environment');
      expect(text).toContain('workspace URL pattern in the `linear_get_issue` tool description');
      expect(text).toContain('the `url` the Factory tools return');
    }
  });
});
