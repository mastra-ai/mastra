import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { test } from 'node:test';
import { canonicalJson, digest, parseProposal, policySchema } from '../src/mastra/approvals/policy.ts';
import { createApprovalStep } from '../src/mastra/approvals/step.ts';
import { ApprovalTokens, type ActionClaims } from '../src/mastra/approvals/tokens.ts';
import { ORIGIN, proposal, SIGNING_KEY } from './fixtures/approval-service.ts';

const claims: ActionClaims = {
  version: 1,
  requestId: '288e7777-36d9-41b0-a96c-4023db7aa33a',
  action: 'approve',
  workflowId: 'publication',
  runId: 'run-1',
  stepId: 'review',
  operationDigest: digest(proposal.operation),
  policyDigest: digest(proposal.policy),
  expiresAt: 2_000_000_000_000,
  tokenId: 'A'.repeat(43),
};

test('proposal digests preserve JSON meaning across object order and reject lossy inputs', () => {
  assert.equal(
    canonicalJson({ z: [1, -0, true, null, 'é'], a: { b: 2, a: 1 } }),
    '{"a":{"a":1,"b":2},"z":[1,0,true,null,"é"]}',
  );
  assert.equal(digest({ b: 2, a: 1 }), digest({ a: 1, b: 2 }));
  assert.equal(digest({ a: 1, b: 2 }), '62f6baab73c5d2c1ca7d6ff2f4b802bea946348ee1663ff8b93fd978451b9c46');
  assert.notEqual(digest({ amount: 10 }), digest({ amount: 11 }));
  assert.notEqual(digest(['a', 'b']), digest(['b', 'a']));
  const cyclic: unknown[] = [];
  cyclic.push(cyclic);
  const inheritedIndex = Array(1);
  Object.setPrototypeOf(inheritedIndex, Object.assign(Object.create(Array.prototype), { 0: 'inherited' }));
  assert.throws(() => digest(inheritedIndex), /Invalid JSON proposal/);
  const extraProperty = Object.assign(['dense'], { label: 'extra' });
  const hiddenIndex = Object.defineProperty(['hidden'], '0', { enumerable: false });
  let arrayGetterCalls = 0;
  const accessorIndex = Object.defineProperty(Array(1), '0', {
    enumerable: true,
    get: () => {
      arrayGetterCalls++;
      return 'unsafe';
    },
  });
  let objectGetterCalls = 0;
  const accessorObject = {
    get unsafe() {
      objectGetterCalls++;
      return 'unsafe';
    },
  };
  for (const operation of [
    undefined,
    NaN,
    Infinity,
    BigInt(1),
    new Date(),
    new Map(),
    [undefined],
    Array(1),
    inheritedIndex,
    extraProperty,
    hiddenIndex,
    accessorIndex,
    { a: undefined },
    cyclic,
    accessorObject,
  ]) {
    assert.throws(() => parseProposal({ ...proposal, operation }));
  }
  assert.equal(arrayGetterCalls, 0, 'Validation read the array index getter');
  assert.equal(objectGetterCalls, 0, 'Validation read the object property getter');
  assert.throws(() => parseProposal({ ...proposal, operation: JSON.parse('{"__proto__":{"canary":true},"safe":1}') }));
  assert.equal(digest(parseProposal(proposal).operation), digest(proposal.operation));
  const legacy = parseProposal(proposal);
  assert.equal(Object.hasOwn(legacy, 'proposedContent'), false);
  assert.equal(canonicalJson(legacy), canonicalJson(proposal));
  assert.equal(digest(legacy), digest(proposal));
  const proposedContent = 'Complete <proposal> & preserved text.\n'.repeat(40);
  assert.equal(parseProposal({ ...proposal, proposedContent }).proposedContent, proposedContent);
  assert.equal(parseProposal({ ...proposal, proposedContent: 'x'.repeat(16000) }).proposedContent?.length, 16000);
  for (const proposedContent of ['', 'x'.repeat(16001), 42])
    assert.throws(() => parseProposal({ ...proposal, proposedContent }));
});

test('proposal validation bounds depth and expanded JSON while preserving small shared values', () => {
  let deep: unknown = true;
  for (let i = 0; i < 70; i++) deep = [deep];
  let wide: unknown = 'x';
  for (let i = 0; i < 17; i++) wide = [wide, wide];
  for (const operation of [deep, wide, Array(40).fill('"'.repeat(16_000))])
    assert.throws(() => parseProposal({ ...proposal, operation }), /Invalid JSON proposal/);
  const shared = { value: 'shared' };
  const small = { ...proposal, operation: [shared, shared] };
  assert.equal(canonicalJson(parseProposal(small)), canonicalJson(small));

  const defaulted = { ...proposal, policy: {}, operation: '' };
  const remaining = 1_048_576 - canonicalJson(defaulted).length;
  assert.throws(() => parseProposal({ ...defaulted, operation: 'x'.repeat(remaining) }), /Invalid JSON proposal/);
  const fits = parseProposal({ ...defaulted, operation: 'x'.repeat(remaining - 128) });
  assert.deepEqual(parseProposal(fits), fits);
});

test('proposals reject strings that PostgreSQL JSONB cannot store', () => {
  for (const text of ['a\u0000b', 'a\ud800b', 'a\udc00b']) {
    assert.throws(() => parseProposal({ ...proposal, description: text }), /Invalid JSON proposal/);
    assert.throws(() => parseProposal({ ...proposal, operation: { nested: [{ text }] } }), /Invalid JSON proposal/);
    assert.throws(
      () => parseProposal({ ...proposal, operation: { nested: [{ [text]: true }] } }),
      /Invalid JSON proposal/,
    );
  }
  const text = 'Café \u{1f642}\nLiteral \\u0000 and \\ud800';
  const valid = { ...proposal, description: text, operation: { nested: [{ [text]: text }] } };
  assert.deepEqual(parseProposal(valid), valid);
});

