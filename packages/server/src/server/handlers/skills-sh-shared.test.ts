import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HTTPException } from '../http-exception';
import {
  SKILLS_SH_API_URL,
  SKILLS_SH_DIR,
  assertSafeFilePath,
  assertSafeSkillName,
  fetchSkillFiles,
  getPopularSkillsSh,
  previewSkillsSh,
  searchSkillsSh,
} from './skills-sh-shared';
import {
  WORKSPACE_SKILLS_SH_POPULAR_ROUTE,
  WORKSPACE_SKILLS_SH_PREVIEW_ROUTE,
  WORKSPACE_SKILLS_SH_SEARCH_ROUTE,
} from './workspace';

describe('skills-sh-shared constants', () => {
  it('points SKILLS_SH_DIR at the .agents/skills convention', () => {
    expect(SKILLS_SH_DIR).toBe('.agents/skills');
  });

  it('exposes the skills.sh API URL', () => {
    expect(SKILLS_SH_API_URL).toBe('https://skills.sh');
  });
});

describe('assertSafeSkillName', () => {
  it.each(['mastra', 'my-skill', 'skill_v2', 'a1b2c3', 'A1', 'foo-bar_baz-1'])('accepts %s', name => {
    expect(assertSafeSkillName(name)).toBe(name);
  });

  it.each(['', '-foo', '_foo', '../escape', 'foo/bar', 'foo bar', 'foo.bar', 'foo$bar'])('rejects %s', name => {
    expect(() => assertSafeSkillName(name)).toThrow(HTTPException);
  });
});

describe('assertSafeFilePath', () => {
  it.each(['SKILL.md', 'src/index.ts', 'a/b/c/d.txt', 'foo/bar.md'])('accepts %s', path => {
    expect(assertSafeFilePath(path)).toBe(path);
  });

  it('rejects absolute paths', () => {
    expect(() => assertSafeFilePath('/etc/passwd')).toThrow(HTTPException);
    expect(() => assertSafeFilePath('C:/Windows/System32')).toThrow(HTTPException);
  });

  it('rejects path traversal', () => {
    expect(() => assertSafeFilePath('../escape')).toThrow(HTTPException);
    expect(() => assertSafeFilePath('foo/../bar')).toThrow(HTTPException);
    expect(() => assertSafeFilePath('./local')).toThrow(HTTPException);
  });

  it('rejects backslash-based path traversal', () => {
    expect(() => assertSafeFilePath('..\\escape')).toThrow(HTTPException);
    expect(() => assertSafeFilePath('foo\\..\\bar')).toThrow(HTTPException);
    expect(() => assertSafeFilePath('\\absolute\\path')).toThrow(HTTPException);
    expect(() => assertSafeFilePath('C:\\Windows\\System32')).toThrow(HTTPException);
  });
});

