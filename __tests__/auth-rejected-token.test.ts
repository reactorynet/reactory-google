/**
 * Regression tests for access tokens Google rejects, and for tokens near expiry.
 *
 * `getAuthorizedClient` used to hand googleapis a plain OAuth2Client holding only
 * an access token. Two things went wrong with that:
 *
 * - When Google answered 401 to a token that had not expired (access removed at
 *   Google, token revoked), nothing was recorded: the status kept saying
 *   CONNECTED and every call failed until the cached token expired.
 * - The library renews a token that expires within five minutes before each
 *   request, which it cannot do without a refresh token, so for the last minutes
 *   of every token each call failed with "No refresh token is set.".
 *
 * The HTTP layer is stubbed at the client's transporter, so the library's own
 * request path (headers, its retry rules) runs for real. No call reaches Google.
 */

import { OAuth2Client } from 'google-auth-library';
import { GoogleAuthService } from '../services/GoogleAuthService';
import { GoogleToken } from '../models/GoogleToken';
import { encryptToken, generateEncryptionSalt } from '../utils/token-encryption';

jest.mock('../models/GoogleToken');
jest.mock('../models/GoogleSyncState');
jest.mock('../models/GoogleWebhookChannel');

const KEY = 'test-master-encryption-key-32-chars-long!';
const USER_ID = 'user123';
const TOKEN_CACHE_KEY = `google:token:${USER_ID}`;
const API_URL = 'https://www.googleapis.com/drive/v3/about';

const storedConnection = (accessToken: string, expiresInMs: number) => {
  const salt = generateEncryptionSalt();
  return {
    userId: USER_ID,
    googleEmail: 'user@example.com',
    accessTokenEncrypted: encryptToken(accessToken, KEY, salt),
    refreshTokenEncrypted: encryptToken('refresh-token-1', KEY, salt),
    encryptionSalt: salt,
    accessTokenExpiry: new Date(Date.now() + expiresInMs),
    grantedScopes: ['openid', 'https://www.googleapis.com/auth/drive'],
    connectedAt: new Date(),
    save: jest.fn().mockResolvedValue(undefined),
  };
};

/** Shaped like a GaxiosError: the library reads `response.status` and `response.config`. */
const httpError = (status: number) =>
  Object.assign(new Error(`Request failed with status ${status}`), {
    status,
    config: {},
    response: { status, data: { error: { code: status } }, headers: {}, config: {} },
  });

