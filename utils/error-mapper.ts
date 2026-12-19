/**
 * Map Google API errors to Reactory ApiError instances
 */

/**
 * Whether a token-refresh error means Google no longer honours the stored
 * grant, so only a new consent can fix it. Google answers `invalid_grant` when
 * the user removed the app, the refresh token expired (unused for six months,
 * or seven days for an app still in testing) or was superseded, or a password
 * change revoked it. Network faults, 5xx answers and client misconfiguration
 * (`invalid_client`, `unauthorized_client`) return false: they are not the
 * user's to fix.
 */
export function isGrantRejected(error: any): boolean {
  if (!error) return false;
  const code = error?.response?.data?.error ?? error?.code;
  if (code === 'invalid_grant') return true;
  return typeof error?.message === 'string' && /\binvalid_grant\b/.test(error.message);
}

/**
 * Map a Google API error to a structured error with appropriate HTTP status code.
 */
export function mapGoogleApiError(error: any): Error {
  if (!error) {
    return new Error('Unknown Google API error');
  }

  const code = error.code || error.status || (error.response && error.response.status);
  const message = error.message || 'Google API error';

  switch (code) {
    case 401:
      return Object.assign(new Error(`Google authentication failed: ${message}`), {
        code: 'GOOGLE_AUTH_ERROR',
        httpStatus: 401,
        triggerRefresh: true,
      });

    case 403:
      return Object.assign(new Error(`Google API access forbidden: ${message}`), {
        code: 'GOOGLE_FORBIDDEN',
        httpStatus: 403,
        triggerRefresh: false,
      });

    case 404:
      return Object.assign(new Error(`Google resource not found: ${message}`), {
        code: 'GOOGLE_NOT_FOUND',
        httpStatus: 404,
        triggerRefresh: false,
      });

    case 429:
      return Object.assign(new Error(`Google API rate limit exceeded: ${message}`), {
        code: 'GOOGLE_RATE_LIMITED',
        httpStatus: 429,
        triggerBackoff: true,
      });

    case 500:
    case 503:
      return Object.assign(new Error(`Google API service unavailable: ${message}`), {
        code: 'GOOGLE_SERVICE_UNAVAILABLE',
        httpStatus: 503,
        triggerRetry: true,
      });

    default:
      return Object.assign(new Error(`Google API error (${code}): ${message}`), {
        code: 'GOOGLE_API_ERROR',
        httpStatus: code || 500,
        originalError: error,
      });
  }
}
