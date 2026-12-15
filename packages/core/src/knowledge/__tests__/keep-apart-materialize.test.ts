import { beforeEach, describe, expect, it } from 'vitest';
import type { KnowledgeStorage } from '../../storage/domains/knowledge';
import { InMemoryStore } from '../../storage/mock';
import type { KnowledgeScopeDeclarations } from '../declarations';
import { knowledgeMemoryScopes } from '../declarations';
import { KnowledgeNotFoundError } from '../run';
import { KnowledgeScopeRuntime } from '../scope-runtime';

const provenance = { author: 'agent:alex', sourceThreadId: 't1' };

const declarations: KnowledgeScopeDeclarations = {
  ...knowledgeMemoryScopes(),
  'audience:$orgId:public': {},
  'contractor:$orgId': {},
  'team:$orgId:$teamId': {
    access: [
      { principal: 'self', role: 'owner' },
      { principal: 'audience:$orgId:public', role: 'none' },
    ],
  },
  'project:$projectId': {
    belongsTo: 'team:$orgId:$teamId',
    access: [
      { principal: 'team:$orgId:$teamId', role: 'contributor' },
      { principal: 'contractor:$orgId', role: 'none' },
    ],
  },
  'desk:$orgId:$deskId': {
    access: [{ principal: 'self', role: 'owner' }],
    exclusive: true,
  },
  'case:$orgId:$caseId': {
    access: [{ principal: 'self', role: 'editor' }],
    children: [
      { name: 'open', access: [{ principal: 'self', role: 'editor' }] },
      { name: 'sealed', access: [{ principal: 'audience:$orgId:public', role: 'none' }] },
    ],
  },
};

describe('keep-apart: write-run materialization', () => {
  let store: KnowledgeStorage;
  let runtime: KnowledgeScopeRuntime;
  const scope = async (address: string) => (await store.getScopesByAddress([address]))[0] ?? null;

  beforeEach(async () => {
    store = (await new InMemoryStore().getStore('knowledge'))!;
    await store.init();
    runtime = new KnowledgeScopeRuntime(
      declarations,
      async () => store,
      () => {},
    );
  });

  it('defers an exclusive scope the same as one with only access rules', () => {
    expect(runtime.defersOnWrite('desk:acme:d1')).toBe(true);
  });

  it('creates no row for a held scope the run denies, and still creates the others', async () => {
    await runtime.materializeScopes(
      ['team:acme:eng', 'audience:acme:public'],
      ['team:acme:eng', 'audience:acme:public'],
      provenance,
    );

    expect(await scope('team:acme:eng')).toBeNull();
    expect(await scope('audience:acme:public')).not.toBeNull();
  });

  it('refuses to materialize a denied scope directly, as if it were missing', async () => {
    await expect(
      runtime.materializeScope('team:acme:eng', ['team:acme:eng', 'audience:acme:public'], provenance),
    ).rejects.toBeInstanceOf(KnowledgeNotFoundError);
    expect(await scope('team:acme:eng')).toBeNull();
  });

  it('does not place a belongsTo scope under, or create, a parent the run denies', async () => {
    const principals = ['project:p1', 'team:acme:eng', 'audience:acme:public'];
    await runtime.materializeScopes(principals, principals, provenance);

    expect(await scope('team:acme:eng')).toBeNull();
    const project = await scope('project:p1');
    expect(project).not.toBeNull();
    expect(project!.parentId ?? null).toBeNull();

    await runtime.materializeScopes(['project:p1', 'team:acme:eng'], ['project:p1', 'team:acme:eng'], provenance);
    const team = await scope('team:acme:eng');
    expect(team).not.toBeNull();
    expect((await scope('project:p1'))!.parentId).toBe(team!.id);
  });

  it('creates no row for a belongsTo scope whose none rule binds through its parent', async () => {
    const principals = ['project:p1', 'team:acme:eng', 'contractor:acme'];
    await runtime.materializeScopes(principals, principals, provenance);

    expect(await scope('team:acme:eng')).not.toBeNull();
    expect(await scope('project:p1')).toBeNull();
  });

  it('creates no denied child scope, and creates the allowed one', async () => {
    await runtime.materializeScope('case:acme:c1', ['case:acme:c1', 'audience:acme:public'], provenance);

    expect(await scope('case:acme:c1/open')).not.toBeNull();
    expect(await scope('case:acme:c1/sealed')).toBeNull();
  });

  it('creates a scope a later run is not denied', async () => {
    await runtime.materializeScopes(
      ['team:acme:eng', 'audience:acme:public'],
      ['team:acme:eng', 'audience:acme:public'],
      provenance,
    );
    expect(await scope('team:acme:eng')).toBeNull();

    await runtime.materializeScope('case:acme:c1', ['case:acme:c1', 'audience:acme:public'], provenance);
    await runtime.materializeScopes(['team:acme:eng'], ['team:acme:eng'], provenance);
    await runtime.materializeScope('case:acme:c1', ['case:acme:c1'], provenance);

    expect(await scope('team:acme:eng')).not.toBeNull();
    expect(await scope('case:acme:c1/sealed')).not.toBeNull();
  });
});
