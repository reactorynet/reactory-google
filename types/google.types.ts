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

export interface IGoogleConnection {
  userId: string;
  googleEmail?: string;
  status: GoogleConnectionStatus;
  grantedScopes: string[];
  connectedAt?: Date;
  lastRefreshedAt?: Date;
  /** Expiry of the current access token (matches GoogleConnection.expiresAt in the schema). */
  expiresAt?: Date;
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
