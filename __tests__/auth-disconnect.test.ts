/**
 * Disconnecting a Google account (GoogleAuthService.revokeAccess) and the
 * guards that keep a disconnected account from being used again.
 *
 * Regressions covered:
 * - Disconnect used to revoke only the access token. Google rejects that once
 *   the token has expired (any connection idle for an hour), so the refresh
 *   token stayed live at Google.
 * - Disconnect used to keep the encrypted tokens and only set `revokedAt`, and
 *   `getToken` ignored `revokedAt`, so a "disconnected" account kept working.
 * - Reconnecting set `revokedAt: undefined`, which Mongoose drops from an
 *   update, so the record stayed REVOKED after a successful reconnect.
 * - Disconnect only marked push channels inactive here, so Google kept sending
 *   notifications until each channel expired. It now stops them at Google
 *   first, while the credentials still work.
 */

import { OAuth2Client } from 'google-auth-library';
import { GoogleAuthService } from '../services/GoogleAuthService';
import { GoogleToken } from '../models/GoogleToken';
import { GoogleSyncState } from '../models/GoogleSyncState';
import { GoogleWebhookChannel } from '../models/GoogleWebhookChannel';
import { encryptToken, generateEncryptionSalt } from '../utils/token-encryption';

jest.mock('../models/GoogleToken');
jest.mock('../models/GoogleSyncState');
jest.mock('../models/GoogleWebhookChannel');
const mockGmailStop = jest.fn();
const mockCalendarChannelsStop = jest.fn();
jest.mock('googleapis', () => ({
  google: {
    oauth2: jest.fn(() => ({
      userinfo: {
        get: jest.fn(async () => ({ data: { email: 'user@example.com', id: 'google-user-1' } })),
      },
    })),
    gmail: jest.fn(() => ({ users: { stop: mockGmailStop } })),
    calendar: jest.fn(() => ({ channels: { stop: mockCalendarChannelsStop } })),
  },
}));

const KEY = 'test-master-encryption-key-32-chars-long!';
const USER_ID = 'user123';
const TOKEN_CACHE_KEY = `google:token:${USER_ID}`;

/** A stored connection whose access token has expired: the common case. */
const storedConnection = (overrides: Record<string, unknown> = {}) => {
  const salt = generateEncryptionSalt();
  return {
    userId: USER_ID,
    googleEmail: 'user@example.com',
    accessTokenEncrypted: encryptToken('access-token-1', KEY, salt),
    refreshTokenEncrypted: encryptToken('refresh-token-1', KEY, salt),
    encryptionSalt: salt,
    accessTokenExpiry: new Date(Date.now() - 60 * 60 * 1000),
    grantedScopes: ['https://www.googleapis.com/auth/userinfo.email'],
    connectedAt: new Date(),
    ...overrides,
  };
};

