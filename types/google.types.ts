/**
 * Core Google types shared across all services
 */

export enum GoogleConnectionStatus {
  DISCONNECTED = 'DISCONNECTED',
  AUTHORIZING = 'AUTHORIZING',
  CONNECTED = 'CONNECTED',
  TOKEN_EXPIRED = 'TOKEN_EXPIRED',
  REVOKED = 'REVOKED',
  PARTIAL_ACCESS = 'PARTIAL_ACCESS',
}

export interface IGoogleToken {
  userId: any;
  accessTokenEncrypted: string;
  refreshTokenEncrypted: string;
  accessTokenExpiry: Date;
  grantedScopes: string[];
  googleEmail: string;
  googleUserId: string;
  encryptionSalt: string;
  connectedAt: Date;
  lastRefreshedAt?: Date;
  revokedAt?: Date;
  /** When Google rejected the refresh token; the user must reconnect. */
  refreshFailedAt?: Date;
  /** Google's error for that rejection, e.g. `invalid_grant`. */
  refreshFailureReason?: string;
  metadata?: any;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface IGoogleSyncState {
  userId: any;
  service: 'gmail' | 'calendar' | 'drive' | 'contacts' | 'tasks';
  resourceId?: string;
  syncToken?: string;
  historyId?: string;
  lastSyncAt?: Date;
  status: 'idle' | 'syncing' | 'error';
  syncMetadata?: any;
}

export interface IGoogleWebhookChannel {
  userId: any;
  channelId: string;
  resourceId: string;
  service: 'gmail' | 'calendar';
  resourceType?: string;
  calendarId?: string;
  googleEmail?: string;
  labelIds?: string[];
  syncCursor?: string | null;
  partnerKey?: string | null;
  expiration: Date;
  token: string;
  active: boolean;
}

export interface IGoogleModuleConfig {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  tokenEncryptionKey: string;
  pubSubProjectId?: string;
  pubSubTopicName?: string;
  pubSubVerificationToken?: string;
  authSuccessRedirect?: string;
  authFailureRedirect?: string;
  defaultScopes?: string[];
  enableWebhooks?: boolean;
  cacheEnabled?: boolean;
}

/** Whether the granted scopes cover one service (see utils/scope-helpers). */
export interface IGoogleServiceAccess {
  service: string;
  granted: boolean;
  missingScopes: string[];
}

export interface IGoogleAuthUrlOptions {
  /**
   * The client page the OAuth callback returns the user to, as a path on the
   * client application (`/profile?tab=connections`). The callback adds
   * `google=connected|error` (and `reason` for an error).
   */
  returnTo?: string;
}

export interface IGoogleConnectionStatusOptions {
  /**
   * Services the caller needs (same entries as getAuthorizationUrl). When any
   * of their scopes is missing the status is PARTIAL_ACCESS.
   */
  services?: string[];
  /**
   * Refresh an access token that is due before reporting, so a grant Google
   * no longer honours shows as TOKEN_EXPIRED. Costs at most one call to Google.
   */
  verify?: boolean;
}

export interface IGoogleConnection {
  userId: string;
  googleEmail?: string;
  status: GoogleConnectionStatus;
  grantedScopes: string[];
  connectedAt?: Date;
  lastRefreshedAt?: Date;
  /** Expiry of the current access token (matches GoogleConnection.expiresAt in the schema). */
  expiresAt?: Date;
  /** The user must go through consent again before Google calls can work. */
  needsReconnect?: boolean;
  /** Why: `revoked`, or Google's refresh error such as `invalid_grant`. */
  reconnectReason?: string;
  /** When Google rejected the refresh token. */
  refreshFailedAt?: Date;
  /** Scopes the requested services need that were not granted. */
  missingScopes?: string[];
  /** Per-service coverage of the granted scopes. */
  services?: IGoogleServiceAccess[];
}

/** Outcome of GoogleAuthService.revokeAccess (disconnecting a Google account). */
export interface IGoogleDisconnectResult {
  userId: string;
  /** A stored connection existed and its credentials were deleted. */
  removed: boolean;
  /**
   * Google accepted the revocation of the grant. When false and `removed` is
   * true, this server can no longer use the account, but the grant may still be
   * listed in the user's Google Account until they remove it there.
   */
  revokedAtGoogle: boolean;
  /** The Google account that was connected, when known. */
  googleEmail?: string;
}

export type GoogleCacheKeyPrefix = 'google';
