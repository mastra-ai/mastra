import { spawn } from 'node:child_process';
import {
  CreateTableCommand,
  DeleteTableCommand,
  DescribeTableCommand,
  DynamoDBClient,
  ListTablesCommand,
  waitUntilTableExists,
  waitUntilTableNotExists,
} from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  createTestSuite,
  createClientAcceptanceTests,
  createConfigValidationTests,
  createDomainDirectTests,
  createSampleScore,
} from '@internal/storage-test-utils';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { DynamoDBStore } from '../index';
import { MemoryStorageDynamoDB } from './domains/memory';
import { ScoresStorageDynamoDB } from './domains/scores';
import { WorkflowStorageDynamoDB } from './domains/workflows';

const TEST_TABLE_NAME = 'mastra-single-table-test'; // Define the single table name
const LOCAL_ENDPOINT = 'http://localhost:8000';
const LOCAL_REGION = 'local-test'; // Use a distinct region for local testing

// Docker process handle
let dynamodbProcess: ReturnType<typeof spawn>;

// AWS SDK Client for setup/teardown
let setupClient: DynamoDBClient;

// Helper to create a pre-configured DynamoDB client
const createTestClient = () => {
  const dynamoClient = new DynamoDBClient({
    endpoint: LOCAL_ENDPOINT,
    region: LOCAL_REGION,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
    maxAttempts: 5,
  });
  return DynamoDBDocumentClient.from(dynamoClient, {
    marshallOptions: { removeUndefinedValues: true },
  });
};

// Function to wait for DynamoDB Local to be ready
async function waitForDynamoDBLocal(client: DynamoDBClient, timeoutMs = 90000): Promise<void> {
  const startTime = Date.now();
  console.log(`Waiting up to ${timeoutMs / 1000}s for DynamoDB Local...`);
  while (Date.now() - startTime < timeoutMs) {
    try {
      await client.send(new ListTablesCommand({}));
      console.log('DynamoDB Local is ready.');
      return; // Success
    } catch (e: unknown) {
      let errorName: string | undefined;

      if (e instanceof Error) {
        errorName = e.name;
      } else if (
        typeof e === 'object' &&
        e !== null &&
        'name' in e &&
        typeof (e as { name: unknown }).name === 'string'
      ) {
        errorName = (e as { name: string }).name;
      }

      if (errorName === 'ECONNREFUSED' || errorName === 'TimeoutError' || errorName === 'ERR_INVALID_PROTOCOL') {
        // Expected errors while starting
        await new Promise(resolve => setTimeout(resolve, 500)); // Wait before retrying
      } else {
        console.error('Unexpected error waiting for DynamoDB Local:', e);
        throw e; // Rethrow unexpected errors
      }
    }
  }
  throw new Error(`DynamoDB Local did not become ready within ${timeoutMs}ms.`);
}

