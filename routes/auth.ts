import express, { Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import logger from '@reactory/server-core/logging';
import { buildReturnUrl } from '../utils/return-path';
import { ReactoryRateLimitStore } from '../utils/reactory-rate-limit-store';

const router = express.Router();

/**
 * The OAuth callback is public (Google's redirect carries no session), and
 * each call reads the OAuth state from Redis and may exchange a code with
 * Google. A person retrying consent stays well under this limit. Counted per
 * address through `core.RateLimiterService` (see `ReactoryRateLimitStore`), so
 * every server shares the count.
 */
export const CALLBACK_LIMIT = { windowMs: 10 * 60 * 1000, limit: 30 };

const callbackLimiter = rateLimit({
  ...CALLBACK_LIMIT,
  standardHeaders: true,
  legacyHeaders: false,
  store: new ReactoryRateLimitStore('google:auth:callback:'),
  message: 'Too many Google sign-in attempts; try again in a few minutes.',
});

/**
 * GET /google/auth/url?scopes=gmail,calendar&returnTo=/profile
 * Generate Google OAuth authorization URL for the current user. `returnTo` is
 * the client page the callback returns to (a path on the client application).
 */
router.get('/url', async (req: Request, res: Response) => {
  try {
    const context = (req as any).context;
    if (!context?.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const authService = context.getService('google.GoogleAuthService@1.0.0');
    if (!authService) {
      return res.status(503).json({ error: 'Google Auth Service not available' });
    }

    const services = req.query.scopes
      ? String(req.query.scopes).split(',').map((s) => s.trim())
      : [];

    const returnTo = req.query.returnTo ? String(req.query.returnTo) : undefined;
    const url = await authService.getAuthorizationUrl(String(context.user._id), services, {
      returnTo,
    });
    return res.json({ url });
  } catch (err: any) {
    if (err?.code === 'GOOGLE_UNKNOWN_SCOPE' || err?.code === 'GOOGLE_INVALID_RETURN_PATH') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    logger.error('Error generating Google auth URL:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /google/auth/callback?code=xxx&state=yyy
 * Handle Google OAuth callback.
 *
 * When the consent was started with a `returnTo` page, the user goes back to
 * that page on the client application with `google=connected`, or
 * `google=error&reason=...`. Otherwise the GOOGLE_AUTH_SUCCESS_REDIRECT and
 * GOOGLE_AUTH_FAILURE_REDIRECT URLs apply, then the application's root. Google
 * sends `error=access_denied` (and no code) when the user cancels consent.
 */
router.get('/callback', callbackLimiter, async (req: Request, res: Response) => {
  // Default to the CLIENT application (not the API host): a bare relative path
  // would resolve against this server (e.g. http://localhost:4000/dashboard),
  // which is the API, not the UI. REACTORY_APPLICATION_URL is the browser app.
  const appUrl = (process.env.REACTORY_APPLICATION_URL || '').replace(/\/+$/, '');
  const successRedirect =
    process.env.GOOGLE_AUTH_SUCCESS_REDIRECT || `${appUrl}/?google=connected`;
  const failureRedirect =
    process.env.GOOGLE_AUTH_FAILURE_REDIRECT || `${appUrl}/?google=error`;

  const code = typeof req.query.code === 'string' ? req.query.code : '';
  const state = typeof req.query.state === 'string' ? req.query.state : '';
  const googleError = typeof req.query.error === 'string' ? req.query.error : '';

  let returnPath: string | undefined;
  const fail = (reason: string) =>
    res.redirect(
      returnPath
        ? buildReturnUrl(appUrl, returnPath, { google: 'error', reason })
        : `${failureRedirect}&reason=${encodeURIComponent(reason)}`,
    );

  try {
    const context = (req as any).context;
    const authService = context?.getService('google.GoogleAuthService@1.0.0');
    if (!authService) {
      return res.redirect(failureRedirect);
    }

    // Read before the state is used up, so failures go back to the same page.
    if (state && typeof authService.getAuthStateReturnPath === 'function') {
      returnPath = await authService.getAuthStateReturnPath(state);
    }

    if (googleError) return fail(googleError);
    if (!code || !state) return fail('missing_params');

    await authService.handleAuthCallback(code, state);
    return res.redirect(
      returnPath
        ? buildReturnUrl(appUrl, returnPath, { google: 'connected' })
        : successRedirect,
    );
  } catch (err: any) {
    logger.error('Error handling Google auth callback:', err);
    return fail(err?.message || 'unknown_error');
  }
});

/**
 * POST /google/auth/disconnect
 * Revoke Google access for the current user and delete the stored credentials.
 * `revokedAtGoogle: false` means the credentials are gone here but Google did
 * not confirm the revocation; the user can remove the grant in their Google
 * Account.
 */
router.post('/disconnect', async (req: Request, res: Response) => {
  try {
    const context = (req as any).context;
    if (!context?.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const authService = context.getService('google.GoogleAuthService@1.0.0');
    if (!authService) {
      return res.status(503).json({ error: 'Google Auth Service not available' });
    }

    const result = await authService.revokeAccess(String(context.user._id));
    return res.json({
      success: true,
      message: 'Google account disconnected',
      removed: Boolean(result?.removed),
      revokedAtGoogle: Boolean(result?.revokedAtGoogle),
    });
  } catch (err: any) {
    logger.error('Error disconnecting Google account:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /google/auth/status?services=gmail,drive&verify=true
 * Get Google connection status for the current user. `services` reports
 * PARTIAL_ACCESS when their scopes are missing; `verify=true` checks the grant
 * at Google first (a refresh, unless it was confirmed in the last five
 * minutes), so a grant Google no longer honours shows as TOKEN_EXPIRED.
 */
router.get('/status', async (req: Request, res: Response) => {
  try {
    const context = (req as any).context;
    if (!context?.user) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const authService = context.getService('google.GoogleAuthService@1.0.0');
    if (!authService) {
      return res.status(503).json({ error: 'Google Auth Service not available' });
    }

    const services = req.query.services
      ? String(req.query.services).split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const status = await authService.getConnectionStatus(String(context.user._id), {
      services,
      verify: String(req.query.verify) === 'true',
    });
    return res.json(status);
  } catch (err: any) {
    if (err?.code === 'GOOGLE_UNKNOWN_SCOPE') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    logger.error('Error getting Google auth status:', err);
    return res.status(500).json({ error: err.message });
  }
});

export default router;