const invalidGrant = () =>
  Object.assign(new Error('invalid_grant'), {
    response: { data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' } },
  });

/** The Authorization header the library sent (a plain object in v9, Headers in v10). */
const bearerOf = (opts: any): string | undefined =>
  typeof opts?.headers?.get === 'function' ? opts.headers.get('authorization') : opts?.headers?.Authorization;

describe('GoogleAuthService: tokens Google rejects', () => {
  const originalEnv = process.env;
  let store: Map<string, string>;
  let redis: any;
  let audit: any;
  let context: any;
  let refreshSpy: jest.SpyInstance;
  let transport: jest.Mock;
  /** The bearer token of each request, read when it was sent (the library reuses `opts`). */
  let sent: Array<string | undefined>;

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
    // Overloaded method (callback and promise forms): its spy is used untyped.
    refreshSpy = (jest.spyOn(OAuth2Client.prototype, 'refreshAccessToken') as jest.SpyInstance).mockResolvedValue({
      credentials: { access_token: 'fresh', expiry_date: Date.now() + 3600e3 },
    });
    (GoogleToken.updateOne as jest.Mock).mockResolvedValue({ modifiedCount: 1 });
    transport = jest.fn();
    sent = [];
  });

  afterEach(() => {
    process.env = originalEnv;
    refreshSpy.mockRestore();
  });

  /** A client for the user, with its HTTP layer replaced by `transport`. */
  const clientFor = async () => {
    const client: any = await new GoogleAuthService({} as any, context).getAuthorizedClient(USER_ID);
    client.transporter.request = (opts: any) => {
      sent.push(bearerOf(opts));
      return transport(opts);
    };
    return client;
  };

  describe('a 401 on a token that has not expired', () => {
    it('drops the token, refreshes and sends the request again with the new one', async () => {
      const record = storedConnection('access-token-1', 30 * 60e3);
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(record);
      const rejectedEncrypted = record.accessTokenEncrypted;
      transport.mockRejectedValueOnce(httpError(401)).mockResolvedValueOnce({ status: 200, data: { ok: true } });

      const client = await clientFor();
      const res = await client.request({ url: API_URL });

      expect(res.data).toEqual({ ok: true });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(sent).toEqual(['Bearer access-token-1', 'Bearer fresh']);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      // Only the record still holding the rejected token is marked spent.
      expect(GoogleToken.updateOne).toHaveBeenCalledWith(
        { userId: USER_ID, accessTokenEncrypted: rejectedEncrypted },
        { $set: { accessTokenExpiry: expect.any(Date) } },
      );
      expect(audit.logAuthEvent).toHaveBeenCalledWith(USER_ID, 'access_token_rejected', {});
      expect(JSON.parse(store.get(TOKEN_CACHE_KEY) as string).accessToken).toBe('fresh');
    });

    it('records a grant Google rejects and asks for a reconnect', async () => {
      const record = storedConnection('access-token-1', 30 * 60e3);
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(record);
      refreshSpy.mockRejectedValue(invalidGrant());
      transport.mockRejectedValue(httpError(401));

      const client = await clientFor();
      await expect(client.request({ url: API_URL })).rejects.toMatchObject({
        code: 'GOOGLE_RECONNECT_REQUIRED',
        reason: 'invalid_grant',
      });

      expect(transport).toHaveBeenCalledTimes(1);
      expect(GoogleToken.updateOne).toHaveBeenCalledWith(
        { userId: USER_ID, refreshTokenEncrypted: record.refreshTokenEncrypted },
        { $set: { refreshFailedAt: expect.any(Date), refreshFailureReason: 'invalid_grant' } },
      );
      expect(store.has(TOKEN_CACHE_KEY)).toBe(false);
    });

    it('uses a token another request already replaced, without asking Google', async () => {
      (GoogleToken.findOne as jest.Mock)
        .mockResolvedValueOnce(storedConnection('access-token-1', 30 * 60e3))
        .mockResolvedValueOnce(storedConnection('access-token-2', 55 * 60e3));
      transport.mockRejectedValueOnce(httpError(401)).mockResolvedValueOnce({ status: 200, data: {} });

      const client = await clientFor();
      await client.request({ url: API_URL });

      expect(refreshSpy).not.toHaveBeenCalled();
      expect(GoogleToken.updateOne).not.toHaveBeenCalled();
      expect(sent).toEqual(['Bearer access-token-1', 'Bearer access-token-2']);
    });

    it('sends the request again only once', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection('access-token-1', 30 * 60e3));
      transport.mockRejectedValue(httpError(401));

      const client = await clientFor();
      await expect(client.request({ url: API_URL })).rejects.toMatchObject({ status: 401 });

      expect(transport).toHaveBeenCalledTimes(2);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
    });

    it("reports Google's 401 when no new token can be fetched, and leaves the token marked spent", async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection('access-token-1', 30 * 60e3));
      refreshSpy.mockRejectedValue(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }));
      transport.mockRejectedValue(httpError(401));

      const client = await clientFor();
      await expect(client.request({ url: API_URL })).rejects.toMatchObject({ status: 401 });

      expect(transport).toHaveBeenCalledTimes(1);
      expect(GoogleToken.updateOne).toHaveBeenCalledWith(
        expect.objectContaining({ userId: USER_ID }),
        { $set: { accessTokenExpiry: expect.any(Date) } },
      );
    });

    it('does not resend a request whose body is a stream, but still replaces the token', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection('access-token-1', 30 * 60e3));
      transport.mockRejectedValue(httpError(401));

      const client = await clientFor();
      const body = { pipe: jest.fn(), on: jest.fn() };
      await expect(client.request({ url: API_URL, method: 'POST', data: body })).rejects.toMatchObject({ status: 401 });

      expect(transport).toHaveBeenCalledTimes(1);
      expect(refreshSpy).toHaveBeenCalledTimes(1);
      expect(client.credentials.access_token).toBe('fresh');
    });
  });

  it('leaves a 403 alone: it is not a rejected token', async () => {
    (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection('access-token-1', 30 * 60e3));
    transport.mockRejectedValue(httpError(403));

    const client = await clientFor();
    await expect(client.request({ url: API_URL })).rejects.toMatchObject({ status: 403 });

    expect(transport).toHaveBeenCalledTimes(1);
    expect(refreshSpy).not.toHaveBeenCalled();
    expect(GoogleToken.updateOne).not.toHaveBeenCalled();
  });

  describe('a token in its last five minutes', () => {
    it('is refused by a plain client that has no refresh token', async () => {
      const plain = new OAuth2Client({ clientId: 'id', clientSecret: 'secret' });
      plain.setCredentials({ access_token: 'access-token-1', expiry_date: Date.now() + 3 * 60e3 });
      await expect(plain.getRequestHeaders(API_URL)).rejects.toThrow('No refresh token is set.');
    });

    it('is used for the request instead of failing', async () => {
      (GoogleToken.findOne as jest.Mock).mockResolvedValue(storedConnection('access-token-1', 3 * 60e3));
      transport.mockResolvedValue({ status: 200, data: {} });

      const client = await clientFor();
      await client.request({ url: API_URL });

      expect(transport).toHaveBeenCalledTimes(1);
      expect(sent).toEqual(['Bearer access-token-1']);
      expect(refreshSpy).not.toHaveBeenCalled();
    });
  });
});
