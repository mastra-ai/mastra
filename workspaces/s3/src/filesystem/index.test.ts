/**
 * S3 Filesystem Provider Tests
 *
 * Tests S3-specific functionality including:
 * - Constructor options and ID generation
 * - Icon detection from endpoint
 * - Display name derivation
 * - getMountConfig() output
 * - getInfo() output
 *
 * Based on the Workspace Filesystem & Sandbox Test Plan.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import { S3Filesystem } from './index';

// Mock the AWS SDK
vi.mock('@aws-sdk/client-s3', () => ({
  S3Client: vi.fn().mockImplementation(function () {
    return { send: vi.fn() };
  }),
  GetObjectCommand: vi.fn(),
  PutObjectCommand: vi.fn(),
  DeleteObjectCommand: vi.fn(),
  CopyObjectCommand: vi.fn(),
  ListObjectsV2Command: vi.fn(),
  DeleteObjectsCommand: vi.fn(),
  HeadObjectCommand: vi.fn(),
  HeadBucketCommand: vi.fn(),
}));

describe('S3Filesystem', () => {
  describe('initialization access checks', () => {
    beforeEach(() => vi.clearAllMocks());

    it('checks only the configured prefix, including its directory boundary', async () => {
      const { ListObjectsV2Command, HeadBucketCommand } = await import('@aws-sdk/client-s3');
      const fs = new S3Filesystem({ bucket: 'test', region: 'auto', prefix: '/resource/thread/' });
      await fs.init();
      expect(ListObjectsV2Command).toHaveBeenCalledWith({
        Bucket: 'test',
        Prefix: 'resource/thread/',
        MaxKeys: 1,
      });
      expect(HeadBucketCommand).not.toHaveBeenCalled();
    });

    it('retains the bucket check when no prefix is configured', async () => {
      const { HeadBucketCommand, ListObjectsV2Command } = await import('@aws-sdk/client-s3');
      const fs = new S3Filesystem({ bucket: 'test', region: 'auto' });
      await fs.init();
      expect(HeadBucketCommand).toHaveBeenCalledWith({ Bucket: 'test' });
      expect(ListObjectsV2Command).not.toHaveBeenCalled();
    });

    it('does not fall back to broader access when the prefix is denied', async () => {
      const { HeadBucketCommand } = await import('@aws-sdk/client-s3');
      const fs = new S3Filesystem({ bucket: 'test', region: 'auto', prefix: 'resource/thread' });
      vi.mocked(fs.client.send).mockRejectedValueOnce({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      await expect(fs.init()).rejects.toMatchObject({ status: 403 });
      expect(HeadBucketCommand).not.toHaveBeenCalled();
    });
  });

  describe('Constructor & Options', () => {
    it('generates unique id if not provided', () => {
      const fs1 = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });
      const fs2 = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      expect(fs1.id).toMatch(/^s3-fs-/);
      expect(fs2.id).toMatch(/^s3-fs-/);
      expect(fs1.id).not.toBe(fs2.id);
    });

    it('uses provided id', () => {
      const fs = new S3Filesystem({ id: 'my-custom-id', bucket: 'test', region: 'us-east-1' });

      expect(fs.id).toBe('my-custom-id');
    });

    it('sets readOnly from options', () => {
      const fsReadOnly = new S3Filesystem({ bucket: 'test', region: 'us-east-1', readOnly: true });
      const fsWritable = new S3Filesystem({ bucket: 'test', region: 'us-east-1', readOnly: false });
      const fsDefault = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      expect(fsReadOnly.readOnly).toBe(true);
      expect(fsWritable.readOnly).toBe(false);
      expect(fsDefault.readOnly).toBeUndefined();
    });

    it('has correct provider and name', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      expect(fs.provider).toBe('s3');
      expect(fs.name).toBe('S3Filesystem');
    });

    it('status starts as pending', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      expect(fs.status).toBe('pending');
    });
  });

  describe('Icon Detection', () => {
    it('detects aws-s3 icon for no endpoint', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      expect(fs.icon).toBe('aws-s3');
    });

    it('detects r2 icon for R2 endpoint', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'auto',
        endpoint: 'https://abc123.r2.cloudflarestorage.com',
      });

      expect(fs.icon).toBe('r2');
    });

    it('detects gcs icon for Google endpoint', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'https://storage.googleapis.com',
      });

      expect(fs.icon).toBe('gcs');
    });

    it('detects azure icon for Azure endpoint', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'https://myaccount.blob.core.windows.net',
      });

      expect(fs.icon).toBe('azure');
    });

    it('detects minio icon for MinIO endpoint', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'http://minio.local:9000',
      });

      expect(fs.icon).toBe('minio');
    });

    it('detects neon icon for Neon Object Storage endpoint', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-2',
        endpoint: 'https://br-cool-sun-a1b2c3d4.storage.c-7.us-east-2.aws.neon.tech',
      });

      expect(fs.icon).toBe('neon');
    });

    it('does not treat Neon Postgres hosts as object storage', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-2',
        endpoint: 'https://ep-cool-sun-a1b2c3d4.us-east-2.aws.neon.tech',
      });

      expect(fs.icon).toBe('s3');
    });

    it('does not match look-alike Neon hostnames', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-2',
        endpoint: 'https://br-x.storage.c-7.us-east-2.aws.neon.tech.example.com',
      });

      expect(fs.icon).toBe('s3');
    });

    it('uses s3 icon for generic S3-compatible endpoint', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'http://localhost:9000',
      });

      expect(fs.icon).toBe('s3');
    });

    it('uses provided icon over detection', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'https://abc123.r2.cloudflarestorage.com',
        icon: 'minio',
      });

      expect(fs.icon).toBe('minio');
    });
  });

  describe('Display Name', () => {
    it('derives displayName from icon - aws-s3', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      expect(fs.displayName).toBe('AWS S3');
    });

    it('derives displayName from icon - r2', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'auto',
        endpoint: 'https://abc123.r2.cloudflarestorage.com',
      });

      expect(fs.displayName).toBe('Cloudflare R2');
    });

    it('derives displayName from icon - gcs', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'https://storage.googleapis.com',
      });

      expect(fs.displayName).toBe('Google Cloud Storage');
    });

    it('derives displayName from icon - minio', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'http://minio.local:9000',
      });

      expect(fs.displayName).toBe('MinIO');
    });

    it('derives displayName from icon - neon', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-2',
        endpoint: 'https://br-cool-sun-a1b2c3d4.storage.c-7.us-east-2.aws.neon.tech',
      });

      expect(fs.displayName).toBe('Neon Object Storage');
    });

    it('uses provided displayName over derived', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        displayName: 'My Custom Storage',
      });

      expect(fs.displayName).toBe('My Custom Storage');
    });
  });

  describe('getMountConfig()', () => {
    it('returns S3MountConfig with required fields', () => {
      const fs = new S3Filesystem({ bucket: 'my-bucket', region: 'us-west-2' });

      const config = fs.getMountConfig();

      expect(config.type).toBe('s3');
      expect(config.bucket).toBe('my-bucket');
      expect(config.region).toBe('us-west-2');
    });

    it('includes endpoint if set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'http://localhost:9000',
      });

      const config = fs.getMountConfig();

      expect(config.endpoint).toBe('http://localhost:9000');
    });

    it('includes credentials if set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      });

      const config = fs.getMountConfig();

      expect(config.accessKeyId).toBe('AKIAIOSFODNN7EXAMPLE');
      expect(config.secretAccessKey).toBe('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
    });

    it('includes sessionToken if set with credentials', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        sessionToken: 'FwoGZXIvYXdzEBYaDH7EXAMPLE',
      });

      const config = fs.getMountConfig();

      expect(config.sessionToken).toBe('FwoGZXIvYXdzEBYaDH7EXAMPLE');
    });

    it('does not include sessionToken if not set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      });

      const config = fs.getMountConfig();

      expect(config.sessionToken).toBeUndefined();
    });

    it('does not include credentials if not set', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      const config = fs.getMountConfig();

      expect(config.accessKeyId).toBeUndefined();
      expect(config.secretAccessKey).toBeUndefined();
    });

    it('includes readOnly: true if set', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1', readOnly: true });

      const config = fs.getMountConfig();

      expect(config.readOnly).toBe(true);
    });

    it('excludes readOnly if false/undefined', () => {
      const fs1 = new S3Filesystem({ bucket: 'test', region: 'us-east-1', readOnly: false });
      const fs2 = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      const config1 = fs1.getMountConfig();
      const config2 = fs2.getMountConfig();

      expect(config1.readOnly).toBeUndefined();
      expect(config2.readOnly).toBeUndefined();
    });

    it('includes prefix if set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: 'workspace/data',
      });

      const config = fs.getMountConfig();

      expect(config.prefix).toBe('workspace/data/');
    });

    it('excludes prefix if not set', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      const config = fs.getMountConfig();

      expect(config.prefix).toBeUndefined();
    });

    it('normalizes prefix with leading/trailing slashes', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: '/foo/bar/',
      });

      const config = fs.getMountConfig();

      expect(config.prefix).toBe('foo/bar/');
    });

    it('treats prefix "/" as no prefix (root-equivalent)', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: '/',
      });

      const config = fs.getMountConfig();

      expect(config.prefix).toBeUndefined();
    });

    it('treats empty string prefix as no prefix', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: '',
      });

      const config = fs.getMountConfig();

      expect(config.prefix).toBeUndefined();
    });

    it('includes owner if set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        owner: { uid: 2001, gid: 2002 },
      });

      const config = fs.getMountConfig();

      expect(config.owner).toEqual({ uid: 2001, gid: 2002 });
    });

    it('copies owner so later mutation cannot rewrite the mount config', () => {
      const owner = { uid: 2001, gid: 2002 };
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1', owner });

      const config = fs.getMountConfig();
      owner.uid = 9999;

      expect(config.owner).toEqual({ uid: 2001, gid: 2002 });
    });

    it('copies the owner ids from an owner backed by prototype getters', () => {
      class OwnerWithGetters {
        #uid: number;
        #gid: number;

        constructor(uid: number, gid: number) {
          this.#uid = uid;
          this.#gid = gid;
        }

        get uid() {
          return this.#uid;
        }

        get gid() {
          return this.#gid;
        }
      }

      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        owner: new OwnerWithGetters(2001, 2002),
      });

      const config = fs.getMountConfig();

      expect(config.owner).toEqual({ uid: 2001, gid: 2002 });
    });

    it('excludes owner if not set', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      const config = fs.getMountConfig();

      expect(config.owner).toBeUndefined();
    });
  });

  describe('getInfo()', () => {
    it('returns FilesystemInfo with all fields', () => {
      const fs = new S3Filesystem({
        id: 'test-id',
        bucket: 'my-bucket',
        region: 'us-west-2',
      });

      const info = fs.getInfo();

      expect(info.id).toBe('test-id');
      expect(info.name).toBe('S3Filesystem');
      expect(info.provider).toBe('s3');
      expect(info.status).toBe('pending');
      expect(info.icon).toBe('aws-s3');
    });

    it('metadata includes bucket and region', () => {
      const fs = new S3Filesystem({ bucket: 'my-bucket', region: 'eu-west-1' });

      const info = fs.getInfo();

      expect(info.metadata?.bucket).toBe('my-bucket');
      expect(info.metadata?.region).toBe('eu-west-1');
    });

    it('metadata includes endpoint if set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'http://minio:9000',
      });

      const info = fs.getInfo();

      expect(info.metadata?.endpoint).toBe('http://minio:9000');
    });

    it('metadata excludes endpoint if not set', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      const info = fs.getInfo();

      expect(info.metadata?.endpoint).toBeUndefined();
    });

    it('metadata includes prefix if set', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: 'workspace/data',
      });

      const info = fs.getInfo();

      expect(info.metadata?.prefix).toBe('workspace/data/');
    });
  });

  describe('getInstructions()', () => {
    it('returns description with bucket name', () => {
      const fs = new S3Filesystem({ bucket: 'my-bucket', region: 'us-east-1' });

      const instructions = fs.getInstructions();

      expect(instructions).toContain('my-bucket');
    });

    it('indicates read-only when set', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1', readOnly: true });

      const instructions = fs.getInstructions();

      expect(instructions).toContain('Read-only');
    });

    it('indicates persistent when writable', () => {
      const fs = new S3Filesystem({ bucket: 'test', region: 'us-east-1' });

      const instructions = fs.getInstructions();

      expect(instructions).toContain('Persistent');
    });
  });

  describe('S3 Client Configuration', () => {
    it('forcePathStyle defaults to true for custom endpoints', async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      const MockS3Client = vi.mocked(S3Client);
      MockS3Client.mockClear();

      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        endpoint: 'http://minio:9000',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      });

      // Trigger client creation
      try {
        await fs.readFile('test.txt');
      } catch {
        // Expected to fail (mock), but client should be created
      }

      // Verify S3Client was constructed with forcePathStyle: true
      expect(MockS3Client).toHaveBeenCalledWith(
        expect.objectContaining({
          forcePathStyle: true,
        }),
      );
    });

    it('creates client lazily on first operation', async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      const MockS3Client = vi.mocked(S3Client);

      // Clear any calls from previous tests
      MockS3Client.mockClear();

      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      });

      // Constructor should NOT create the S3 client
      expect(MockS3Client).not.toHaveBeenCalled();

      // Trigger an operation that uses the client
      try {
        await fs.readFile('test.txt');
      } catch {
        // Expected to fail (mock doesn't return data), but client should be created
      }

      // Now the client should have been created
      expect(MockS3Client).toHaveBeenCalled();
    });

    it('reuses client for subsequent operations', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'test',
        secretAccessKey: 'test',
      });

      // Subsequent .client accesses should return the cached instance
      const client1 = fs.client;
      const client2 = fs.client;

      expect(client1).toBe(client2);
    });

    it('passes sessionToken in credentials when provided', async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      const MockS3Client = vi.mocked(S3Client);
      MockS3Client.mockClear();

      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
        secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
        sessionToken: 'FwoGZXIvYXdzEBYaDH7EXAMPLE',
      });

      try {
        await fs.readFile('test.txt');
      } catch {
        // Expected to fail (mock), but client should be created
      }

      expect(MockS3Client).toHaveBeenCalledWith(
        expect.objectContaining({
          credentials: {
            accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
            secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
            sessionToken: 'FwoGZXIvYXdzEBYaDH7EXAMPLE',
          },
        }),
      );
    });

    it('omits sessionToken from credentials when not provided', async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      const MockS3Client = vi.mocked(S3Client);
      MockS3Client.mockClear();

      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        accessKeyId: 'key',
        secretAccessKey: 'secret',
      });

      try {
        await fs.readFile('test.txt');
      } catch {
        // Expected to fail (mock), but client should be created
      }

      expect(MockS3Client).toHaveBeenCalledWith(
        expect.objectContaining({
          credentials: {
            accessKeyId: 'key',
            secretAccessKey: 'secret',
          },
        }),
      );
    });

    it('uses SDK default credential chain when no credentials provided', async () => {
      const { S3Client } = await import('@aws-sdk/client-s3');
      const MockS3Client = vi.mocked(S3Client);
      MockS3Client.mockClear();

      // When no credentials provided, S3Filesystem should let the SDK
      // discover credentials from the environment automatically
      const fs = new S3Filesystem({
        bucket: 'public-bucket',
        region: 'us-east-1',
        // No accessKeyId/secretAccessKey
      });

      const config = fs.getMountConfig();

      // Mount config should not have credentials
      expect(config.accessKeyId).toBeUndefined();
      expect(config.secretAccessKey).toBeUndefined();

      // Trigger client creation to verify S3Client construction
      try {
        await fs.readFile('test.txt');
      } catch {
        // Expected to fail (mock), but client should be created
      }

      // Verify S3Client was constructed without credentials or signer
      const callArgs = MockS3Client.mock.calls[0]![0]!;
      expect(callArgs).not.toHaveProperty('credentials');
      expect(callArgs).not.toHaveProperty('signer');
    });
  });

  describe('Path Handling', () => {
    it('toKey adds prefix to paths', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: 'workspace',
      });

      // The prefix should be normalized and added to paths
      const info = fs.getInfo();
      expect(info.metadata?.prefix).toBe('workspace/');
    });

    it('toKey adds prefix to actual key construction', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: 'workspace',
      });

      // Access the private toKey method to verify prefix is applied
      const key = (fs as any).toKey('/myfile.txt');
      expect(key).toBe('workspace/myfile.txt');
    });

    it('toKey removes leading slashes from paths', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: '/foo/bar/',
      });

      // Prefix should be normalized to remove leading slashes
      const info = fs.getInfo();
      expect(info.metadata?.prefix).toBe('foo/bar/');
    });

    it('toKey strips leading slashes from paths', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
      });

      // Access the private toKey method to verify leading slash removal
      const key = (fs as any).toKey('/leading-slash.txt');
      expect(key).toBe('leading-slash.txt');

      // Multiple leading slashes
      const key2 = (fs as any).toKey('///multi-slash.txt');
      expect(key2).toBe('multi-slash.txt');
    });

    it('toKey resolves "." to empty string (root)', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
      });

      expect((fs as any).toKey('.')).toBe('');
      expect((fs as any).toKey('./')).toBe('');
      expect((fs as any).toKey('./subdir')).toBe('subdir');
    });

    it('toKey resolves "." with prefix to prefix root', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: 'workspace',
      });

      expect((fs as any).toKey('.')).toBe('workspace/');
      expect((fs as any).toKey('./')).toBe('workspace/');
      expect((fs as any).toKey('./file.txt')).toBe('workspace/file.txt');
    });

    it('toKey does not alter dotfiles', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
      });

      expect((fs as any).toKey('.hidden')).toBe('.hidden');
      expect((fs as any).toKey('.env')).toBe('.env');
      expect((fs as any).toKey('/.gitignore')).toBe('.gitignore');
    });
  });

  describe('Prefix Handling', () => {
    it('normalizes prefix - removes leading slashes', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: '/foo/bar',
      });

      const info = fs.getInfo();
      // Prefix should be normalized to "foo/bar/"
      expect(info.metadata?.prefix).toBe('foo/bar/');
    });

    it('normalizes prefix - removes trailing slashes', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: 'foo/bar/',
      });

      const info = fs.getInfo();
      // Prefix should be normalized to "foo/bar/"
      expect(info.metadata?.prefix).toBe('foo/bar/');
    });

    it('normalizes prefix - handles both', () => {
      const fs = new S3Filesystem({
        bucket: 'test',
        region: 'us-east-1',
        prefix: '//foo/bar//',
      });

      const info = fs.getInfo();
      expect(info.metadata?.prefix).toBe('foo/bar/');
    });
  });
});

describe('Credential resolution', () => {
  beforeEach(async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    vi.mocked(S3Client).mockClear();
  });

  it('uses credentials provider when provided', async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    const provider = vi.fn();
    const fs = new S3Filesystem({
      bucket: 'test',
      region: 'us-east-1',
      credentials: provider,
    });

    // Trigger client creation
    fs.client;

    expect(S3Client).toHaveBeenCalledWith(expect.objectContaining({ credentials: provider }));
  });

  it('uses static credentials when accessKeyId/secretAccessKey provided', async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    const fs = new S3Filesystem({
      bucket: 'test',
      region: 'us-east-1',
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
      sessionToken: 'TOKEN',
    });

    fs.client;

    expect(S3Client).toHaveBeenCalledWith(
      expect.objectContaining({
        credentials: {
          accessKeyId: 'AKID',
          secretAccessKey: 'SECRET',
          sessionToken: 'TOKEN',
        },
      }),
    );
  });

  it('uses SDK default credential chain when no credentials provided', async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    const fs = new S3Filesystem({
      bucket: 'test',
      region: 'us-east-1',
    });

    fs.client;

    const callArgs = vi.mocked(S3Client).mock.calls[0]![0]!;
    expect(callArgs).not.toHaveProperty('credentials');
    expect(callArgs).not.toHaveProperty('signer');
  });

  it('credentials option takes precedence over accessKeyId/secretAccessKey', async () => {
    const { S3Client } = await import('@aws-sdk/client-s3');
    const provider = vi.fn();
    const fs = new S3Filesystem({
      bucket: 'test',
      region: 'us-east-1',
      credentials: provider,
      accessKeyId: 'AKID',
      secretAccessKey: 'SECRET',
    });

    fs.client;

    expect(S3Client).toHaveBeenCalledWith(expect.objectContaining({ credentials: provider }));
  });
});

/**
 * SDK Operation Unit Tests
 *
 * These verify the correct AWS SDK commands are called with the right parameters,
 * error mapping (NoSuchKey → FileNotFoundError), prefix handling, MIME types, and pagination.
 *
 * Integration tests (real S3) are in index.integration.test.ts.
 */
