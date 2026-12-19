import express, { Request, Response } from 'express';
import logger from '@reactory/server-core/logging';

const router = express.Router();

/**
 * GET /api/google/auth/url?scopes=gmail,calendar
 * Generate Google OAuth authorization URL for the current user.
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

    const url = await authService.getAuthorizationUrl(String(context.user._id), services);
    return res.json({ url });
  } catch (err: any) {
    if (err?.code === 'GOOGLE_UNKNOWN_SCOPE') {
      return res.status(400).json({ error: err.message, code: err.code });
    }
    logger.error('Error generating Google auth URL:', err);
    return res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/google/auth/callback?code=xxx&state=yyy
 * Handle Google OAuth callback.
 */
router.get('/callback', async (req: Request, res: Response) => {
  // Default to the CLIENT application (not the API host): a bare relative path
  // would resolve against this server (e.g. http://localhost:4000/dashboard),
  // which is the API, not the UI. REACTORY_APPLICATION_URL is the browser app.
  const appUrl = (process.env.REACTORY_APPLICATION_URL || '').replace(/\/+$/, '');
  const successRedirect =
    process.env.GOOGLE_AUTH_SUCCESS_REDIRECT || `${appUrl}/?google=connected`;
  const failureRedirect =
    process.env.GOOGLE_AUTH_FAILURE_REDIRECT || `${appUrl}/?google=error`;

  try {
    const context = (req as any).context;
    const authService = context?.getService('google.GoogleAuthService@1.0.0');
    if (!authService) {
      return res.redirect(failureRedirect);
    }

    const { code, state } = req.query;
    if (!code || !state) {
      return res.redirect(failureRedirect + '&reason=missing_params');
    }

    await authService.handleAuthCallback(String(code), String(state));
    return res.redirect(successRedirect);
  } catch (err: any) {
    logger.error('Error handling Google auth callback:', err);
    return res.redirect(`${failureRedirect}&reason=${encodeURIComponent(err.message)}`);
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
 * PARTIAL_ACCESS when their scopes are missing; `verify=true` refreshes a due
 * access token first, so a grant Google rejects shows as TOKEN_EXPIRED.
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
