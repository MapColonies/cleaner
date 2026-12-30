import { faker } from '@faker-js/faker';
import type { TaskHandler as QueueClient } from '@map-colonies/mc-priority-queue';
import {
  type FsTilesDeletionParams,
  type RedisTilesDeletionParams,
  type S3TilesDeletionParams,
  SourceType,
  StorageProvider,
} from '@map-colonies/raster-shared';
import type { MetricValue, Registry } from 'prom-client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RecoverableError, UnrecoverableError, ValidationError } from '@src/cleaner/errors';
import type { IStorageProvider, StorageProviders } from '@src/cleaner/storageProviders';
import type { TaskContext } from '@src/cleaner/strategies/strategyFactory';
import { TilesDeletionStrategy } from '@src/cleaner/strategies/tilesDeletionStrategy';
import { createMockLogger, createMockStorageProvider, createMockStrategyConfig, createTestMetrics } from '../helpers/mocks';

const S3_BUCKET = 'test-bucket';
const FS_SUB_PATH = 'artifacts/tiles';

const JOB_ID = faker.string.uuid();
const TASK_ID = faker.string.uuid();
const TASK_CONTEXT: TaskContext = { jobId: JOB_ID, taskId: TASK_ID, jobType: 'Ingestion_Update', taskType: 'tiles-deletion' };

const s3Params: S3TilesDeletionParams = {
  storageProvider: 'S3',
  bucket: S3_BUCKET,
  tilesRelativePath: 'layer/v1',
  fileExtension: 'png',
  ranges: [{ zoom: 10, minX: 0, maxX: 1, minY: 0, maxY: 1 }],
};

const fsParams: FsTilesDeletionParams = {
  storageProvider: 'FS',
  subPath: FS_SUB_PATH,
  tilesRelativePath: s3Params.tilesRelativePath,
  fileExtension: s3Params.fileExtension,
  ranges: s3Params.ranges,
};

// Builds an expected tile path under the standard tilesRelativePath/fileExtension.
const tilePath = (z: number, x: number, y: number): string => `${s3Params.tilesRelativePath}/${z}/${x}/${y}.${s3Params.fileExtension}`;

