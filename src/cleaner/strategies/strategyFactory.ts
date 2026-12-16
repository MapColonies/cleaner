import type { Logger } from '@map-colonies/js-logger';
import { container, inject, injectable } from 'tsyringe';
import { SERVICES } from '@common/constants';
import { StrategyNotFoundError } from '@src/cleaner/errors';
import type { ITaskStrategy } from '@src/cleaner/strategies';
import { getJobAndTaskToken } from '@src/common/dependencyRegistration';

export interface TaskContext {
  jobId: string;
  taskId: string;
  jobType: string;
  taskType: string;
  signal?: AbortSignal;
}

/**
 * Strategies are registered in the DI container with their task type as the token.
 */
@injectable()
export class StrategyFactory {
  public constructor(@inject(SERVICES.LOGGER) private readonly logger: Logger) {}

  /**
   * Resolves a strategy with enriched logger context for a specific task.
   * @param taskContext - Task context (jobId, taskId, jobType, taskType)
   * @returns Strategy instance with enriched logger
   * @throws StrategyNotFoundError if no strategy is registered for the task type
   */
  public resolveWithContext(taskContext: TaskContext): ITaskStrategy {
    const { signal, ...logContext } = taskContext;
    this.logger.debug({ msg: 'Resolving strategy with task context', ...logContext });

    const jobTaskToken = getJobAndTaskToken(taskContext);

    if (!container.isRegistered(jobTaskToken)) {
      throw new StrategyNotFoundError({ jobType: taskContext.jobType, taskType: taskContext.taskType });
    }

    const taskContainer = container.createChildContainer();
    const taskLogger = this.logger.child({
      ...logContext,
    });

    taskContainer.register(SERVICES.LOGGER, { useValue: taskLogger });
    taskContainer.register(SERVICES.TASK_CONTEXT, { useValue: taskContext });

    const strategy = taskContainer.resolve<ITaskStrategy>(jobTaskToken);

    taskLogger.debug({ msg: 'Strategy resolved successfully with task context' });

    return strategy;
  }
}
