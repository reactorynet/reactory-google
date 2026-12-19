/**
 * Return paths for the OAuth consent flow.
 *
 * A client that starts the consent flow can name the page Google should bring
 * the user back to (`returnTo`). It is stored in the OAuth state on this server
 * and read back on the callback, so the browser never chooses the redirect
 * target itself. Only a path on the client application is accepted: anything
 * that could leave it (a scheme, a protocol-relative `//host`, a backslash,
 * control characters) is refused, so the callback cannot become an open
 * redirect.
 */

/** Longest return path accepted. */
export const MAX_RETURN_PATH_LENGTH = 512;

/** The query parameters the callback sets on the return path. */
export const RETURN_STATUS_PARAMS = ['google', 'reason'] as const;

const PLACEHOLDER_ORIGIN = 'http://return-path.invalid';

// Control characters (C0 and DEL) and backslashes, which some browsers read as `/`.
// eslint-disable-next-line no-control-regex
const UNSAFE_CHARACTERS = /[\u0000-\u001f\u007f\\]/;

const invalidReturnPath = (reason: string): Error =>
  Object.assign(new Error(`Invalid return path: ${reason}.`), {
    code: 'GOOGLE_INVALID_RETURN_PATH',
  });

/**
 * Check a client-supplied return path and normalise it.
 *
 * Returns `undefined` for an absent or empty value. Throws
 * `GOOGLE_INVALID_RETURN_PATH` for anything that is not a plain path on the
 * client application. The `google` and `reason` query parameters are removed:
 * the callback sets them.
 */
export const normaliseReturnPath = (value: unknown): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw invalidReturnPath('it must be a string');
  if (value.length > MAX_RETURN_PATH_LENGTH) {
    throw invalidReturnPath(`it is longer than ${MAX_RETURN_PATH_LENGTH} characters`);
  }
  if (!value.startsWith('/') || value.startsWith('//')) {
    throw invalidReturnPath('it must be a path that starts with a single "/"');
  }
  if (UNSAFE_CHARACTERS.test(value)) {
    throw invalidReturnPath('it contains a backslash or a control character');
  }

  let parsed: URL;
  try {
    parsed = new URL(value, PLACEHOLDER_ORIGIN);
  } catch {
    throw invalidReturnPath('it is not a valid path');
  }
  if (parsed.origin !== PLACEHOLDER_ORIGIN) {
    throw invalidReturnPath('it must stay on the client application');
  }

  RETURN_STATUS_PARAMS.forEach((name) => parsed.searchParams.delete(name));
  return `${parsed.pathname}${parsed.search}${parsed.hash}`;
};

/**
 * The URL the callback redirects to: the client application's URL, the stored
 * return path, and the outcome as `google=connected|error` (plus `reason` for
 * an error). The status parameters go before any `#fragment`.
 */
export const buildReturnUrl = (
  appUrl: string,
  returnPath: string,
  outcome: { google: 'connected' | 'error'; reason?: string },
): string => {
  const parsed = new URL(returnPath, PLACEHOLDER_ORIGIN);
  parsed.searchParams.set('google', outcome.google);
  if (outcome.reason) parsed.searchParams.set('reason', outcome.reason);
  else parsed.searchParams.delete('reason');
  const base = (appUrl || '').replace(/\/+$/, '');
  return `${base}${parsed.pathname}${parsed.search}${parsed.hash}`;
};
