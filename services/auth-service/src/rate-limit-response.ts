// The shared error handler needs a top-level HTTP status to preserve throttling.
export function rateLimitResponse(after: string) {
  return {
    success: false,
    statusCode: 429,
    code: 'RATE_LIMITED',
    message: `Too many requests. Retry after ${after}.`,
  };
}
