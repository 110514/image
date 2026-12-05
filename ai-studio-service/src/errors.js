export class HttpError extends Error {
  constructor(status, code, message, { field, retryable = false, retryAfter } = {}) {
    super(message);
    Object.assign(this, { status, code, field, retryable, retryAfter });
  }
}

export class UpstreamError extends Error {
  constructor(code, message, { status = 502, safeToRetry = false, retryable = false, retryAfter } = {}) {
    super(message);
    Object.assign(this, { status, code, safeToRetry, retryable, retryAfter });
  }
}

export function invalid(field, message) {
  return new HttpError(422, 'INVALID_FIELD', message, { field });
}

export function identifier(value, field = 'modelId') {
  if (typeof value !== 'string' || value.length > 200 || !/^[\w][\w./:@-]*$/.test(value)) {
    throw invalid(field, '填写有效的模型 ID。');
  }
  return value;
}

export function publicError(error, requestId) {
  const known = error instanceof HttpError || error instanceof UpstreamError;
  return {
    status: known ? error.status : 500,
    retryAfter: known ? error.retryAfter : undefined,
    body: {
      error: {
        code: known ? error.code : 'INTERNAL_ERROR',
        message: known ? error.message : '服务遇到错误，请稍后重试。',
        field: known ? error.field : undefined,
        retryable: known && error.retryable,
        requestId,
      },
    },
  };
}