test('the approval step input schema rejects a lossy proposal before execution', async () => {
  const step = createApprovalStep({
    id: 'review',
    workflowId: 'publication',
    service: () => assert.fail('Input validation needs no approval service'),
  });
  const invalid = await step.inputSchema!['~standard'].validate({
    ...proposal,
    operation: JSON.parse('{"safe":1,"__proto__":{"dropped":true}}'),
  });
  assert.ok(invalid.issues?.length);
  const valid = await step.inputSchema!['~standard'].validate({ ...proposal, policy: {} });
  assert.equal(valid.issues, undefined);
  if (!valid.issues) assert.equal(valid.value.policy.mode, 'confirmation');
});

test('approval policies reject unsafe interaction modes and invalid deadlines', () => {
  assert.deepEqual(policySchema.parse({}), {
    mode: 'confirmation',
    allowAutomaticSubmission: false,
    expiresInMs: 60 * 60 * 1000,
  });
  assert.equal(parseProposal({ ...proposal, policy: {} }).policy.mode, 'confirmation');
  assert.equal(policySchema.parse({ allowAutomaticSubmission: true, mode: 'one-click-demo' }).mode, 'one-click-demo');
  for (const policy of [
    { mode: 'one-click-demo' },
    { allowAutomaticSubmission: false, mode: 'one-click-demo' },
    { allowAutomaticSubmission: 'true', mode: 'one-click-demo' },
    { risk: 'simulated' },
    { identity: 'required' },
    ...[0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].map(expiresInMs => ({ expiresInMs })),
  ])
    assert.equal(policySchema.safeParse(policy).success, false);
  assert.equal(policySchema.parse({ expiresInMs: 8 * 24 * 60 * 60 * 1000 }).expiresInMs, 8 * 24 * 60 * 60 * 1000);
});

test('versioned action signatures enforce canonical encoding and strict bounded claims', () => {
  const tokens = new ApprovalTokens(SIGNING_KEY, ORIGIN);
  assert.equal(tokens.verify(tokens.sign(claims))?.action, 'approve');
  assert.equal(tokens.identifier('nonce', 'approve') !== tokens.identifier('nonce', 'decline'), true);
  const rawToken = (text: string) => {
    const payload = Buffer.from(text).toString('base64url');
    const signature = createHmac('sha256', SIGNING_KEY)
      .update('approval-token-v1\n')
      .update(payload)
      .digest('base64url');
    return payload + '.' + signature;
  };
  const valid = tokens.sign(claims);
  assert.equal(rawToken(canonicalJson(claims)), valid);
  const [payload, signature] = valid.split('.');
  for (const invalid of [
    '',
    valid + '.extra',
    payload + '=.' + signature,
    payload + '.' + signature + '=',
    payload + '.x',
    '!' + valid,
    valid.slice(0, -1) + (valid.endsWith('A') ? 'B' : 'A'),
    rawToken(JSON.stringify(claims)),
    rawToken('\uFEFF' + canonicalJson(claims)),
    rawToken(canonicalJson({ ...claims, version: 2 })),
    rawToken(canonicalJson({ ...claims, unknown: true })),
    rawToken(canonicalJson({ ...claims, expiresAt: 0 })),
    rawToken(canonicalJson({ ...claims, workflowId: 'workflow\0id' })),
    rawToken(canonicalJson({ ...claims, runId: 'run\uD800' })),
    rawToken('{"action":"decline",' + canonicalJson(claims).slice(1)),
    rawToken('null'),
  ])
    assert.equal(tokens.verify(invalid) === null, true, 'Malformed or noncanonical credential was accepted');
  const maximum = {
    ...claims,
    workflowId: '\u0001'.repeat(200),
    runId: '🚀'.repeat(100),
    stepId: '\n'.repeat(200),
  };
  assert.equal(tokens.verify(tokens.sign(maximum)) !== null, true, 'A signer-valid credential must remain verifiable');
  assert.equal(new ApprovalTokens(Buffer.alloc(32, 7), ORIGIN).verify(valid) === null, true);
  for (const secret of [new Uint8Array(31), Buffer.alloc(31)]) {
    assert.throws(() => new ApprovalTokens(secret, ORIGIN), /at least 32 random bytes/);
  }
  const overstatedKey = Object.defineProperty(new Uint8Array(31), 'byteLength', { value: 32 });
  assert.throws(() => new ApprovalTokens(overstatedKey, ORIGIN), /at least 32 random bytes/);
  for (const secret of [
    '',
    'short',
    'a'.repeat(32),
    [],
    [1],
    Array(32).fill(1),
    { byteLength: 32, length: 1, 0: 1 },
    new Uint16Array(32),
    new ArrayBuffer(32),
    new DataView(new ArrayBuffer(32)),
    null,
    undefined,
  ]) {
    assert.throws(() => new ApprovalTokens(secret as unknown as Uint8Array, ORIGIN), /Uint8Array/);
  }
  for (const secret of [new Uint8Array(SIGNING_KEY), Buffer.from(SIGNING_KEY)]) {
    const signer = new ApprovalTokens(secret, ORIGIN);
    assert.equal(signer.sign(claims), valid);
    secret.fill(0);
    assert.equal(signer.sign(claims), valid, 'The signer must retain its own copy of the key');
  }
  for (const origin of ['http://localhost', ORIGIN + '/path', ORIGIN + '?x=1', 'https://user:password@example.test']) {
    assert.throws(() => new ApprovalTokens(SIGNING_KEY, origin));
  }
});