describe('GoogleAuthService disconnect', () => {
  const originalEnv = process.env;
  let store: Map<string, string>;
  let redis: any;
  let audit: any;
  let context: any;
  let revokeSpy: jest.SpyInstance;
  let refreshSpy: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env = {
      ...originalEnv,
      GOOGLE_CLIENT_ID: 'mock-client-id.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'mock-client-secret',
      GOOGLE_REDIRECT_URI: 'http://localhost:4000/google/auth/callback',
      GOOGLE_TOKEN_ENCRYPTION_KEY: KEY,
    };

    store = new Map<string, string>();
    redis = {
      get: jest.fn(async (key: string) => store.get(key) || null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(key, value);
      }),
      del: jest.fn(async (key: string) => {
        store.delete(key);
      }),
    };
    audit = { logAuthEvent: jest.fn().mockResolvedValue(undefined) };
    context = {
      user: { _id: USER_ID },
      getService: jest.fn((id: string) => {
        if (id === 'core.RedisService@1.0.0') return redis;
        if (id === 'google.GoogleAuditService@1.0.0') return audit;
        return null;
      }),
    };

    // Both methods are overloaded (callback and promise forms), which types the
    // spy's mockResolvedValue as `never`; the spies are used untyped.
    revokeSpy = (jest.spyOn(OAuth2Client.prototype, 'revokeToken') as jest.SpyInstance).mockResolvedValue({});
    refreshSpy = (jest.spyOn(OAuth2Client.prototype, 'refreshAccessToken') as jest.SpyInstance).mockResolvedValue({
      credentials: { access_token: 'fresh', expiry_date: Date.now() + 3600e3 },
    });

    (GoogleToken.deleteMany as jest.Mock).mockResolvedValue({ deletedCount: 1 });
    (GoogleSyncState.deleteMany as jest.Mock).mockResolvedValue({ deletedCount: 2 });
    (GoogleWebhookChannel.updateMany as jest.Mock).mockResolvedValue({});
    (GoogleWebhookChannel.find as jest.Mock).mockResolvedValue([]);
    mockGmailStop.mockReset().mockResolvedValue({});
    mockCalendarChannelsStop.mockReset().mockResolvedValue({});
  });

  afterEach(() => {
    process.env = originalEnv;
    revokeSpy.mockRestore();
    refreshSpy.mockRestore();
  });

  describe('revokeAccess', () => {
    it('revokes the refresh token at Google and deletes the stored credentials', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      store.set(TOKEN_CACHE_KEY, JSON.stringify({ accessToken: 'cached' }));

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(revokeSpy).toHaveBeenCalledTimes(1);
      expect(revokeSpy).toHaveBeenCalledWith('refresh-token-1');
      expect(GoogleToken.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(store.has(TOKEN_CACHE_KEY)).toBe(false);
      expect(GoogleSyncState.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(GoogleWebhookChannel.updateMany).toHaveBeenCalledWith({ userId: USER_ID }, { active: false });
      expect(audit.logAuthEvent).toHaveBeenCalledWith(
        USER_ID,
        'revoke',
        expect.objectContaining({ removed: true, revokedAtGoogle: true }),
      );
      expect(result).toEqual({
        userId: USER_ID,
        removed: true,
        revokedAtGoogle: true,
        googleEmail: 'user@example.com',
      });
    });

    it('falls back to the access token when Google rejects the refresh token', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      revokeSpy.mockRejectedValueOnce(new Error('invalid_token')).mockResolvedValueOnce({});

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(revokeSpy.mock.calls).toEqual([['refresh-token-1'], ['access-token-1']]);
      expect(result.revokedAtGoogle).toBe(true);
    });

    it('deletes the credentials even when Google rejects both revocations', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      revokeSpy.mockRejectedValue(new Error('invalid_token'));

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(GoogleToken.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(result).toEqual(expect.objectContaining({ removed: true, revokedAtGoogle: false }));
    });

    it('deletes the credentials when the encryption key is not set', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      delete process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(revokeSpy).not.toHaveBeenCalled();
      expect(GoogleToken.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(result).toEqual(expect.objectContaining({ removed: true, revokedAtGoogle: false }));
    });

    it('removes a record left revoked by an older disconnect', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection({ revokedAt: new Date() }));

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(revokeSpy).toHaveBeenCalledWith('refresh-token-1');
      expect(GoogleToken.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(result.removed).toBe(true);
    });

    it('reports removed: false and calls Google not at all when nothing is connected', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(null);
      (GoogleToken.deleteMany as jest.Mock).mockResolvedValue({ deletedCount: 0 });

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(revokeSpy).not.toHaveBeenCalled();
      expect(result).toEqual({
        userId: USER_ID,
        removed: false,
        revokedAtGoogle: false,
        googleEmail: undefined,
      });
    });

    it('still succeeds when clean-up after the delete fails', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());
      (GoogleSyncState.deleteMany as jest.Mock).mockRejectedValue(new Error('mongo down'));
      (GoogleWebhookChannel.updateMany as jest.Mock).mockRejectedValue(new Error('mongo down'));
      audit.logAuthEvent.mockRejectedValue(new Error('audit down'));

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(GoogleToken.deleteMany).toHaveBeenCalled();
      expect(result.removed).toBe(true);
    });
  });

  describe('stopping push channels at Google', () => {
    const inAnHour = () => new Date(Date.now() + 60 * 60 * 1000);
    const channel = (overrides: Record<string, unknown>) => ({
      userId: USER_ID,
      active: true,
      expiration: inAnHour(),
      token: 't',
      ...overrides,
    });
    /** A connection whose access token is still valid, so no refresh is needed. */
    const liveConnection = () => storedConnection({ accessTokenExpiry: inAnHour() });

    it('stops the Gmail watch and unexpired Calendar channels before revoking the grant', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(liveConnection());
      (GoogleWebhookChannel.find as jest.Mock).mockResolvedValue([
        channel({ service: 'gmail', channelId: 'gmail-1', resourceId: '12345' }),
        channel({ service: 'calendar', channelId: 'cal-1', resourceId: 'res-1' }),
        channel({ service: 'calendar', channelId: 'cal-old', resourceId: 'res-old', expiration: new Date(Date.now() - 1000) }),
      ]);

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(GoogleWebhookChannel.find).toHaveBeenCalledWith({ userId: USER_ID, active: true });
      expect(mockGmailStop).toHaveBeenCalledWith({ userId: 'me' });
      expect(mockCalendarChannelsStop.mock.calls).toEqual([[{ requestBody: { id: 'cal-1', resourceId: 'res-1' } }]]);
      // Stopping needs the credentials, so it has to happen before the revocation.
      const lastStop = Math.max(...mockGmailStop.mock.invocationCallOrder, ...mockCalendarChannelsStop.mock.invocationCallOrder);
      expect(lastStop).toBeLessThan(revokeSpy.mock.invocationCallOrder[0]);
      expect(GoogleWebhookChannel.updateMany).toHaveBeenCalledWith({ userId: USER_ID }, { active: false });
      expect(audit.logAuthEvent).toHaveBeenCalledWith(
        USER_ID,
        'revoke',
        expect.objectContaining({ pushChannels: { stopped: 2, notStopped: 0 } }),
      );
      expect(result).toEqual({ userId: USER_ID, removed: true, revokedAtGoogle: true, googleEmail: 'user@example.com' });
    });

    it('counts a channel Google no longer knows as stopped, and the others it refuses as not stopped', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(liveConnection());
      (GoogleWebhookChannel.find as jest.Mock).mockResolvedValue([
        channel({ service: 'gmail', channelId: 'gmail-1', resourceId: '12345' }),
        channel({ service: 'calendar', channelId: 'cal-gone', resourceId: 'res-gone' }),
        channel({ service: 'calendar', channelId: 'cal-err', resourceId: 'res-err' }),
      ]);
      mockGmailStop.mockRejectedValue(Object.assign(new Error('Insufficient Permission'), { response: { status: 403 } }));
      mockCalendarChannelsStop
        .mockRejectedValueOnce(Object.assign(new Error('Channel not found'), { code: 404 }))
        .mockRejectedValueOnce(Object.assign(new Error('Backend Error'), { code: 500 }));

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(mockCalendarChannelsStop).toHaveBeenCalledTimes(2);
      expect(audit.logAuthEvent).toHaveBeenCalledWith(
        USER_ID,
        'revoke',
        expect.objectContaining({ pushChannels: { stopped: 1, notStopped: 2 } }),
      );
      expect(revokeSpy).toHaveBeenCalledWith('refresh-token-1');
      expect(GoogleToken.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(result).toEqual(expect.objectContaining({ removed: true, revokedAtGoogle: true }));
    });

    it('calls Google for nothing extra when no channel is active', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection());

      await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(mockGmailStop).not.toHaveBeenCalled();
      expect(mockCalendarChannelsStop).not.toHaveBeenCalled();
      expect(refreshSpy).not.toHaveBeenCalled();
      expect(audit.logAuthEvent).toHaveBeenCalledWith(
        USER_ID,
        'revoke',
        expect.objectContaining({ pushChannels: { stopped: 0, notStopped: 0 } }),
      );
    });

    it('still disconnects when the credentials can no longer stop the channels', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(
        storedConnection({ refreshFailedAt: new Date(), refreshFailureReason: 'invalid_grant' }),
      );
      (GoogleWebhookChannel.find as jest.Mock).mockResolvedValue([
        channel({ service: 'gmail', channelId: 'gmail-1', resourceId: '12345' }),
      ]);

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(mockGmailStop).not.toHaveBeenCalled();
      expect(audit.logAuthEvent).toHaveBeenCalledWith(
        USER_ID,
        'revoke',
        expect.objectContaining({ pushChannels: { stopped: 0, notStopped: 1 } }),
      );
      expect(GoogleToken.deleteMany).toHaveBeenCalledWith({ userId: USER_ID });
      expect(GoogleWebhookChannel.updateMany).toHaveBeenCalledWith({ userId: USER_ID }, { active: false });
      expect(result.removed).toBe(true);
    });

    it('still disconnects when the channels cannot be read', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(liveConnection());
      (GoogleWebhookChannel.find as jest.Mock).mockRejectedValue(new Error('mongo down'));

      const result = await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(revokeSpy).toHaveBeenCalled();
      expect(result.removed).toBe(true);
    });

    it('does not look for channels when nothing is connected', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(null);
      (GoogleToken.deleteMany as jest.Mock).mockResolvedValue({ deletedCount: 0 });

      await new GoogleAuthService({} as any, context).revokeAccess(USER_ID);

      expect(GoogleWebhookChannel.find).not.toHaveBeenCalled();
    });
  });

  describe('a revoked record is never used', () => {
    it('getToken refuses it without refreshing', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection({ revokedAt: new Date() }));

      await expect(
        new GoogleAuthService({} as any, context).getToken(USER_ID),
      ).rejects.toMatchObject({ code: 'GOOGLE_NOT_CONNECTED' });
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    it('getToken refuses it even while its access token is unexpired', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(
        storedConnection({ revokedAt: new Date(), accessTokenExpiry: new Date(Date.now() + 3600e3) }),
      );

      await expect(
        new GoogleAuthService({} as any, context).getToken(USER_ID),
      ).rejects.toMatchObject({ code: 'GOOGLE_NOT_CONNECTED' });
    });

    it('getToken reports GOOGLE_NOT_CONNECTED when there is no record', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(null);

      await expect(
        new GoogleAuthService({} as any, context).getToken(USER_ID),
      ).rejects.toMatchObject({ code: 'GOOGLE_NOT_CONNECTED' });
    });

    it('refreshAccessToken refuses it', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection({ revokedAt: new Date() }));

      await expect(
        new GoogleAuthService({} as any, context).refreshAccessToken(USER_ID),
      ).rejects.toMatchObject({ code: 'GOOGLE_NOT_CONNECTED' });
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    it('getToken still refreshes a connected record whose access token expired', async () => {
      const record: any = storedConnection();
      record.save = jest.fn().mockResolvedValue(undefined);
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(record);

      const { accessToken } = await new GoogleAuthService({} as any, context).getToken(USER_ID);

      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(accessToken).toBe('fresh');
    });
  });

  describe('reconnecting', () => {
    it('clears revokedAt and a rejected refresh with an explicit $unset', async () => {
      store.set(
        'google:oauth:state:state-1',
        JSON.stringify({ userId: USER_ID, scopes: ['openid'], nonce: 'n' }),
      );
      const getTokenSpy = (jest.spyOn(OAuth2Client.prototype, 'getToken') as jest.SpyInstance).mockResolvedValue({
        tokens: {
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          scope: 'openid https://www.googleapis.com/auth/userinfo.email',
          expiry_date: Date.now() + 3600e3,
        },
      });
      (GoogleToken.findOneAndUpdate as jest.Mock).mockResolvedValue({ userId: USER_ID });

      try {
        await new GoogleAuthService({} as any, context).handleAuthCallback('code-1', 'state-1');
      } finally {
        getTokenSpy.mockRestore();
      }

      const [filter, update] = (GoogleToken.findOneAndUpdate as jest.Mock).mock.calls[0];
      expect(filter).toEqual({ userId: USER_ID });
      expect(update.$unset).toEqual({ revokedAt: 1, refreshFailedAt: 1, refreshFailureReason: 1 });
      expect(update.$set).not.toHaveProperty('revokedAt');
      expect(update.$set.googleEmail).toBe('user@example.com');
      expect(update.$set.refreshTokenEncrypted).toEqual(expect.any(String));
    });

    it('drops the access token cached for the old grant', async () => {
      store.set(
        'google:oauth:state:state-1',
        JSON.stringify({ userId: USER_ID, scopes: ['openid'], nonce: 'n' }),
      );
      // Google may already reject this token; getToken would serve it until it expired.
      store.set(TOKEN_CACHE_KEY, JSON.stringify({ accessToken: 'access-1', expiresAt: new Date(Date.now() + 3000e3) }));
      const getTokenSpy = (jest.spyOn(OAuth2Client.prototype, 'getToken') as jest.SpyInstance).mockResolvedValue({
        tokens: {
          access_token: 'access-2',
          refresh_token: 'refresh-2',
          scope: 'openid https://www.googleapis.com/auth/userinfo.email',
          expiry_date: Date.now() + 3600e3,
        },
      });
      (GoogleToken.findOneAndUpdate as jest.Mock).mockResolvedValue({ userId: USER_ID });

      try {
        await new GoogleAuthService({} as any, context).handleAuthCallback('code-1', 'state-1');
      } finally {
        getTokenSpy.mockRestore();
      }

      expect(store.has(TOKEN_CACHE_KEY)).toBe(false);
    });
  });
});