describe('S3Filesystem SDK Operations', () => {
  let fs: S3Filesystem;
  let mockSend: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fs = new S3Filesystem({
      bucket: 'test-bucket',
      region: 'us-east-1',
      accessKeyId: 'test-key',
      secretAccessKey: 'test-secret',
    });
    // Set up mock client directly (avoids S3Client constructor issues with vi.mock)
    mockSend = vi.fn();
    (fs as any)._client = { send: mockSend };
    (fs as any).status = 'ready';
  });

  describe('readFile()', () => {
    it('returns Buffer by default', async () => {
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([104, 101, 108, 108, 111])) },
      });

      const result = await fs.readFile('/test.txt');

      expect(Buffer.isBuffer(result)).toBe(true);
      expect(result.toString()).toBe('hello');
    });

    it('returns string when encoding specified', async () => {
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([104, 105])) },
      });

      const result = await fs.readFile('/test.txt', { encoding: 'utf-8' });

      expect(typeof result).toBe('string');
      expect(result).toBe('hi');
    });

    it('throws FileNotFoundError on NoSuchKey', async () => {
      const error = new Error('NoSuchKey');
      (error as any).name = 'NoSuchKey';
      mockSend.mockRejectedValueOnce(error);

      await expect(fs.readFile('/missing.txt')).rejects.toThrow(/missing\.txt/);
    });

    it('throws FileNotFoundError when Body is empty', async () => {
      mockSend.mockResolvedValueOnce({ Body: null });

      await expect(fs.readFile('/empty.txt')).rejects.toThrow(/empty\.txt/);
    });

    it('throws FileNotFoundError for a trailing-slash directory path', async () => {
      // The directory marker is a real zero-byte object
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(new Uint8Array(0)) },
      });

      await expect(fs.readFile('/logs/', { encoding: 'utf-8' })).rejects.toThrow(/logs/);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('applies prefix to key', async () => {
      const { GetObjectCommand } = await import('@aws-sdk/client-s3');
      const prefixFs = new S3Filesystem({
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
        prefix: 'my-prefix',
      });
      const prefixSend = vi.fn();
      (prefixFs as any)._client = { send: prefixSend };
      (prefixFs as any).status = 'ready';
      prefixSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(new Uint8Array([1])) },
      });

      await prefixFs.readFile('/file.txt');

      expect(GetObjectCommand).toHaveBeenCalledWith({
        Bucket: 'test-bucket',
        Key: 'my-prefix/file.txt',
      });
    });

    it('re-throws non-NoSuchKey errors', async () => {
      mockSend.mockRejectedValueOnce(new Error('AccessDenied'));

      await expect(fs.readFile('/test.txt')).rejects.toThrow('AccessDenied');
    });
  });

  describe('writeFile()', () => {
    it('sends PutObjectCommand with string content', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      mockSend.mockResolvedValueOnce({});

      await fs.writeFile('/test.txt', 'hello world');

      expect(PutObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          Bucket: 'test-bucket',
          Key: 'test.txt',
          Body: Buffer.from('hello world', 'utf-8'),
          ContentType: 'text/plain',
        }),
      );
    });

    it('sends PutObjectCommand with Buffer content', async () => {
      mockSend.mockResolvedValueOnce({});

      const buf = Buffer.from([1, 2, 3]);
      await fs.writeFile('/data.bin', buf);

      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('detects MIME type from extension', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');

      mockSend.mockResolvedValueOnce({});
      await fs.writeFile('/page.html', '<html>');
      expect(PutObjectCommand).toHaveBeenCalledWith(expect.objectContaining({ ContentType: 'text/html' }));

      vi.mocked(PutObjectCommand).mockClear();
      mockSend.mockResolvedValueOnce({});
      await fs.writeFile('/data.json', '{}');
      expect(PutObjectCommand).toHaveBeenCalledWith(expect.objectContaining({ ContentType: 'application/json' }));

      vi.mocked(PutObjectCommand).mockClear();
      mockSend.mockResolvedValueOnce({});
      await fs.writeFile('/unknown.xyz', 'data');
      expect(PutObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({ ContentType: 'application/octet-stream' }),
      );
    });

    it('applies prefix to key', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      const prefixFs = new S3Filesystem({
        bucket: 'b',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
        prefix: 'pfx',
      });
      const pfxSend = vi.fn().mockResolvedValueOnce({});
      (prefixFs as any)._client = { send: pfxSend };
      (prefixFs as any).status = 'ready';

      await prefixFs.writeFile('/file.txt', 'data');

      expect(PutObjectCommand).toHaveBeenCalledWith(expect.objectContaining({ Key: 'pfx/file.txt' }));
    });
  });

  describe('appendFile()', () => {
    it('reads existing content then writes concatenated result', async () => {
      // First send: GetObjectCommand (read existing)
      mockSend.mockResolvedValueOnce({
        Body: { transformToByteArray: () => Promise.resolve(Buffer.from('hello ')) },
      });
      // Second send: PutObjectCommand (write result)
      mockSend.mockResolvedValueOnce({});

      await fs.appendFile('/test.txt', 'world');

      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('creates file if it does not exist', async () => {
      // First send: GetObjectCommand fails (file doesn't exist)
      const error = new Error('NoSuchKey');
      (error as any).name = 'NoSuchKey';
      mockSend.mockRejectedValueOnce(error);
      // Second send: PutObjectCommand (write new content)
      mockSend.mockResolvedValueOnce({});

      await fs.appendFile('/new.txt', 'content');

      expect(mockSend).toHaveBeenCalledTimes(2);
    });
  });

  describe('deleteFile()', () => {
    it('sends DeleteObjectCommand for files', async () => {
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');

      // First send: ListObjectsV2 for isDirectory check → not a directory
      mockSend.mockResolvedValueOnce({ Contents: [] });
      // Second send: DeleteObjectCommand
      mockSend.mockResolvedValueOnce({});

      await fs.deleteFile('/test.txt');

      expect(DeleteObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          Bucket: 'test-bucket',
          Key: 'test.txt',
        }),
      );
    });

    it('delegates to rmdir for directories', async () => {
      // isDirectory check → has contents (is directory)
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'dir/file.txt' }] });
      // rmdir recursive: ListObjectsV2
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'dir/file.txt' }] });
      // rmdir recursive: DeleteObjectsCommand
      mockSend.mockResolvedValueOnce({});

      await fs.deleteFile('/dir');

      expect(mockSend).toHaveBeenCalledTimes(3);
    });

    it('swallows errors with force option', async () => {
      // isDirectory check → not a directory
      mockSend.mockResolvedValueOnce({ Contents: [] });
      // DeleteObjectCommand fails
      mockSend.mockRejectedValueOnce(new Error('delete failed'));

      // Should not throw with force: true
      await expect(fs.deleteFile('/test.txt', { force: true })).resolves.not.toThrow();
    });

    it('throws on error without force option', async () => {
      // isDirectory check → not a directory
      mockSend.mockResolvedValueOnce({ Contents: [] });
      // DeleteObjectCommand fails with NoSuchKey (simulating AWS SDK error)
      const err = new Error('The specified key does not exist.');
      err.name = 'NoSuchKey';
      mockSend.mockRejectedValueOnce(err);

      await expect(fs.deleteFile('/test.txt')).rejects.toThrow(/test\.txt/);
    });
  });

  describe('copyFile()', () => {
    it('sends CopyObjectCommand with correct CopySource', async () => {
      const { CopyObjectCommand } = await import('@aws-sdk/client-s3');
      mockSend.mockResolvedValueOnce({});

      await fs.copyFile('/src.txt', '/dest.txt');

      expect(CopyObjectCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          Bucket: 'test-bucket',
          CopySource: 'test-bucket/src.txt',
          Key: 'dest.txt',
        }),
      );
    });

    it('throws FileNotFoundError when source missing', async () => {
      const err = new Error('The specified key does not exist.');
      err.name = 'NoSuchKey';
      mockSend.mockRejectedValueOnce(err);

      await expect(fs.copyFile('/missing.txt', '/dest.txt')).rejects.toThrow(/missing\.txt/);
    });
  });

  describe('moveFile()', () => {
    it('copies then deletes source', async () => {
      // CopyObjectCommand
      mockSend.mockResolvedValueOnce({});
      // DeleteObjectCommand (with force: true, so no throw on error)
      mockSend.mockResolvedValueOnce({});

      await fs.moveFile('/src.txt', '/dest.txt');

      expect(mockSend).toHaveBeenCalledTimes(2);
    });

    it('refuses to move a file onto itself', async () => {
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(DeleteObjectCommand).mockClear();
      mockSend.mockResolvedValue({});

      await expect(fs.moveFile('/a.txt', 'a.txt')).rejects.toMatchObject({ name: 'FileExistsError' });
      expect(DeleteObjectCommand).not.toHaveBeenCalled();
    });

    it('throws FileNotFoundError when only keys under the path exist', async () => {
      mockSend.mockRejectedValueOnce({ name: 'NotFound' }); // HeadObject: no file at this path
      mockSend.mockResolvedValue({ Contents: [{ Key: 'a/keep.txt' }] });

      await expect(fs.moveFile('/a', 'a')).rejects.toMatchObject({ name: 'FileNotFoundError' });
    });

    it('deletes only the source key when other keys share its prefix', async () => {
      const { DeleteObjectCommand, DeleteObjectsCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(DeleteObjectCommand).mockClear();
      vi.mocked(DeleteObjectsCommand).mockClear();
      mockSend.mockResolvedValue({ Contents: [{ Key: 'a/keep.txt' }] });

      await fs.moveFile('/a', '/z');

      expect(DeleteObjectsCommand).not.toHaveBeenCalled();
      expect(DeleteObjectCommand).toHaveBeenCalledExactlyOnceWith({ Bucket: 'test-bucket', Key: 'a' });
    });
  });

  describe('mkdir()', () => {
    it('writes a zero-byte directory marker so empty directories are visible', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(PutObjectCommand).mockClear();

      mockSend.mockRejectedValueOnce({ name: 'NotFound' }); // HeadObject: no file at this path
      mockSend.mockResolvedValueOnce({}); // PutObject: marker

      await fs.mkdir('/new-dir');

      const args = vi.mocked(PutObjectCommand).mock.calls[0]![0]!;
      expect(args.Bucket).toBe('test-bucket');
      expect(args.Key).toBe('new-dir/');
      expect((args.Body as Uint8Array).length).toBe(0);
    });

    it('normalizes trailing slashes in the marker key', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(PutObjectCommand).mockClear();

      mockSend.mockRejectedValueOnce({ name: 'NotFound' });
      mockSend.mockResolvedValueOnce({});

      await fs.mkdir('/nested/dir//');

      expect(vi.mocked(PutObjectCommand).mock.calls[0]![0]!.Key).toBe('nested/dir/');
    });

    it('does nothing for the root path', async () => {
      await fs.mkdir('/');

      expect(mockSend).not.toHaveBeenCalled();
    });

    it('throws FileExistsError when a file occupies the path', async () => {
      mockSend.mockResolvedValueOnce({ ContentLength: 5 }); // HeadObject: a file is there

      await expect(fs.mkdir('/thing')).rejects.toThrow(/thing/);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('writes one marker for a nested path', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(PutObjectCommand).mockClear();

      mockSend.mockRejectedValueOnce({ name: 'NotFound' });
      mockSend.mockResolvedValueOnce({});

      await fs.mkdir('/a/b');

      expect(vi.mocked(PutObjectCommand).mock.calls).toHaveLength(1);
      expect(vi.mocked(PutObjectCommand).mock.calls[0]![0]!.Key).toBe('a/b/');
    });

    it('still writes the marker when the existence probe is denied', async () => {
      const { PutObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(PutObjectCommand).mockClear();

      // HeadObject: write-only credentials answer 403 instead of 404
      mockSend.mockRejectedValueOnce({ name: 'AccessDenied', $metadata: { httpStatusCode: 403 } });
      mockSend.mockResolvedValueOnce({}); // PutObject: marker

      await fs.mkdir('/write-only');

      expect(vi.mocked(PutObjectCommand).mock.calls[0]![0]!.Key).toBe('write-only/');
      expect(fs.status).toBe('ready');
    });

    it('does nothing for the root path of a configured prefix', async () => {
      const prefixFs = new S3Filesystem({
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
        prefix: 'base',
      });
      (prefixFs as any)._client = { send: mockSend };
      (prefixFs as any).status = 'ready';

      await prefixFs.mkdir('/');

      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('rmdir()', () => {
    it('deletes the directory marker of an empty directory', async () => {
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(DeleteObjectCommand).mockClear();

      // readdir: only the directory marker itself
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'dir/', Size: 0 }], CommonPrefixes: [] });
      mockSend.mockResolvedValueOnce({}); // DeleteObject: marker

      await fs.rmdir('/dir');

      expect(DeleteObjectCommand).toHaveBeenCalledWith({ Bucket: 'test-bucket', Key: 'dir/' });
    });

    it('does nothing for the root path of a configured prefix', async () => {
      const { DeleteObjectCommand } = await import('@aws-sdk/client-s3');
      vi.mocked(DeleteObjectCommand).mockClear();
      const prefixFs = new S3Filesystem({
        bucket: 'test-bucket',
        region: 'us-east-1',
        accessKeyId: 'k',
        secretAccessKey: 's',
        prefix: 'base',
      });
      (prefixFs as any)._client = { send: mockSend };
      (prefixFs as any).status = 'ready';
      // readdir: empty mount root
      mockSend.mockResolvedValueOnce({ Contents: [], CommonPrefixes: [] });

      await prefixFs.rmdir('/');

      expect(DeleteObjectCommand).not.toHaveBeenCalled();
    });

    it('throws if non-recursive and directory is not empty', async () => {
      // readdir: ListObjectsV2 returns files
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'dir/file.txt', Size: 100 }],
        CommonPrefixes: [],
      });

      await expect(fs.rmdir('/dir')).rejects.toThrow('Directory not empty');
    });

    it('recursive deletes all objects with prefix', async () => {
      const { DeleteObjectsCommand } = await import('@aws-sdk/client-s3');

      // ListObjectsV2 returns objects
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'dir/a.txt' }, { Key: 'dir/b.txt' }],
      });
      // DeleteObjectsCommand
      mockSend.mockResolvedValueOnce({});

      await fs.rmdir('/dir', { recursive: true });

      expect(DeleteObjectsCommand).toHaveBeenCalledWith(
        expect.objectContaining({
          Bucket: 'test-bucket',
          Delete: {
            Objects: [{ Key: 'dir/a.txt' }, { Key: 'dir/b.txt' }],
          },
        }),
      );
    });

    it('handles pagination during recursive delete', async () => {
      // First page
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'dir/a.txt' }],
        NextContinuationToken: 'token1',
      });
      mockSend.mockResolvedValueOnce({}); // DeleteObjectsCommand
      // Second page
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'dir/b.txt' }],
      });
      mockSend.mockResolvedValueOnce({}); // DeleteObjectsCommand

      await fs.rmdir('/dir', { recursive: true });

      // 4 calls: list + delete + list + delete
      expect(mockSend).toHaveBeenCalledTimes(4);
    });
  });

  describe('readdir()', () => {
    it('returns files from Contents', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'file1.txt', Size: 100 },
          { Key: 'file2.js', Size: 200 },
        ],
        CommonPrefixes: [],
      });

      const entries = await fs.readdir('/');

      expect(entries).toEqual([
        { name: 'file1.txt', type: 'file', size: 100 },
        { name: 'file2.js', type: 'file', size: 200 },
      ]);
    });

    it('returns directories from CommonPrefixes', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [],
        CommonPrefixes: [{ Prefix: 'subdir/' }],
      });

      const entries = await fs.readdir('/');

      expect(entries).toEqual([{ name: 'subdir', type: 'directory' }]);
    });

    it('handles pagination with ContinuationToken', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'a.txt', Size: 1 }],
        NextContinuationToken: 'token1',
      });
      mockSend.mockResolvedValueOnce({
        Contents: [{ Key: 'b.txt', Size: 2 }],
      });

      const entries = await fs.readdir('/');

      expect(entries).toHaveLength(2);
      expect(entries[0]!.name).toBe('a.txt');
      expect(entries[1]!.name).toBe('b.txt');
    });

    it('filters by extension', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'file.txt', Size: 1 },
          { Key: 'file.js', Size: 2 },
          { Key: 'file.ts', Size: 3 },
        ],
      });

      const entries = await fs.readdir('/', { extension: '.ts' });

      expect(entries).toHaveLength(1);
      expect(entries[0]!.name).toBe('file.ts');
    });

    it('recognizes directory markers (trailing slash)', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'mydir/', Size: 0 },
          { Key: 'file.txt', Size: 100 },
        ],
      });

      const entries = await fs.readdir('/');

      expect(entries).toContainEqual({ name: 'mydir', type: 'directory' });
      expect(entries).toContainEqual({ name: 'file.txt', type: 'file', size: 100 });
    });

    it('rolls a nested directory marker up to its first segment', async () => {
      // A recursive listing has no delimiter, so a nested marker reaches Contents
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'a/b/', Size: 0 }], CommonPrefixes: [] });

      const entries = await fs.readdir('/');

      expect(entries).toEqual([{ name: 'a', type: 'directory' }]);
    });

    it('excludes directory markers from a recursive listing filtered by extension', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'notes/', Size: 0 },
          { Key: 'notes/a.md', Size: 1 },
        ],
      });

      const entries = await fs.readdir('/', { recursive: true, extension: '.md' });

      expect(entries).toEqual([{ name: 'notes/a.md', type: 'file', size: 1 }]);
    });

    it('skips empty relative paths and searchPrefix itself', async () => {
      mockSend.mockResolvedValueOnce({
        Contents: [
          { Key: 'dir/', Size: 0 }, // The searchPrefix itself
          { Key: 'dir/real-file.txt', Size: 50 },
        ],
      });

      const entries = await fs.readdir('/dir');

      // Should only have the real file, not the directory marker that equals searchPrefix
      expect(entries).toEqual([{ name: 'real-file.txt', type: 'file', size: 50 }]);
    });
  });

  describe('root path handling', () => {
    it('exists("/") returns true without API calls', async () => {
      mockSend.mockClear();
      const result = await fs.exists('/');
      expect(result).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('stat("/") returns directory stat', async () => {
      const stat = await fs.stat('/');
      expect(stat.type).toBe('directory');
      expect(stat.path).toBe('/');
    });

    it('isFile("/") returns false', async () => {
      const result = await fs.isFile('/');
      expect(result).toBe(false);
    });

    it('isDirectory("/") returns true', async () => {
      const result = await fs.isDirectory('/');
      expect(result).toBe(true);
    });

    it('exists(".") resolves to root and returns true', async () => {
      mockSend.mockClear();
      const result = await fs.exists('.');
      expect(result).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('stat(".") returns directory stat', async () => {
      const stat = await fs.stat('.');
      expect(stat.type).toBe('directory');
    });

    it('isDirectory(".") returns true', async () => {
      const result = await fs.isDirectory('.');
      expect(result).toBe(true);
    });

    it('isFile(".") returns false', async () => {
      const result = await fs.isFile('.');
      expect(result).toBe(false);
    });

    it('exists("./") resolves to root and returns true', async () => {
      mockSend.mockClear();
      const result = await fs.exists('./');
      expect(result).toBe(true);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('exists()', () => {
    it('returns true when file exists (HeadObject succeeds)', async () => {
      mockSend.mockResolvedValueOnce({}); // HeadObjectCommand succeeds

      const result = await fs.exists('/test.txt');

      expect(result).toBe(true);
    });

    it('returns true when directory exists (ListObjects has contents)', async () => {
      // HeadObject fails (not a file)
      const err = new Error('NotFound');
      err.name = 'NotFound';
      mockSend.mockRejectedValueOnce(err);
      // ListObjectsV2 finds contents (is a directory)
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'dir/file.txt' }] });

      const result = await fs.exists('/dir');

      expect(result).toBe(true);
    });

    it('returns false when nothing exists', async () => {
      // HeadObject fails
      const err = new Error('NotFound');
      err.name = 'NotFound';
      mockSend.mockRejectedValueOnce(err);
      // ListObjectsV2 finds nothing
      mockSend.mockResolvedValueOnce({ Contents: [] });

      const result = await fs.exists('/missing');

      expect(result).toBe(false);
    });
  });

  describe('stat()', () => {
    it('returns file stat from HeadObject', async () => {
      const lastMod = new Date('2024-01-15T10:30:00Z');
      mockSend.mockResolvedValueOnce({
        ContentLength: 1024,
        ContentType: 'text/plain',
        LastModified: lastMod,
      });

      const stat = await fs.stat('/docs/readme.txt');

      expect(stat).toEqual({
        name: 'readme.txt',
        path: '/docs/readme.txt',
        type: 'file',
        size: 1024,
        mimeType: 'text/plain',
        createdAt: lastMod,
        modifiedAt: lastMod,
      });
    });

    it('falls back to an extension-based MIME type when HeadObject has no ContentType', async () => {
      mockSend.mockResolvedValueOnce({
        ContentLength: 2048,
      });

      const stat = await fs.stat('/images/no-content-type.png');

      expect(stat.mimeType).toBe('image/png');
    });

    it('returns directory stat when file not found but prefix exists', async () => {
      // HeadObject fails
      const err = new Error('NotFound');
      err.name = 'NotFound';
      mockSend.mockRejectedValueOnce(err);
      // isDirectory: ListObjectsV2 finds contents
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'mydir/file.txt' }] });

      const stat = await fs.stat('/mydir');

      expect(stat.type).toBe('directory');
      expect(stat.name).toBe('mydir');
      expect(stat.size).toBe(0);
    });

    it('throws FileNotFoundError when nothing exists', async () => {
      // HeadObject fails
      const err = new Error('NotFound');
      err.name = 'NotFound';
      mockSend.mockRejectedValueOnce(err);
      // isDirectory: ListObjectsV2 finds nothing
      mockSend.mockResolvedValueOnce({ Contents: [] });

      await expect(fs.stat('/missing')).rejects.toThrow(/missing/);
    });

    it('treats a trailing slash as a directory even when a file has the same name', async () => {
      // isDirectory: ListObjectsV2 finds contents. No HeadObject is sent
      mockSend.mockResolvedValueOnce({ Contents: [{ Key: 'report/file.txt' }] });

      const stat = await fs.stat('/report/');

      expect(stat.type).toBe('directory');
      expect(stat.name).toBe('report');
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(await fs.isFile('/report/')).toBe(false);
    });
  });
});
