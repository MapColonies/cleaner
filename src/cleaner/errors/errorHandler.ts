import { inject, injectable } from 'tsyringe';
import { type Logger } from '@map-colonies/js-logger';
import { TaskCancelledError } from '@map-colonies/mc-priority-queue';
import { SERVICES } from '@common/constants';
import { TaskOutcome } from '../metrics';
import type { ErrorContext, ErrorDecision } from '../types';
import { toError, RecoverableError, UnrecoverableError } from './errors';

/**
 * ErrorHandler centralizes error handling logic for task processing.
 * Determines whether errors should trigger retry or rejection, or count as a cancellation.
 */
@injectable()
export class ErrorHandler {
  public constructor(@inject(SERVICES.LOGGER) private readonly logger: Logger) {}

  /**
   * Handles an error that occurred during task processing.
   *
   * @param context - Error context including job, task, attempts, and error
   * @returns Decision object indicating whether to retry and the reason
   */
  public handleError(context: ErrorContext): ErrorDecision {
    const normalizedError = toError(context.error); // Normalize error to ensure it's an Error instance
    const decision = this.evaluateError(context, normalizedError);
    this.logDecision(context, normalizedError, decision);
    return decision;
  }

  /**
   * Evaluates the error and determines the decision.
   *
   * - Cancelled: the task's signal fired (whatever error surfaced) or it threw TaskCancelledError; never retry
   * - UnrecoverableError: never retry
   * - RecoverableError: retry if attempts remain
   * - Unknown errors: treated as recoverable, retry if attempts remain
   */
  private evaluateError(context: ErrorContext, error: Error): ErrorDecision {
    const { attemptNumber, maxAttempts, signal } = context;

    const signalFired = signal?.aborted === true;
    if (signalFired || error instanceof TaskCancelledError) {
      const source: unknown = signalFired ? signal.reason : error;
      const cause = source instanceof TaskCancelledError ? source.reason : 'cancelled';
      return { shouldRetry: false, outcome: TaskOutcome.CANCELLED, reason: `Task cancelled: ${cause}` };
    }

    if (error instanceof UnrecoverableError) {
      return { shouldRetry: false, outcome: TaskOutcome.FAILED, reason: `Unrecoverable error-${error.name}: ${error.message}` };
    }

    const shouldRetry = attemptNumber < maxAttempts;
    const errorLabel = error instanceof RecoverableError ? error.name : 'Unknown';
    const errorMessage = `${errorLabel} error: ${error.message}`;

    const reason = shouldRetry
      ? `${errorMessage}, attempt ${attemptNumber}/${maxAttempts}`
      : `Max attempts (${maxAttempts}) reached for ${errorMessage}`;

    return { shouldRetry, outcome: shouldRetry ? TaskOutcome.RETRIED : TaskOutcome.FAILED, reason };
  }

  private logDecision(context: ErrorContext, error: Error, decision: ErrorDecision): void {
    const { jobId, taskId, attemptNumber, maxAttempts } = context;

    if (decision.outcome === TaskOutcome.CANCELLED) {
      this.logger.info({ msg: 'Task cancelled', jobId, taskId, reason: decision.reason });
      return;
    }

    this.logger.error({ msg: 'Task processing error', jobId, taskId, attemptNumber, maxAttempts, err: error });

    const isKnownError = error instanceof RecoverableError || error instanceof UnrecoverableError;

    const logData = {
      msg: decision.shouldRetry ? 'Task will be retried' : 'Task will be rejected',
      jobId,
      taskId,
      reason: decision.reason,
    };

    if (decision.shouldRetry && isKnownError) {
      this.logger.info(logData);
    } else {
      this.logger.warn(logData);
    }
  }
}