describe('DynamoDBStore', () => {
  // Start DynamoDB Local container and create table
  beforeAll(async () => {
    // Initialize client for setup
    setupClient = new DynamoDBClient({
      endpoint: LOCAL_ENDPOINT,
      region: LOCAL_REGION,
      credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      // Increase timeout for setup operations
      requestHandler: { requestTimeout: 10000 },
      // Add retries for setup commands
      maxAttempts: 5,
    });

    // Start DynamoDB Local using docker-compose
    console.log('Starting DynamoDB Local container...');
    dynamodbProcess = spawn('docker-compose', ['up', '-d'], {
      cwd: __dirname, // Ensure docker-compose runs from the test file directory if needed
      stdio: 'pipe', // Use pipe to potentially capture output if needed
    });
    dynamodbProcess.stderr?.on('data', data => console.error(`docker-compose stderr: ${data}`));
    dynamodbProcess.on('error', err => console.error('Failed to start docker-compose:', err));

    // Add a short fixed delay to allow the container process to stabilize before polling
    console.log('Waiting a few seconds for container process to stabilize...');
    await new Promise(resolve => setTimeout(resolve, 3000)); // 3-second delay

    // Wait for DynamoDB to be ready
    try {
      await waitForDynamoDBLocal(setupClient);
    } catch (e) {
      console.error('Failed to connect to DynamoDB Local after startup.', e);
      // Attempt to stop container on failure
      spawn('docker-compose', ['down'], { cwd: __dirname, stdio: 'pipe' });
      throw e; // Re-throw error to fail the test suite
    }

    // Delete the table if it exists from a previous run
    try {
      console.log(`Checking if table ${TEST_TABLE_NAME} exists...`);
      await setupClient.send(new DescribeTableCommand({ TableName: TEST_TABLE_NAME }));
      console.log(`Table ${TEST_TABLE_NAME} exists, attempting deletion...`);
      await setupClient.send(new DeleteTableCommand({ TableName: TEST_TABLE_NAME }));
      console.log(`Waiting for table ${TEST_TABLE_NAME} to be deleted...`);
      await waitUntilTableNotExists({ client: setupClient, maxWaitTime: 60 }, { TableName: TEST_TABLE_NAME });
      console.log(`Table ${TEST_TABLE_NAME} deleted.`);
    } catch (e: unknown) {
      let errorName: string | undefined;

      if (e instanceof Error) {
        errorName = e.name;
      } else if (
        typeof e === 'object' &&
        e !== null &&
        'name' in e &&
        typeof (e as { name: unknown }).name === 'string'
      ) {
        errorName = (e as { name: string }).name;
      }

      if (errorName === 'ResourceNotFoundException') {
        console.log(`Table ${TEST_TABLE_NAME} does not exist, proceeding.`);
      } else {
        console.error(`Error deleting table ${TEST_TABLE_NAME}:`, e);
        throw e; // Rethrow other errors
      }
    }

    // Create the single table with the correct schema
    console.log(`Creating table ${TEST_TABLE_NAME}...`);
    try {
      const createTableCommand = new CreateTableCommand({
        TableName: TEST_TABLE_NAME,
        AttributeDefinitions: [
          { AttributeName: 'pk', AttributeType: 'S' },
          { AttributeName: 'sk', AttributeType: 'S' },
          { AttributeName: 'gsi1pk', AttributeType: 'S' },
          { AttributeName: 'gsi1sk', AttributeType: 'S' },
          { AttributeName: 'gsi2pk', AttributeType: 'S' },
          { AttributeName: 'gsi2sk', AttributeType: 'S' },
          { AttributeName: 'gsi3pk', AttributeType: 'S' },
          { AttributeName: 'gsi3sk', AttributeType: 'S' },
          { AttributeName: 'gsi4pk', AttributeType: 'S' },
          { AttributeName: 'gsi4sk', AttributeType: 'S' },
          { AttributeName: 'gsi5pk', AttributeType: 'S' },
          { AttributeName: 'gsi5sk', AttributeType: 'S' },
          { AttributeName: 'gsi6pk', AttributeType: 'S' },
          { AttributeName: 'gsi6sk', AttributeType: 'S' },
          { AttributeName: 'gsi7pk', AttributeType: 'S' },
          { AttributeName: 'gsi7sk', AttributeType: 'S' },
        ],
        KeySchema: [
          { AttributeName: 'pk', KeyType: 'HASH' },
          { AttributeName: 'sk', KeyType: 'RANGE' },
        ],
        GlobalSecondaryIndexes: [
          {
            IndexName: 'gsi1',
            KeySchema: [
              { AttributeName: 'gsi1pk', KeyType: 'HASH' },
              { AttributeName: 'gsi1sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi2',
            KeySchema: [
              { AttributeName: 'gsi2pk', KeyType: 'HASH' },
              { AttributeName: 'gsi2sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi3',
            KeySchema: [
              { AttributeName: 'gsi3pk', KeyType: 'HASH' },
              { AttributeName: 'gsi3sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi4',
            KeySchema: [
              { AttributeName: 'gsi4pk', KeyType: 'HASH' },
              { AttributeName: 'gsi4sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi5',
            KeySchema: [
              { AttributeName: 'gsi5pk', KeyType: 'HASH' },
              { AttributeName: 'gsi5sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi6',
            KeySchema: [
              { AttributeName: 'gsi6pk', KeyType: 'HASH' },
              { AttributeName: 'gsi6sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
          {
            IndexName: 'gsi7',
            KeySchema: [
              { AttributeName: 'gsi7pk', KeyType: 'HASH' },
              { AttributeName: 'gsi7sk', KeyType: 'RANGE' },
            ],
            Projection: { ProjectionType: 'ALL' },
          },
        ],
        BillingMode: 'PAY_PER_REQUEST', // Use PAY_PER_REQUEST for local testing ease
      });
      await setupClient.send(createTableCommand);
      console.log(`Waiting for table ${TEST_TABLE_NAME} to become active...`);
      await waitUntilTableExists({ client: setupClient, maxWaitTime: 60 }, { TableName: TEST_TABLE_NAME });
      console.log(`Table ${TEST_TABLE_NAME} created successfully.`);
    } catch (e) {
      console.error(`Failed to create table ${TEST_TABLE_NAME}:`, e);
      throw e;
    }
  }, 60000); // Increase timeout for beforeAll to accommodate Docker startup and table creation

  createTestSuite(
    new DynamoDBStore({
      name: 'DynamoDBStoreTest',
      config: {
        id: 'dynamodb-test-store',
        tableName: TEST_TABLE_NAME,
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      },
    }),
    {
      workflowResultsNoopWhenRunMissing: false,
      // Core's default moves a thread through `saveThread`, then its messages.
      threadOwnerCheck: false,
      atomicThreadMove: false,
      // Reads an item, changes it and writes it back, without a condition.
      atomicThreadUpdates: false,
      atomicResourceUpdates: false,
      // Replaces a stored message without reading it.
      savedMessagesKeepCreatedAt: false,
    },
  );

  // Pre-configured client acceptance tests
  createClientAcceptanceTests({
    storeName: 'DynamoDBStore',
    expectedStoreName: 'DynamoDBStoreWithClient',
    createStoreWithClient: () =>
      new DynamoDBStore({
        name: 'DynamoDBStoreWithClient',
        config: {
          id: 'dynamodb-client-test',
          tableName: TEST_TABLE_NAME,
          client: createTestClient(),
        },
      }),
  });

  // Configuration validation tests
  createConfigValidationTests({
    storeName: 'DynamoDBStore',
    createStore: config =>
      new DynamoDBStore({
        name: 'test',
        config: config as any,
      }),
    validConfigs: [
      {
        description: 'region, endpoint, and credentials',
        config: {
          id: 'test-store',
          tableName: 'test-table',
          region: 'us-east-1',
          endpoint: 'http://localhost:8000',
          credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
        },
      },
      {
        description: 'minimal config with just tableName',
        config: { id: 'test-store', tableName: 'test-table' },
      },
      {
        description: 'pre-configured DynamoDBDocumentClient',
        config: { id: 'test-store', tableName: 'test-table', client: createTestClient() },
      },
      {
        description: 'disableInit: true',
        config: { id: 'test-store', tableName: 'test-table', disableInit: true },
      },
      {
        description: 'disableInit: false',
        config: { id: 'test-store', tableName: 'test-table', disableInit: false },
      },
    ],
    invalidConfigs: [
      {
        description: 'empty tableName',
        config: { id: 'test-store', tableName: '' },
        expectedError: /tableName must be provided/,
      },
      {
        description: 'tableName with invalid characters',
        config: { id: 'test-store', tableName: 'invalid@table#name' },
        expectedError: /invalid characters/,
      },
      {
        description: 'tableName too short',
        config: { id: 'test-store', tableName: 'ab' },
        expectedError: /invalid characters|not between 3 and 255/,
      },
    ],
  });

  // Domain-level pre-configured client tests
  createDomainDirectTests({
    storeName: 'DynamoDB',
    createMemoryDomain: () =>
      new MemoryStorageDynamoDB({
        tableName: TEST_TABLE_NAME,
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      }),
    createWorkflowsDomain: () =>
      new WorkflowStorageDynamoDB({
        tableName: TEST_TABLE_NAME,
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      }),
    createScoresDomain: () =>
      new ScoresStorageDynamoDB({
        tableName: TEST_TABLE_NAME,
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      }),
  });

  // DynamoDB-specific: ElectroDB service integration test
  describe('DynamoDB ElectroDB Service Integration', () => {
    it('should allow using domains with pre-configured ElectroDB service', async () => {
      // Create a DynamoDB client and ElectroDB service
      const dynamoClient = new DynamoDBClient({
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      });
      const documentClient = DynamoDBDocumentClient.from(dynamoClient, {
        marshallOptions: { removeUndefinedValues: true },
      });

      // Import the service factory
      const { getElectroDbService } = await import('../entities');
      const service = getElectroDbService(documentClient, TEST_TABLE_NAME);

      const memoryDomain = new MemoryStorageDynamoDB({ service });

      expect(memoryDomain).toBeDefined();
      await memoryDomain.init();

      // Test a basic operation to verify it works
      const thread = {
        id: `thread-service-test-${Date.now()}`,
        resourceId: 'test-resource',
        title: 'Test Service Thread',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const savedThread = await memoryDomain.saveThread({ thread });
      expect(savedThread.id).toBe(thread.id);

      // Clean up
      await memoryDomain.deleteThread({ threadId: thread.id });
    });
  });

  // Regression test for https://github.com/mastra-ai/mastra/issues/15998
  // PR #13151 changed core to pass an empty title for pre-created threads
  // so that title generation runs on the first message (gated by !thread.title).
  // The DynamoDB adapter previously overwrote `''` with `Thread <id>`, which
  // permanently disabled title generation. The adapter must preserve an empty
  // title round-trip.
  describe('Issue #15998: thread title preservation for title generation', () => {
    it('should preserve an empty thread title through saveThread/getThreadById', async () => {
      const memoryDomain = new MemoryStorageDynamoDB({
        tableName: TEST_TABLE_NAME,
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      });
      await memoryDomain.init();

      const threadId = `thread-empty-title-${Date.now()}`;
      const thread = {
        id: threadId,
        resourceId: 'test-resource',
        title: '',
        metadata: {},
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const savedThread = await memoryDomain.saveThread({ thread });
      expect(savedThread.title).toBe('');

      const fetched = await memoryDomain.getThreadById({ threadId });
      expect(fetched).not.toBeNull();
      // Title generation in core checks `!thread.title` to decide whether to
      // generate. If the adapter substitutes a placeholder here, generation
      // will never fire for pre-created threads.
      expect(fetched?.title).toBe('');

      // Clean up
      await memoryDomain.deleteThread({ threadId });
    });
  });

  describe('listScoresByTrace', () => {
    it('reads every DynamoDB query page of the trace', async () => {
      const scores = new ScoresStorageDynamoDB({
        tableName: TEST_TABLE_NAME,
        endpoint: LOCAL_ENDPOINT,
        region: LOCAL_REGION,
        credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
      });
      const traceId = `trace-pages-${Date.now()}`;
      // Six ~300 KB scores need two 1 MB query pages.
      const spanIds = ['span-0', 'span-1', 'span-2', 'span-3', 'span-4', 'span-5'];
      for (const spanId of spanIds) {
        await scores.saveScore({
          ...createSampleScore({ scorerId: 'scorer', traceId, spanId }),
          input: 'x'.repeat(300_000),
        });
      }

      const result = await scores.listScoresByTrace({ traceId, pagination: { page: 0, perPage: 10 } });

      expect(result.scores.map(score => score.spanId).sort()).toEqual(spanIds);
      expect(result.pagination).toMatchObject({ total: 6, hasMore: false });
    });
  });
});

describe('MemoryStorageDynamoDB error propagation (no empty-on-error)', () => {
  // These reads used to swallow DB errors and return an empty page, so an outage
  // looked exactly like "no data". They should throw instead.
  const createFailingDomain = () => {
    const outage = () => Promise.reject(new Error('simulated backend outage'));
    const service = {
      entities: {
        thread: {
          // listThreads with no resourceId filter scans all threads
          scan: { go: vi.fn(outage) },
          query: { byResource: vi.fn(() => ({ go: vi.fn(outage) })) },
        },
        message: {
          // listMessages queries the thread's messages first
          query: { byThread: vi.fn(() => ({ go: vi.fn(outage) })) },
        },
      },
    };
    return new MemoryStorageDynamoDB({ service: service as any });
  };

  // Also check the cause is the original error, so a broken mock can't pass as
  // a real outage.
  const expectOutage = async (promise: Promise<unknown>, idPattern: RegExp) => {
    const err: any = await promise.then(
      () => {
        throw new Error('expected the read to reject, but it resolved');
      },
      e => e,
    );
    expect(err).toMatchObject({ id: expect.stringMatching(idPattern) });
    expect(String(err?.cause?.message ?? err?.message)).toContain('simulated backend outage');
  };

  it('listThreads re-throws backend failures instead of returning empty', async () => {
    await expectOutage(createFailingDomain().listThreads({}), /LIST_THREADS.*FAILED/);
  });

  it('listMessages re-throws backend failures instead of returning empty', async () => {
    await expectOutage(createFailingDomain().listMessages({ threadId: 'thread-err' }), /LIST_MESSAGES.*FAILED/);
  });
});
