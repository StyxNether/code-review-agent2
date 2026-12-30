import {
  AgentError,
  ApprovalError,
  ConfigError,
  MemoryError,
  ReviewError,
  SessionError,
  StorageError,
  maskSecrets,
} from '@cra2/core';
import type { ErrorEnvelope } from '@cra2/protocol';
import { ZodError } from 'zod';

/** HTTP-level error carrying the uniform `{error:{code,message,details?}}` envelope. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(maskSecrets(message));
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }

  toEnvelope(): ErrorEnvelope {
    return {
      error: {
        code: this.code,
        message: maskSecrets(this.message),
        ...(this.details !== undefined ? { details: maskDetails(this.details) } : {}),
      },
    };
  }
}

function maskDetails(details: Record<string, unknown>): Record<string, unknown> {
  try {
    return JSON.parse(maskSecrets(JSON.stringify(details))) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export interface MappedError {
  status: number;
  envelope: ErrorEnvelope;
}

function envelope(code: string, message: string, details?: Record<string, unknown>): ErrorEnvelope {
  return {
    error: {
      code,
      message: maskSecrets(message),
      ...(details !== undefined ? { details: maskDetails(details) } : {}),
    },
  };
}

/**
 * Maps core-layer errors onto HTTP statuses and stable machine codes
 * (Design §12.2). Error text is always passed through secret masking.
 */
export function mapError(error: unknown): MappedError {
  if (error instanceof ApiError) {
    return { status: error.status, envelope: error.toEnvelope() };
  }
  if (error instanceof ZodError) {
    return {
      status: 422,
      envelope: envelope('validation_error', '请求参数校验失败', {
        issues: error.issues.map((issue) => ({ path: issue.path.join('.'), message: issue.message })),
      }),
    };
  }
  if (error instanceof ConfigError) {
    return { status: configErrorStatus(error.code), envelope: envelope(error.code, error.message) };
  }
  if (error instanceof SessionError) {
    return {
      status: error.code === 'not_found' ? 404 : 409,
      envelope: envelope(error.code, error.message),
    };
  }
  if (error instanceof AgentError) {
    const status =
      error.code === 'session_not_found'
        ? 404
        : error.code === 'run_active' ||
            error.code === 'approval_conflict' ||
            error.code === 'cancelled' ||
            error.code === 'review_session_read_only'
          ? 409
          : error.code === 'invalid_input'
            ? 422
            : 500;
    return { status, envelope: envelope(error.code, error.message) };
  }
  if (error instanceof ApprovalError) {
    const status = error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 500;
    return { status, envelope: envelope(error.code, error.message) };
  }
  if (error instanceof MemoryError) {
    const status =
      error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : 422;
    return { status, envelope: envelope(error.code, error.message) };
  }
  if (error instanceof ReviewError) {
    return { status: reviewErrorStatus(error.code), envelope: envelope(error.code, error.message) };
  }
  if (error instanceof StorageError) {
    const status =
      error.code === 'not_found' ? 404 : error.code === 'conflict' ? 409 : error.code === 'invalid_data' ? 422 : 500;
    return { status, envelope: envelope(error.code, error.message) };
  }
  const message = error instanceof Error ? error.message : String(error);
  return { status: 500, envelope: envelope('internal_error', message || '内部错误') };
}

function configErrorStatus(code: ConfigError['code']): number {
  switch (code) {
    case 'env_var_exists':
    case 'legacy_exists':
      return 409;
    case 'legacy_not_found':
      return 404;
    case 'io_error':
      return 500;
    default:
      return 422;
  }
}

function reviewErrorStatus(code: ReviewError['code']): number {
  switch (code) {
    case 'not_found':
      return 404;
    case 'permission_denied':
      return 403;
    case 'model_error':
      return 502;
    case 'cancelled':
      return 409;
    case 'storage_error':
    case 'internal_error':
    case 'io_error':
      return 500;
    default:
      return 422;
  }
}