describe('skills.sh requests', () => {
  const mockFetch = vi.fn();
  const json = (body: unknown) => Response.json(body);
  const skill = (n: number) => ({ source: 'acme/skills', skillId: `s${n}`, name: `S${n}`, installs: n });
  const summary = (n: number) => ({ id: `s${n}`, name: `s${n}`, installs: n, topSource: 'acme/skills' });
  const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
  const urls = () => mockFetch.mock.calls.map(call => call[0]);

  beforeEach(() => {
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    mockFetch.mockReset();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe('searchSkillsSh', () => {
    it('shapes the upstream response', async () => {
      mockFetch.mockResolvedValueOnce(json({ skills: [skill(1)], count: 1 }));

      expect(await searchSkillsSh({ q: 'a b', limit: 10 })).toEqual({
        query: 'a b',
        searchType: 'query',
        skills: [summary(1)],
        count: 1,
      });
      expect(urls()).toEqual(['https://skills.sh/api/search?q=a%20b&limit=10']);
    });

    it.each([
      ['reactcomponents', 'react:components', 'reactcomponents'],
      ['plugin-structure', 'Plugin Structure', 'plugin-structure'],
      ['ckm:design', 'ckm:design', 'ckmdesign'],
    ])('names skill %s (%s) by a slug that can be installed', async (skillId, name, slug) => {
      mockFetch.mockResolvedValueOnce(json({ skills: [{ ...skill(1), skillId, name }], count: 1 }));

      const { skills } = await searchSkillsSh({ q: 'ab', limit: 10 });
      expect(skills[0]).toMatchObject({ id: slug, name: slug });
      expect(assertSafeSkillName(skills[0]!.name)).toBe(slug);
    });

    it('returns no results for a query skills.sh would reject as too short', async () => {
      expect(await searchSkillsSh({ q: 'a', limit: 10 })).toMatchObject({ skills: [], count: 0 });
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('getPopularSkillsSh', () => {
    it('rejects a workspace limit above one skills.sh page', () => {
      const schema = WORKSPACE_SKILLS_SH_POPULAR_ROUTE.queryParamSchema!;
      expect(schema.safeParse({ limit: '200', offset: '15' }).success).toBe(true);
      expect(schema.safeParse({ limit: '201' }).success).toBe(false);
      expect(schema.safeParse({ limit: '0' }).success).toBe(false);
    });

    it('takes the requested slice of a page', async () => {
      mockFetch.mockResolvedValueOnce(json({ skills: range(200, 400).map(skill), total: 900, hasMore: true }));

      expect(await getPopularSkillsSh({ limit: 2, offset: 215 })).toEqual({
        skills: [summary(215), summary(216)],
        count: 900,
        limit: 2,
        offset: 215,
      });
      expect(urls()).toEqual(['https://skills.sh/api/skills/all-time/1']);
    });

    it('reads the next page when the slice crosses into it', async () => {
      mockFetch.mockResolvedValueOnce(json({ skills: range(0, 200).map(skill), total: 900, hasMore: true }));
      mockFetch.mockResolvedValueOnce(json({ skills: range(200, 400).map(skill), total: 900, hasMore: true }));

      const result = await getPopularSkillsSh({ limit: 4, offset: 198 });
      expect(result.skills).toEqual(range(198, 202).map(summary));
    });
  });

  describe('previewSkillsSh', () => {
    const preview = () => previewSkillsSh({ owner: 'a', repo: 'b', skillName: 'c' });

    it('returns SKILL.md without its frontmatter', async () => {
      mockFetch.mockResolvedValueOnce(
        json({
          files: [
            { path: 'README.md', contents: 'readme' },
            { path: 'SKILL.md', contents: '---\nname: c\n---\n\n# Use it\n\n---\n\nmore' },
          ],
        }),
      );

      expect(await preview()).toEqual({ content: '# Use it\n\n---\n\nmore' });
      expect(urls()).toEqual(['https://skills.sh/api/download/a/b/c']);
    });

    it('throws 404 when the skill does not exist', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
      await expect(preview()).rejects.toMatchObject({ status: 404 });
    });

    it('throws 404 when there is no SKILL.md', async () => {
      mockFetch.mockResolvedValueOnce(json({ files: [] }));
      await expect(preview()).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('fetchSkillFiles', () => {
    it('returns the skill files', async () => {
      mockFetch.mockResolvedValueOnce(json({ files: [{ path: 'SKILL.md', contents: '# hi' }], hash: 'x' }));

      expect(await fetchSkillFiles('a', 'b', 'c')).toEqual({
        skillId: 'c',
        owner: 'a',
        repo: 'b',
        files: [{ path: 'SKILL.md', content: '# hi' }],
      });
    });

    it('returns null on 404', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 404 }));
      expect(await fetchSkillFiles('a', 'b', 'missing')).toBeNull();
    });
  });

  describe.each([
    ['search', () => WORKSPACE_SKILLS_SH_SEARCH_ROUTE.handler({ q: 'foo', limit: 10 } as any)],
    ['popular', () => WORKSPACE_SKILLS_SH_POPULAR_ROUTE.handler({ limit: 10, offset: 0 } as any)],
    ['preview', () => WORKSPACE_SKILLS_SH_PREVIEW_ROUTE.handler({ owner: 'a', repo: 'b', path: 'c' } as any)],
    ['files', () => fetchSkillFiles('a', 'b', 'c')],
  ])('%s, when skills.sh fails', (_name, call) => {
    it('reports a timeout as 504', async () => {
      vi.spyOn(AbortSignal, 'timeout').mockReturnValue(AbortSignal.abort());
      mockFetch.mockImplementationOnce(async (_url, { signal }) => signal.throwIfAborted());
      await expect(call()).rejects.toMatchObject({ status: 504 });
    });

    it('reports a network error as 502', async () => {
      mockFetch.mockRejectedValueOnce(new TypeError('fetch failed'));
      await expect(call()).rejects.toMatchObject({ status: 502 });
    });

    it('reports an upstream error as 502', async () => {
      mockFetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
      await expect(call()).rejects.toMatchObject({ status: 502 });
    });
  });
});