describe('TilesDeletionStrategy', () => {
  let strategy: TilesDeletionStrategy;
  let MockS3Provider: Required<IStorageProvider<'S3'>>;
  let MockFsProvider: Required<IStorageProvider<'FS'>>;
  let mockUpdateProgress: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    MockS3Provider = createMockStorageProvider();
    MockFsProvider = createMockStorageProvider();
    mockUpdateProgress = vi.fn().mockResolvedValue(undefined);

    const storageProviders: StorageProviders = {
      [SourceType.FS]: MockFsProvider,
      [SourceType.S3]: MockS3Provider,
    };
    const queueClient = { updateProgress: mockUpdateProgress } as unknown as QueueClient;

    strategy = new TilesDeletionStrategy(
      createMockLogger(),
      createMockStrategyConfig(),
      storageProviders,
      queueClient,
      TASK_CONTEXT,
      createTestMetrics().metrics
    );
  });

  describe('#validate', () => {
    it('should validate and return S3 params', () => {
      expect(strategy.validate(s3Params)).toEqual(s3Params);
    });

    it('should validate and return FS params', () => {
      expect(strategy.validate(fsParams)).toEqual(fsParams);
    });

    it('should accept JPEG file extension', () => {
      const result = strategy.validate({ ...s3Params, fileExtension: 'jpeg' });
      expect(result).toMatchObject({ fileExtension: 'jpeg' });
    });

    it('should accept multiple ranges', () => {
      const ranges = [
        { zoom: 10, minX: 0, maxX: 5, minY: 0, maxY: 5 },
        { zoom: 11, minX: 0, maxX: 3, minY: 0, maxY: 3 },
      ];
      expect(strategy.validate({ ...s3Params, ranges })).toEqual({ ...s3Params, ranges });
    });

    it('should throw ValidationError when storageProvider is missing', () => {
      expect(() => strategy.validate({ ...s3Params, storageProvider: undefined })).toThrow(ValidationError);
    });

    it('should throw ValidationError for unsupported storageProvider value', () => {
      expect(() => strategy.validate({ ...s3Params, storageProvider: 'GCS' })).toThrow(ValidationError);
    });

    it('should throw ValidationError for empty ranges array', () => {
      expect(() => strategy.validate({ ...s3Params, ranges: [] })).toThrow(ValidationError);
    });

    it('should throw ValidationError for empty tilesRelativePath', () => {
      expect(() => strategy.validate({ ...s3Params, tilesRelativePath: '' })).toThrow(ValidationError);
    });

    it('should throw ValidationError when the S3 bucket is missing', () => {
      expect(() => strategy.validate({ ...s3Params, bucket: undefined })).toThrow(ValidationError);
    });

    it('should throw ValidationError when the FS subPath is missing', () => {
      expect(() => strategy.validate({ ...fsParams, subPath: undefined })).toThrow(ValidationError);
    });

    it('should throw ValidationError when params is null', () => {
      expect(() => strategy.validate(null)).toThrow(ValidationError);
    });
  });

  describe('#execute', () => {
    describe('target validation', () => {
      it('should throw UnrecoverableError when S3 storage target does not exist', async () => {
        vi.mocked(MockS3Provider.targetExists).mockResolvedValue(false);

        await expect(strategy.execute(s3Params)).rejects.toThrow(UnrecoverableError);
        expect(MockS3Provider.delete).not.toHaveBeenCalled();
      });

      it('should throw UnrecoverableError when FS storage target does not exist', async () => {
        vi.mocked(MockFsProvider.targetExists).mockResolvedValue(false);

        await expect(strategy.execute(fsParams)).rejects.toThrow(UnrecoverableError);
        expect(MockFsProvider.delete).not.toHaveBeenCalled();
      });

      it('should check targetExists with S3 bucket and tilesRelativePath as relativePath', async () => {
        await strategy.execute(s3Params);

        expect(MockS3Provider.targetExists).toHaveBeenCalledWith(S3_BUCKET, s3Params.tilesRelativePath);
      });

      it("should check targetExists with the task's own subPath and tilesRelativePath", async () => {
        await strategy.execute(fsParams);

        expect(MockFsProvider.targetExists).toHaveBeenCalledWith(FS_SUB_PATH, fsParams.tilesRelativePath);
      });

      it('should propagate an error thrown by the target existence check', async () => {
        const expectedError = new Error('EACCES');
        vi.mocked(MockS3Provider.targetExists).mockRejectedValue(expectedError);

        await expect(strategy.execute(s3Params)).rejects.toThrow(expectedError);
        expect(MockS3Provider.delete).not.toHaveBeenCalled();
      });
    });

    describe('provider routing', () => {
      it("should call S3 provider with the task's own bucket as storage target", async () => {
        await strategy.execute(s3Params);

        expect(MockS3Provider.delete).toHaveBeenCalledWith(S3_BUCKET, expect.any(Array));
        expect(MockFsProvider.delete).not.toHaveBeenCalled();
      });

      it("should call FS provider with the task's own subPath as storage target", async () => {
        await strategy.execute(fsParams);

        expect(MockFsProvider.delete).toHaveBeenCalledWith(FS_SUB_PATH, expect.any(Array));
        expect(MockS3Provider.delete).not.toHaveBeenCalled();
      });

      it('should throw UnrecoverableError for unknown provider', async () => {
        const unknownParams = { ...s3Params, storageProvider: 'UNKNOWN' } as unknown as S3TilesDeletionParams;

        await expect(strategy.execute(unknownParams)).rejects.toThrow(UnrecoverableError);
      });

      it('should throw UnrecoverableError when the provider is registered but resolves to undefined', async () => {
        const storageProviders: StorageProviders = {
          [SourceType.FS]: MockFsProvider,
          [SourceType.S3]: undefined,
        };
        strategy = new TilesDeletionStrategy(
          createMockLogger(),
          createMockStrategyConfig(),
          storageProviders,
          { updateProgress: mockUpdateProgress } as unknown as QueueClient,
          TASK_CONTEXT,
          createTestMetrics().metrics
        );

        await expect(strategy.execute(s3Params)).rejects.toThrow(UnrecoverableError);
        expect(MockS3Provider.targetExists).not.toHaveBeenCalled();
        expect(MockS3Provider.delete).not.toHaveBeenCalled();
      });
    });

    describe('tile path generation', () => {
      it('should generate paths in z/x/y order with correct format', async () => {
        await strategy.execute(s3Params);

        // range: minX=0,maxX=1 minY=0,maxY=1 → 4 tiles, x iterates outer
        expect(MockS3Provider.delete).toHaveBeenCalledWith(S3_BUCKET, [
          tilePath(10, 0, 0),
          tilePath(10, 0, 1),
          tilePath(10, 1, 0),
          tilePath(10, 1, 1),
        ]);
      });

      it('should use the specified file extension', async () => {
        const params: S3TilesDeletionParams = { ...s3Params, fileExtension: 'jpeg' };

        await strategy.execute(params);

        const [, paths] = vi.mocked(MockS3Provider.delete).mock.calls[0]!;
        expect(paths.every((p) => p.endsWith('.jpeg'))).toBe(true);
      });

      it('should concatenate tiles from multiple ranges of the same zoom', async () => {
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [
            { zoom: 5, minX: 0, maxX: 0, minY: 0, maxY: 0 },
            { zoom: 5, minX: 3, maxX: 3, minY: 0, maxY: 0 },
          ],
        };

        await strategy.execute(params);

        expect(MockS3Provider.delete).toHaveBeenCalledWith(S3_BUCKET, [tilePath(5, 0, 0), tilePath(5, 3, 0)]);
      });

      it('should offset x/y correctly when range does not start at 0', async () => {
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 7, minX: 3, maxX: 4, minY: 8, maxY: 9 }],
        };

        await strategy.execute(params);

        expect(MockS3Provider.delete).toHaveBeenCalledWith(S3_BUCKET, [tilePath(7, 3, 8), tilePath(7, 3, 9), tilePath(7, 4, 8), tilePath(7, 4, 9)]);
      });
    });

    describe('REDIS provider', () => {
      const redisParams: RedisTilesDeletionParams = {
        storageProvider: StorageProvider.REDIS,
        prefix: 'test-Orthophoto-redis_WorldCRS84',
        ranges: [{ zoom: 3, minX: 1, maxX: 2, minY: 5, maxY: 6 }],
      };
      let MockRedisProvider: IStorageProvider<'REDIS'>;

      const buildStrategy = (storageProviders: StorageProviders): TilesDeletionStrategy => {
        const queueClient = { updateProgress: mockUpdateProgress } as unknown as QueueClient;
        return new TilesDeletionStrategy(
          createMockLogger(),
          createMockStrategyConfig(),
          storageProviders,
          queueClient,
          TASK_CONTEXT,
          createTestMetrics().metrics
        );
      };

      beforeEach(() => {
        MockRedisProvider = createMockStorageProvider({ targetExists: false });
      });

      it('should delete redis tile keys with the prefix as storage target', async () => {
        vi.mocked(MockRedisProvider.delete).mockResolvedValue({ failures: new Map(), deletedCount: 4 });
        const redisStrategy = buildStrategy({ [StorageProvider.REDIS]: MockRedisProvider });

        await expect(redisStrategy.execute(redisParams)).resolves.toBeUndefined();

        expect(MockRedisProvider.delete).toHaveBeenCalledWith(redisParams.prefix, [
          `${redisParams.prefix}-3-1-5`,
          `${redisParams.prefix}-3-1-6`,
          `${redisParams.prefix}-3-2-5`,
          `${redisParams.prefix}-3-2-6`,
        ]);
      });

      it('should skip the target existence check when the provider does not implement it', async () => {
        vi.mocked(MockRedisProvider.delete).mockResolvedValue({ failures: new Map(), deletedCount: 0 });
        const redisStrategy = buildStrategy({ [StorageProvider.REDIS]: MockRedisProvider });

        await expect(redisStrategy.execute(redisParams)).resolves.toBeUndefined();

        expect(MockRedisProvider.delete).toHaveBeenCalledTimes(1);
      });

      it('should still enforce targetExists for S3', async () => {
        vi.mocked(MockS3Provider.targetExists).mockResolvedValue(false);
        const s3Strategy = buildStrategy({ [StorageProvider.S3]: MockS3Provider });

        await expect(s3Strategy.execute(s3Params)).rejects.toThrow(UnrecoverableError);
      });

      it('should throw UnrecoverableError when the redis provider is not registered', async () => {
        const redisStrategy = buildStrategy({});

        await expect(redisStrategy.execute(redisParams)).rejects.toThrow(UnrecoverableError);
      });
    });

    describe('progress reporting', () => {
      it('should call updateProgress mid-stream for large tile sets without ever setting 100', async () => {
        // batchSize=100, concurrency=2 → flush after 200 tiles, then final flush for remainder
        // 14 * 15 = 210 tiles
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 13, minY: 0, maxY: 14 }],
        };

        await strategy.execute(params);

        expect(mockUpdateProgress).toHaveBeenCalledTimes(1);
        expect(mockUpdateProgress).not.toHaveBeenCalledWith(JOB_ID, TASK_ID, 100);
      });

      it('should report the percentage of tiles processed so far', async () => {
        // batchSize=100, concurrency=2 → flush + progress report after the first 200 of 210 tiles
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 13, minY: 0, maxY: 14 }],
        };

        await strategy.execute(params);

        expect(mockUpdateProgress).toHaveBeenCalledWith(JOB_ID, TASK_ID, Math.round((200 / 210) * 100));
      });

      it('should report progress once per completed concurrency window', async () => {
        // 420 tiles → two full windows of 200, then a trailing batch of 20
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 20, minY: 0, maxY: 19 }],
        };

        await strategy.execute(params);

        expect(mockUpdateProgress).toHaveBeenCalledTimes(2);
        expect(mockUpdateProgress).toHaveBeenNthCalledWith(1, JOB_ID, TASK_ID, Math.round((200 / 420) * 100));
        expect(mockUpdateProgress).toHaveBeenNthCalledWith(2, JOB_ID, TASK_ID, Math.round((400 / 420) * 100));
      });

      it('should not report progress for a tile set smaller than one concurrency window', async () => {
        await strategy.execute(s3Params);

        expect(mockUpdateProgress).not.toHaveBeenCalled();
      });

      it('should not flush an empty trailing batch when the tile count divides evenly', async () => {
        // 200 tiles = exactly batchSize (100) × concurrency (2) → one window, no remainder
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 9, minY: 0, maxY: 19 }],
        };

        await strategy.execute(params);

        expect(MockS3Provider.delete).toHaveBeenCalledTimes(2);
        expect(mockUpdateProgress).toHaveBeenCalledTimes(1);
        expect(mockUpdateProgress).toHaveBeenCalledWith(JOB_ID, TASK_ID, 100);
      });

      it('should pass the correct jobId and taskId on mid-stream updates', async () => {
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 13, minY: 0, maxY: 14 }],
        };

        await strategy.execute(params);

        expect(mockUpdateProgress).toHaveBeenCalledWith(JOB_ID, TASK_ID, expect.any(Number));
      });

      it('should not call updateProgress when retryable failures occur', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['AccessDenied', { count: 1, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).rejects.toThrow(RecoverableError);

        expect(mockUpdateProgress).not.toHaveBeenCalled();
      });

      it('should not call updateProgress when only not-found failures occur', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['NoSuchKey', { count: 1, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).resolves.toBeUndefined();
        expect(mockUpdateProgress).not.toHaveBeenCalled();
      });
    });

    describe('failure handling', () => {
      it('should throw RecoverableError when provider returns fatal failed paths', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['AccessDenied', { count: 1, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).rejects.toThrow(RecoverableError);
      });

      it('should include fatal failed count in RecoverableError message', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['AccessDenied', { count: 2, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).rejects.toThrow(/Failed to delete 2/);
      });

      it('should include grouped reason counts in RecoverableError message', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([
            ['EACCES', { count: 2, sample: tilePath(10, 0, 0) }],
            ['AccessDenied', { count: 1, sample: tilePath(10, 1, 0) }],
          ]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).rejects.toThrow(/Reasons: EACCES=2, AccessDenied=1/);
      });

      it('should exclude not-found reasons from the RecoverableError reason summary', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([
            ['NoSuchKey', { count: 1, sample: tilePath(10, 0, 0) }],
            ['AccessDenied', { count: 1, sample: tilePath(10, 0, 1) }],
          ]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).rejects.toThrow(/Failed to delete 1.*Reasons: AccessDenied=1/);
      });

      it('should include path and reason in the failure sample', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['AccessDenied', { count: 1, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).rejects.toThrow(/layer\/v1\/10\/0\/0\.png \(AccessDenied\)/);
      });

      it('should resolve successfully when all failures are not-found (ENOENT)', async () => {
        vi.mocked(MockFsProvider.delete).mockResolvedValue({
          failures: new Map([['ENOENT', { count: 1, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 3,
        });

        await expect(strategy.execute(fsParams)).resolves.toBeUndefined();
      });

      it('should resolve successfully when all failures are not-found (NoSuchKey)', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['NoSuchKey', { count: 1, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 0,
        });

        await expect(strategy.execute(s3Params)).resolves.toBeUndefined();
      });

      it('should resolve successfully when provider returns no failed paths', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({ failures: new Map(), deletedCount: 4 });

        await expect(strategy.execute(s3Params)).resolves.toBeUndefined();
      });

      it('should throw RecoverableError when a batch rejects entirely (hard failure)', async () => {
        vi.mocked(MockS3Provider.delete).mockRejectedValue(new Error('S3 connection lost'));

        await expect(strategy.execute(s3Params)).rejects.toThrow(RecoverableError);
      });

      it('should count all paths in a hard-rejected batch as failed', async () => {
        // s3Params has 4 tiles (2×2); all 4 must surface in the error when the batch rejects
        vi.mocked(MockS3Provider.delete).mockRejectedValue(new Error('S3 connection lost'));

        await expect(strategy.execute(s3Params)).rejects.toThrow(/Failed to delete 4/);
      });

      it('should tag hard-rejected batch failures with the thrown error message as reason', async () => {
        vi.mocked(MockS3Provider.delete).mockRejectedValue(new Error('S3 connection lost'));

        await expect(strategy.execute(s3Params)).rejects.toThrow(/S3 connection lost/);
      });

      it('should aggregate hard failures of the same reason across concurrent batches', async () => {
        // 200 tiles → two batches of 100, both rejecting with the same error
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 9, minY: 0, maxY: 19 }],
        };
        vi.mocked(MockS3Provider.delete).mockRejectedValue(new Error('S3 connection lost'));

        // count is the sum of both batches, sample comes from the first batch that failed
        await expect(strategy.execute(params)).rejects.toThrow(
          `Failed to delete 200 tiles. Reasons: S3 connection lost=200. Samples: ${tilePath(5, 0, 0)} (S3 connection lost)`
        );
      });

      it('should aggregate hard failures of different reasons across concurrent batches', async () => {
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 9, minY: 0, maxY: 19 }],
        };
        vi.mocked(MockS3Provider.delete).mockRejectedValueOnce(new Error('first down')).mockRejectedValueOnce(new Error('second down'));

        await expect(strategy.execute(params)).rejects.toThrow(/Reasons: first down=100, second down=100/);
      });

      it('should surface both soft failures and hard rejections from the same flush', async () => {
        const params: S3TilesDeletionParams = {
          ...s3Params,
          ranges: [{ zoom: 5, minX: 0, maxX: 9, minY: 0, maxY: 19 }],
        };
        vi.mocked(MockS3Provider.delete)
          .mockResolvedValueOnce({ failures: new Map([['AccessDenied', { count: 3, sample: tilePath(5, 0, 0) }]]), deletedCount: 0 })
          .mockRejectedValueOnce(new Error('S3 connection lost'));

        // reasons are ordered by descending count
        await expect(strategy.execute(params)).rejects.toThrow(/Failed to delete 103 tiles\. Reasons: S3 connection lost=100, AccessDenied=3/);
      });

      it('should tag hard-rejected batches with the errno code when the thrown error carries one', async () => {
        vi.mocked(MockFsProvider.delete).mockRejectedValue(Object.assign(new Error('permission denied'), { code: 'EACCES' }));

        await expect(strategy.execute(fsParams)).rejects.toThrow(/Reasons: EACCES=4/);
      });

      it('should treat a hard-rejected batch tagged ENOENT as missing tiles rather than a retryable failure', async () => {
        vi.mocked(MockFsProvider.delete).mockRejectedValue(Object.assign(new Error('no such file'), { code: 'ENOENT' }));

        await expect(strategy.execute(fsParams)).resolves.toBeUndefined();
      });
    });

    describe('deleted count reporting', () => {
      let mockLogger: ReturnType<typeof createMockLogger>;

      function buildStrategyWithLogger(batchSize = 100): TilesDeletionStrategy {
        mockLogger = createMockLogger();
        const storageProviders: StorageProviders = { [SourceType.S3]: MockS3Provider };
        const queueClient = { updateProgress: mockUpdateProgress } as unknown as QueueClient;
        const config = createMockStrategyConfig({
          'strategies.tilesDeletion.batchSize': batchSize,
          'strategies.tilesDeletion.concurrency': 2,
        });
        return new TilesDeletionStrategy(mockLogger, config, storageProviders, queueClient, TASK_CONTEXT, createTestMetrics().metrics);
      }

      it('should report the count the provider observed rather than the number of tiles attempted', async () => {
        // s3Params spans 4 tiles; the store reports only 2 existed
        vi.mocked(MockS3Provider.delete).mockResolvedValue({ failures: new Map(), deletedCount: 2 });

        await buildStrategyWithLogger().execute(s3Params);

        expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Tiles deletion completed successfully', deletedCount: 2 }));
      });

      it('should log failed and not-found tile counts separately in progress', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([
            ['NoSuchKey', { count: 2, sample: tilePath(10, 0, 0) }],
            ['AccessDenied', { count: 1, sample: tilePath(10, 0, 1) }],
          ]),
          deletedCount: 1,
        });

        await expect(buildStrategyWithLogger().execute(s3Params)).rejects.toThrow(RecoverableError);

        expect(mockLogger.info).toHaveBeenCalledWith(
          expect.objectContaining({ msg: 'Tiles deletion progress', deletionProgress: '4/4', failedTiles: 1, notFoundTiles: 2 })
        );
      });

      it('should sum the observed count across batches', async () => {
        // batchSize 1 over a 2x2 range → four delete calls
        vi.mocked(MockS3Provider.delete)
          .mockResolvedValueOnce({ failures: new Map(), deletedCount: 1 })
          .mockResolvedValueOnce({ failures: new Map(), deletedCount: 1 })
          .mockResolvedValue({ failures: new Map(), deletedCount: 0 });

        await buildStrategyWithLogger(1).execute(s3Params);

        expect(vi.mocked(MockS3Provider.delete)).toHaveBeenCalledTimes(4);
        expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Tiles deletion completed successfully', deletedCount: 2 }));
      });

      it('should report zero deletions when the store found nothing, which is the wrong-prefix signal', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({ failures: new Map(), deletedCount: 0 });

        await buildStrategyWithLogger().execute(s3Params);

        expect(mockLogger.info).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Tiles deletion completed successfully', deletedCount: 0 }));
      });

      it('should count a hard-rejected batch as zero deletions', async () => {
        // batchSize 1, concurrency 2: the first window has one success and one rejection.
        vi.mocked(MockS3Provider.delete)
          .mockResolvedValueOnce({ failures: new Map(), deletedCount: 1 })
          .mockRejectedValueOnce(new Error('S3 connection lost'))
          .mockResolvedValue({ failures: new Map(), deletedCount: 1 });

        await expect(buildStrategyWithLogger(1).execute(s3Params)).rejects.toThrow(RecoverableError);

        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Tiles deletion partially failed', deletedCount: 3 }));
      });

      it('should report the observed count in the partial-failure log too', async () => {
        vi.mocked(MockS3Provider.delete)
          .mockResolvedValueOnce({ failures: new Map(), deletedCount: 0 })
          .mockResolvedValue({ failures: new Map([['AccessDenied', { count: 1, sample: tilePath(10, 0, 0) }]]), deletedCount: 0 });

        await expect(buildStrategyWithLogger(1).execute(s3Params)).rejects.toThrow(RecoverableError);

        expect(mockLogger.error).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Tiles deletion partially failed', deletedCount: 0 }));
      });

      it('should report the not-found tile count, not the number of not-found reasons', async () => {
        vi.mocked(MockS3Provider.delete).mockResolvedValue({
          failures: new Map([['NoSuchKey', { count: 3, sample: tilePath(10, 0, 0) }]]),
          deletedCount: 1,
        });

        await buildStrategyWithLogger().execute(s3Params);

        expect(mockLogger.warn).toHaveBeenCalledWith(
          expect.objectContaining({
            msg: 'Tiles deletion completed with missing tiles',
            totalTiles: 4,
            notFoundCount: 3,
            deletedCount: 1,
            allTilesMissing: false,
          })
        );
      });
    });
  });
  describe('metrics', () => {
    let registry: Registry;
    const getValues = async (name: string): Promise<MetricValue<string>[]> => (await registry.getSingleMetric(name)?.get())?.values ?? [];

    // zoom 10 spans 4 tiles and zoom 11 one tile; batchSize 3 would mix them if batches crossed zooms.
    const multiZoomParams: S3TilesDeletionParams = {
      ...s3Params,
      ranges: [
        { zoom: 10, minX: 0, maxX: 1, minY: 0, maxY: 1 },
        { zoom: 11, minX: 0, maxX: 0, minY: 0, maxY: 0 },
      ],
    };

    const buildStrategyWithMetrics = (): TilesDeletionStrategy => {
      const testMetrics = createTestMetrics();
      registry = testMetrics.registry;
      const storageProviders: StorageProviders = { [SourceType.S3]: MockS3Provider };
      const queueClient = { updateProgress: mockUpdateProgress } as unknown as QueueClient;
      const config = createMockStrategyConfig({ 'strategies.tilesDeletion.batchSize': 3, 'strategies.tilesDeletion.concurrency': 2 });
      return new TilesDeletionStrategy(createMockLogger(), config, storageProviders, queueClient, TASK_CONTEXT, testMetrics.metrics);
    };

    beforeEach(() => {
      vi.mocked(MockS3Provider.delete).mockImplementation(async (_target, paths) =>
        Promise.resolve({ failures: new Map(), deletedCount: paths.length })
      );
    });

    it('never mixes zoom levels in one batch', async () => {
      await buildStrategyWithMetrics().execute(multiZoomParams);

      const batches = vi.mocked(MockS3Provider.delete).mock.calls.map(([, paths]) => paths);
      expect(batches).toEqual([[tilePath(10, 0, 0), tilePath(10, 0, 1), tilePath(10, 1, 0)], [tilePath(10, 1, 1)], [tilePath(11, 0, 0)]]);
    });

    it('groups interleaved zoom ranges so batches stay full', async () => {
      // Producers interleave zooms across many small ranges; cutting at every zoom change would send 4 batches.
      const interleavedParams: S3TilesDeletionParams = {
        ...s3Params,
        ranges: [
          { zoom: 10, minX: 0, maxX: 0, minY: 0, maxY: 1 },
          { zoom: 11, minX: 0, maxX: 0, minY: 0, maxY: 0 },
          { zoom: 10, minX: 1, maxX: 1, minY: 0, maxY: 0 },
          { zoom: 11, minX: 1, maxX: 1, minY: 0, maxY: 0 },
        ],
      };

      await buildStrategyWithMetrics().execute(interleavedParams);

      const batches = vi.mocked(MockS3Provider.delete).mock.calls.map(([, paths]) => paths);
      expect(batches).toEqual([
        [tilePath(10, 0, 0), tilePath(10, 0, 1), tilePath(10, 1, 0)],
        [tilePath(11, 0, 0), tilePath(11, 1, 0)],
      ]);
    });

    it('records deleted tiles per zoom and in total, and one duration per batch', async () => {
      await buildStrategyWithMetrics().execute(multiZoomParams);

      expect(await getValues('cleaner_tiles_deleted_by_zoom_total')).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 4, labels: { storage_provider: 'S3', zoom: '10' } },
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 1, labels: { storage_provider: 'S3', zoom: '11' } },
      ]);
      expect(await getValues('cleaner_objects_deleted_total')).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 5, labels: { strategy: 'tiles_deletion', storage_provider: 'S3' } },
      ]);
      const batchCount = (await getValues('cleaner_delete_batch_duration_seconds')).find(
        (v) => (v as { metricName?: string }).metricName === 'cleaner_delete_batch_duration_seconds_count'
      );
      expect(batchCount?.value).toBe(3);
    });

    it('records a rejected batch as failures of its whole size under the mapped reason', async () => {
      vi.mocked(MockS3Provider.delete).mockRejectedValueOnce(Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }));

      await expect(buildStrategyWithMetrics().execute(multiZoomParams)).rejects.toThrow(RecoverableError);

      expect(await getValues('cleaner_objects_failed_total')).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 3, labels: { strategy: 'tiles_deletion', storage_provider: 'S3', reason: 'connection' } },
      ]);
      expect((await getValues('cleaner_objects_deleted_total'))[0]?.value).toBe(2);
    });

    it('counts missing tiles as not-found, not as failures', async () => {
      vi.mocked(MockS3Provider.delete).mockResolvedValueOnce({
        failures: new Map([['NoSuchKey', { count: 2, sample: tilePath(10, 0, 0) }]]),
        deletedCount: 1,
      });

      await buildStrategyWithMetrics().execute(multiZoomParams);

      expect(await getValues('cleaner_objects_not_found_total')).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 2, labels: { strategy: 'tiles_deletion', storage_provider: 'S3' } },
      ]);
      expect(await getValues('cleaner_objects_failed_total')).toEqual([]);
    });

    it('keeps real failures in the failed counter when mixed with missing tiles', async () => {
      vi.mocked(MockS3Provider.delete).mockResolvedValueOnce({
        failures: new Map([
          ['NoSuchKey', { count: 1, sample: tilePath(10, 0, 0) }],
          ['NoSuchBucket', { count: 2, sample: tilePath(10, 0, 1) }],
        ]),
        deletedCount: 0,
      });

      await expect(buildStrategyWithMetrics().execute(multiZoomParams)).rejects.toThrow(RecoverableError);

      expect((await getValues('cleaner_objects_not_found_total'))[0]?.value).toBe(1);
      expect(await getValues('cleaner_objects_failed_total')).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 2, labels: { strategy: 'tiles_deletion', storage_provider: 'S3', reason: 'bucket_not_found' } },
      ]);
    });
  });

  describe('cancellation', () => {
    // batchSize=100, concurrency=2 → one delete round is 200 tiles; 420 tiles → rounds of 200, 200 and 20.
    const threeRounds: S3TilesDeletionParams = { ...s3Params, ranges: [{ zoom: 5, minX: 0, maxX: 20, minY: 0, maxY: 19 }] };

    function strategyWithSignal(signal: AbortSignal): TilesDeletionStrategy {
      const storageProviders: StorageProviders = { [SourceType.FS]: MockFsProvider, [SourceType.S3]: MockS3Provider };
      const queueClient = { updateProgress: mockUpdateProgress } as unknown as QueueClient;
      return new TilesDeletionStrategy(
        createMockLogger(),
        createMockStrategyConfig(),
        storageProviders,
        queueClient,
        { ...TASK_CONTEXT, signal },
        createTestMetrics().metrics
      );
    }

    it('should delete nothing when the task is already cancelled', async () => {
      const controller = new AbortController();
      const reason = new Error('job aborted');
      controller.abort(reason);

      await expect(strategyWithSignal(controller.signal).execute(threeRounds)).rejects.toBe(reason);

      expect(MockS3Provider.delete).not.toHaveBeenCalled();
    });

    it('should finish the delete round in flight and start no new one once cancelled', async () => {
      const controller = new AbortController();
      const reason = new Error('job aborted');
      vi.mocked(MockS3Provider.delete).mockImplementation(async () => {
        controller.abort(reason);
        return Promise.resolve({ failures: new Map(), deletedCount: 0 });
      });

      await expect(strategyWithSignal(controller.signal).execute(threeRounds)).rejects.toBe(reason);

      // The first round's 2 batches were already running when the signal fired; they complete, nothing more starts.
      expect(MockS3Provider.delete).toHaveBeenCalledTimes(2);
    });

    it('should not delete the last partial round once cancelled during the last full round', async () => {
      const controller = new AbortController();
      const reason = new Error('job aborted');
      let deletes = 0;
      vi.mocked(MockS3Provider.delete).mockImplementation(async () => {
        deletes++;
        if (deletes === 3) {
          controller.abort(reason);
        }
        return Promise.resolve({ failures: new Map(), deletedCount: 0 });
      });

      await expect(strategyWithSignal(controller.signal).execute(threeRounds)).rejects.toBe(reason);

      // Rounds 1 and 2 (4 batches) run; the trailing 20 tiles are not deleted.
      expect(MockS3Provider.delete).toHaveBeenCalledTimes(4);
    });
  });
});
