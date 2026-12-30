/* eslint-disable @typescript-eslint/unbound-method */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { TaskHandler as QueueClient, TaskCancelledError } from '@map-colonies/mc-priority-queue';
import type { Registry } from 'prom-client';
import { StrategyFactory, StrategyName } from '@src/cleaner/strategies';
import { TaskPoller } from '@src/worker/taskPoller';
import type { PollingPairConfig } from '@src/cleaner/types';
import { ErrorHandler, UnrecoverableError } from '@src/cleaner/errors';
import type { JobTrackerClient } from '@src/cleaner/httpClients';
import { TaskOutcome } from '@src/cleaner/metrics';
import {
  createMockQueueClient,
  createMockStrategyFactory,
  createMockErrorHandler,
  createMockJobTrackerClient,
  createTaskPoller,
  createTestMetrics,
  buildMockStrategy,
} from './helpers/mocks';
import { buildTask, buildPair } from './helpers/fakes';

describe('TaskPoller', () => {
  let queueClient: QueueClient;
  let strategyFactory: StrategyFactory;
  let errorHandler: ErrorHandler;
  let jobTrackerClient: JobTrackerClient;
  let pollingPairs: PollingPairConfig[];
  let poller: TaskPoller;
  let registry: Registry;

  const stopOnAck = () =>
    vi.mocked(queueClient.ack).mockImplementation(async () => {
      await poller.stop();
    });
  const stopOnReject = () =>
    vi.mocked(queueClient.reject).mockImplementation(async () => {
      await poller.stop();
    });
  const stopOnDequeue = () =>
    vi.mocked(queueClient.dequeue).mockImplementation(async () => {
      await poller.stop();
      return null;
    });

  beforeEach(() => {
    queueClient = createMockQueueClient();
    strategyFactory = createMockStrategyFactory();
    errorHandler = createMockErrorHandler();
    jobTrackerClient = createMockJobTrackerClient();
    pollingPairs = [buildPair({ maxAttempts: 5 })];
    const testMetrics = createTestMetrics();
    registry = testMetrics.registry;
    poller = createTaskPoller({ queueClient, strategyFactory, errorHandler, pollingPairs, jobTrackerClient, metrics: testMetrics.metrics });
  });

  describe('stop()', () => {
    it('resolves immediately and is idempotent', async () => {
      await expect(poller.stop()).resolves.toBeUndefined();
      expect(poller['shouldStop']).toBe(true);
    });
  });

  describe('start()', () => {
    it('resets shouldStop so polling resumes after a prior stop()', async () => {
      const task = buildTask({ attempts: 1 });
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(buildMockStrategy());
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnAck();

      await poller.start();

      expect(queueClient.ack).toHaveBeenCalledWith(task.jobId, task.id);
      expect(jobTrackerClient.notify).toHaveBeenCalledWith(task.id);
    });
  });

  describe('poll loop', () => {
    it('exits cleanly without processing when no task is found', async () => {
      stopOnDequeue();

      await poller.start();

      expect(queueClient.ack).not.toHaveBeenCalled();
      expect(queueClient.reject).not.toHaveBeenCalled();
      expect(strategyFactory.resolveWithContext).not.toHaveBeenCalled();
      expect(jobTrackerClient.notify).not.toHaveBeenCalled();
    });

    it('resolveWithContext → validate → execute → ack on the success path', async () => {
      const [pair] = pollingPairs;
      const params = { key: 'value' };
      const validated = { validated: true };
      const task = buildTask({ type: pair?.taskType, parameters: params, attempts: 1 });
      const strategy = buildMockStrategy();
      vi.mocked(strategy.validate).mockReturnValue(validated);
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnAck();

      await poller.start();

      expect(strategyFactory.resolveWithContext).toHaveBeenCalledWith({
        jobId: task.jobId,
        taskId: task.id,
        jobType: pair?.jobType,
        taskType: pair?.taskType,
      });
      expect(strategy.validate).toHaveBeenCalledWith(params);
      expect(strategy.execute).toHaveBeenCalledWith(validated);
      expect(queueClient.ack).toHaveBeenCalledWith(task.jobId, task.id);
      expect(queueClient.reject).not.toHaveBeenCalled();
      expect(jobTrackerClient.notify).toHaveBeenCalledWith(task.id);
    });

    it("passes the task's abort signal to the strategy in its context", async () => {
      const task = buildTask({ attempts: 1 });
      const { signal } = new AbortController();
      vi.mocked(queueClient.getSignal).mockReturnValue(signal);
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(buildMockStrategy());
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnAck();

      await poller.start();

      expect(queueClient.getSignal).toHaveBeenCalledWith(task.id);
      expect(strategyFactory.resolveWithContext).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id, signal }));
    });

    it('skips an erroring pair and continues to the next', async () => {
      pollingPairs = [buildPair({ jobType: 'Job_A', taskType: 'task-a' }), buildPair({ jobType: 'Job_B', taskType: 'task-b' })];
      poller = createTaskPoller({ queueClient, strategyFactory, errorHandler, pollingPairs, jobTrackerClient });

      const task = buildTask({ attempts: 1 });
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(buildMockStrategy());
      vi.mocked(queueClient.dequeue).mockRejectedValueOnce(new Error('Network failure')).mockResolvedValueOnce(task);
      stopOnAck();

      await poller.start();

      expect(queueClient.ack).toHaveBeenCalledWith(task.jobId, task.id);
      expect(jobTrackerClient.notify).toHaveBeenCalledWith(task.id);
    });

    it('stops iterating pairs mid-loop when shouldStop becomes true', async () => {
      pollingPairs = [buildPair({ jobType: 'Job_A', taskType: 'task-a' }), buildPair({ jobType: 'Job_B', taskType: 'task-b' })];
      poller = createTaskPoller({ queueClient, strategyFactory, errorHandler, pollingPairs, jobTrackerClient });

      stopOnDequeue();

      await poller.start();

      expect(queueClient.dequeue).toHaveBeenCalledTimes(1);
      expect(jobTrackerClient.notify).not.toHaveBeenCalled();
    });
  });

  describe('handleTaskFailure()', () => {
    it('rejects without calling strategy when task.attempts reaches maxAttempts', async () => {
      const pair = pollingPairs[0]!;
      const task = buildTask({ attempts: pair.maxAttempts });
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnReject();

      await poller.start();

      expect(strategyFactory.resolveWithContext).not.toHaveBeenCalled();
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      expect(errorHandler.handleError).toHaveBeenCalledWith(expect.objectContaining({ error: expect.any(UnrecoverableError) }));
      expect(queueClient.ack).not.toHaveBeenCalled();
      expect(queueClient.reject).toHaveBeenCalled();
      // Default mock errorHandler returns shouldRetry=false → terminal failure → notify fires.
      expect(jobTrackerClient.notify).toHaveBeenCalledWith(task.id);
    });

    it('calls reject with the decision returned by errorHandler', async () => {
      const task = buildTask({ attempts: 1 });
      const execError = new Error('strategy failed');
      const strategy = buildMockStrategy();
      vi.mocked(strategy.execute).mockRejectedValue(execError);
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(errorHandler.handleError).mockReturnValue({ shouldRetry: true, outcome: TaskOutcome.RETRIED, reason: 'retry it' });
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnReject();

      await poller.start();

      expect(errorHandler.handleError).toHaveBeenCalledWith(expect.objectContaining({ jobId: task.jobId, taskId: task.id, error: execError }));
      expect(queueClient.reject).toHaveBeenCalledWith(task.jobId, task.id, true, 'retry it');
      expect(queueClient.ack).not.toHaveBeenCalled();
      // Retryable failure → no terminal notification.
      expect(jobTrackerClient.notify).not.toHaveBeenCalled();
    });

    it('passes the raw thrown value to errorHandler without wrapping', async () => {
      const task = buildTask({ attempts: 1 });
      const strategy = buildMockStrategy();
      vi.mocked(strategy.execute).mockRejectedValue('raw string');
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnReject();

      await poller.start();

      expect(errorHandler.handleError).toHaveBeenCalledWith(expect.objectContaining({ error: 'raw string' }));
      // Default mock errorHandler returns shouldRetry=false → notify fires after reject.
      expect(jobTrackerClient.notify).toHaveBeenCalledWith(task.id);
    });

    it('continues polling when queueClient.reject itself throws', async () => {
      const task1 = buildTask({ attempts: 1 });
      const task2 = buildTask({ attempts: 1 });
      const strategy = buildMockStrategy();
      vi.mocked(strategy.execute).mockRejectedValue(new Error('fail'));
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(queueClient.dequeue).mockResolvedValueOnce(task1).mockResolvedValueOnce(task2);

      let rejectCount = 0;
      vi.mocked(queueClient.reject).mockImplementation(async () => {
        if (++rejectCount === 1) throw new Error('reject network error');
        await poller.stop();
      });

      await poller.start();

      expect(queueClient.reject).toHaveBeenCalledTimes(2);
      // task1: reject failed → early return, no notify. task2: reject succeeded → notify fires.
      expect(jobTrackerClient.notify).toHaveBeenCalledTimes(1);
      expect(jobTrackerClient.notify).toHaveBeenCalledWith(task2.id);
    });
  });

  describe('cancelled task', () => {
    const cancelTask = (task: ReturnType<typeof buildTask>): AbortSignal => {
      const controller = new AbortController();
      controller.abort(new TaskCancelledError('JobAborted', task.jobId, task.id));
      const strategy = buildMockStrategy();
      vi.mocked(strategy.execute).mockRejectedValue(controller.signal.reason);
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(queueClient.getSignal).mockReturnValue(controller.signal);
      vi.mocked(errorHandler.handleError).mockReturnValue({
        shouldRetry: false,
        outcome: TaskOutcome.CANCELLED,
        reason: 'Task cancelled: JobAborted',
      });
      vi.mocked(queueClient.dequeue).mockResolvedValue(task);
      stopOnReject();
      return controller.signal;
    };

    it("passes the task's signal to the error handler", async () => {
      const task = buildTask({ attempts: 1 });
      const signal = cancelTask(task);

      await poller.start();

      expect(errorHandler.handleError).toHaveBeenCalledWith(expect.objectContaining({ taskId: task.id, signal }));
    });

    it('rejects a cancelled task without notifying job-tracker', async () => {
      const task = buildTask({ attempts: 1 });
      cancelTask(task);

      await poller.start();

      expect(queueClient.reject).toHaveBeenCalledWith(task.jobId, task.id, false, 'Task cancelled: JobAborted');
      expect(jobTrackerClient.notify).not.toHaveBeenCalled();
    });

    it('records a cancelled task in the task metric', async () => {
      const task = buildTask({ attempts: 1 });
      cancelTask(task);

      await poller.start();

      const pair = pollingPairs[0]!;
      expect((await registry.getSingleMetric('cleaner_tasks_total')?.get())?.values).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 1, labels: { job_type: pair.jobType, task_type: pair.taskType, strategy: StrategyName.TILES_DELETION, status: 'cancelled' } },
      ]);
    });
  });

  describe('metrics', () => {
    const getTasksTotal = async () => (await registry.getSingleMetric('cleaner_tasks_total')?.get())?.values;
    const expectTaskRecorded = async (strategy: string, status: string): Promise<void> => {
      const pair = pollingPairs[0]!;
      expect(await getTasksTotal()).toEqual([
        // eslint-disable-next-line @typescript-eslint/naming-convention -- Prometheus label names
        { value: 1, labels: { job_type: pair.jobType, task_type: pair.taskType, strategy, status } },
      ]);
    };

    it('records a completed task with its strategy', async () => {
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(buildMockStrategy({ name: StrategyName.DELETE_STORED_RESOURCES }));
      vi.mocked(queueClient.dequeue).mockResolvedValue(buildTask({ attempts: 1 }));
      stopOnAck();

      await poller.start();

      await expectTaskRecorded(StrategyName.DELETE_STORED_RESOURCES, 'completed');
    });

    it('records a retried task when the error handler decides to retry', async () => {
      const strategy = buildMockStrategy();
      vi.mocked(strategy.execute).mockRejectedValue(new Error('transient'));
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(errorHandler.handleError).mockReturnValue({ shouldRetry: true, outcome: TaskOutcome.RETRIED, reason: 'retry' });
      vi.mocked(queueClient.dequeue).mockResolvedValue(buildTask({ attempts: 1 }));
      stopOnReject();

      await poller.start();

      await expectTaskRecorded(StrategyName.TILES_DELETION, 'retried');
    });

    it('records a failed task with an unknown strategy when it fails before strategy resolution', async () => {
      vi.mocked(queueClient.dequeue).mockResolvedValue(buildTask({ attempts: pollingPairs[0]!.maxAttempts }));
      stopOnReject();

      await poller.start();

      await expectTaskRecorded('unknown', 'failed');
    });

    it('marks the task in progress only while the strategy executes', async () => {
      const getInProgress = async () => (await registry.getSingleMetric('cleaner_tasks_in_progress')?.get())?.values[0]?.value;
      let duringExecute: number | undefined;
      const strategy = buildMockStrategy();
      vi.mocked(strategy.execute).mockImplementation(async () => {
        duringExecute = await getInProgress();
      });
      vi.mocked(strategyFactory.resolveWithContext).mockReturnValue(strategy);
      vi.mocked(queueClient.dequeue).mockResolvedValue(buildTask({ attempts: 1 }));
      stopOnAck();

      await poller.start();

      expect(duringExecute).toBe(1);
      expect(await getInProgress()).toBe(0);
    });
  });

  describe('IWorker event stubs', () => {
    it('on, off, once, and removeAllListeners each return the poller instance', () => {
      expect(poller.on()).toBe(poller);
      expect(poller.off()).toBe(poller);
      expect(poller.once()).toBe(poller);
      expect(poller.removeAllListeners()).toBe(poller);
    });
  });
});
