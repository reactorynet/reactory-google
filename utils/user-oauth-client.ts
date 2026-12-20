import { OAuth2Client, OAuth2ClientOptions } from 'google-auth-library';

export interface IUserAccessToken {
  accessToken: string;
  expiresAt: Date;
}

export interface IUserTokenSource {
  /** The user's current access token, refreshed when due. */
  current: () => Promise<IUserAccessToken>;
  /**
   * Google answered 401 to a request made with `rejectedAccessToken`. Drop it,
   * get a new one (recording a rejected grant) and return it, or throw.
   */
  rejected: (rejectedAccessToken: string) => Promise<IUserAccessToken>;
}

/** Error codes that mean the user has to reconnect; they replace Google's 401. */
const RECONNECT_CODES = ['GOOGLE_RECONNECT_REQUIRED', 'GOOGLE_NOT_CONNECTED'];

const httpStatus = (err: any): number => Number(err?.response?.status ?? err?.status);

const isReadableStream = (data: any): boolean =>
  data !== null && typeof data === 'object' && typeof data.pipe === 'function';

const toCredentials = (token: IUserAccessToken) => ({
  access_token: token.accessToken,
  expiry_date: token.expiresAt.getTime(),
});

/**
 * An OAuth2Client for one user's stored Google connection.
 *
 * It holds only an access token (the refresh token stays encrypted in the
 * database), so what the library would do with a refresh token goes through
 * the token source instead:
 *
 * - Before each request the library renews a token that expires within five
 *   minutes. With no refresh token and no `refreshHandler` it threw "No refresh
 *   token is set." instead, for the last minutes of every token. The
 *   `refreshHandler` asks the source for the current token.
 * - A 401 means Google rejected the token before its expiry (access removed at
 *   Google, token revoked). The source drops it and refreshes, which records a
 *   rejected grant; the request is then sent once more with the new token,
 *   unless its body is a stream that has already been read. 403 is left alone:
 *   Google also uses it for missing scopes, permissions and rate limits.
 */
export class UserOAuth2Client extends OAuth2Client {
  private readonly tokenSource: IUserTokenSource;

  constructor(options: OAuth2ClientOptions, tokenSource: IUserTokenSource) {
    super(options);
    this.tokenSource = tokenSource;
    this.refreshHandler = async () => toCredentials(await tokenSource.current());
  }

  protected async requestAsync<T>(opts: any, reAuthRetried = false): Promise<any> {
    try {
      return await super.requestAsync<T>(opts, reAuthRetried);
    } catch (err) {
      if (reAuthRetried || httpStatus(err) !== 401) throw err;

      let fresh: IUserAccessToken;
      try {
        fresh = await this.tokenSource.rejected(String(this.credentials.access_token || ''));
      } catch (recoveryError: any) {
        if (RECONNECT_CODES.includes(recoveryError?.code)) throw recoveryError;
        // No new token now (a network failure, say): report what Google said.
        throw err;
      }

      this.setCredentials(toCredentials(fresh));
      if (isReadableStream(opts?.data)) throw err;
      return super.requestAsync<T>(opts, true);
    }
  }
}
