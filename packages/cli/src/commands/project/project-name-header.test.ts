import { describe, expect, it } from 'vitest';
import { projectNameHeader } from './project-name-header.js';

describe('projectNameHeader', () => {
  it('sends a printable ASCII name as is', () => {
    expect(projectNameHeader('my-app')).toBe('my-app');
    expect(projectNameHeader('My App (v2)')).toBe('My App (v2)');
  });

  it("leaves out a name a header can't carry, or one that could split headers", () => {
    expect(() => new Headers({ 'x-project-name': '应用' })).toThrow();
    for (const name of ['应用', 'Café', 'a\r\nx-other: 1', 'tab\there', '', undefined]) {
      expect(projectNameHeader(name)).toBeUndefined();
    }
  });

  it('only returns values Node accepts as a header', () => {
    for (const name of ['my-app', '应用', 'Café', 'a\r\nb']) {
      const value = projectNameHeader(name);
      expect(() => new Headers(value ? { 'x-project-name': value } : {})).not.toThrow();
    }
  });
});
