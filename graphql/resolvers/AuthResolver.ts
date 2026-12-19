import Reactory from '@reactorynet/reactory-core';
import { roles } from '@reactory/server-core/authentication/decorators';
import { resolver, query, mutation, property } from '@reactory/server-core/models/graphql/decorators/resolver';
import { getServiceAccess } from '../../utils/scope-helpers';

@resolver
class AuthResolver {
  resolver: any;

  @roles(['USER'], 'args.context')
  @query('googleConnectionStatus')
  async getConnectionStatus(
    _obj: any,
    params: { services?: string[] | null; verify?: boolean | null },
    context: Reactory.Server.IReactoryContext,
  ) {
    const authService = context.getService('google.GoogleAuthService@1.0.0') as any;
    if (!authService) throw new Error('Google Auth Service not available');
    return authService.getConnectionStatus(String(context.user._id), {
      services: params?.services ?? undefined,
      verify: params?.verify === true,
    });
  }

  @roles(['USER'], 'args.context')
  @query('googleAuthUrl')
  async getAuthUrl(
    _obj: any,
    params: { scopes?: string[]; returnTo?: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    const authService = context.getService('google.GoogleAuthService@1.0.0') as any;
    if (!authService) throw new Error('Google Auth Service not available');
    const url = await authService.getAuthorizationUrl(
      String(context.user._id),
      params.scopes || [],
      { returnTo: params.returnTo },
    );
    return { url };
  }

  @roles(['USER'], 'args.context')
  @mutation('googleDisconnect')
  async disconnect(
    _obj: any,
    _params: Record<string, unknown>,
    context: Reactory.Server.IReactoryContext,
  ) {
    const authService = context.getService('google.GoogleAuthService@1.0.0') as any;
    if (!authService) throw new Error('Google Auth Service not available');
    await authService.revokeAccess(String(context.user._id));
    return true;
  }

  @roles(['USER'], 'args.context')
  @mutation('googleDisconnectAccount')
  async disconnectAccount(
    _obj: any,
    _params: Record<string, unknown>,
    context: Reactory.Server.IReactoryContext,
  ) {
    const authService = context.getService('google.GoogleAuthService@1.0.0') as any;
    if (!authService) throw new Error('Google Auth Service not available');
    const result = await authService.revokeAccess(String(context.user._id));
    return {
      removed: result?.removed === true,
      revokedAtGoogle: result?.revokedAtGoogle === true,
      googleEmail: result?.googleEmail || null,
    };
  }

  @roles(['USER'], 'args.context')
  @mutation('googleRequestScopes')
  async requestScopes(
    _obj: any,
    params: { scopes: string[]; returnTo?: string },
    context: Reactory.Server.IReactoryContext,
  ) {
    const authService = context.getService('google.GoogleAuthService@1.0.0') as any;
    if (!authService) throw new Error('Google Auth Service not available');
    const url = await authService.requestAdditionalScopes(
      String(context.user._id),
      params.scopes,
      { returnTo: params.returnTo },
    );
    return { url };
  }

  /**
   * Field resolver — the schema exposes `GoogleConnection.email`, but the service
   * contract returns `googleEmail`. Map between them so the connect form shows
   * the connected account's address instead of `null`.
   */
  @property('GoogleConnection', 'email')
  resolveEmail(obj: any): string | null {
    return obj?.googleEmail ?? obj?.email ?? null;
  }

  /**
   * Field resolver — surface the access-token expiry (the service returns
   * `expiresAt` for connected / expired / revoked tokens).
   */
  @property('GoogleConnection', 'expiresAt')
  resolveExpiresAt(obj: any): Date | null {
    return obj?.expiresAt ?? null;
  }

  // The fields below are non-null in the schema. The service always sets them;
  // these keep an older or partial status object (CLI, REST) from failing the query.

  @property('GoogleConnection', 'needsReconnect')
  resolveNeedsReconnect(obj: any): boolean {
    return Boolean(obj?.needsReconnect);
  }

  @property('GoogleConnection', 'missingScopes')
  resolveMissingScopes(obj: any): string[] {
    return Array.isArray(obj?.missingScopes) ? obj.missingScopes : [];
  }

  @property('GoogleConnection', 'services')
  resolveServices(obj: any): any[] {
    return Array.isArray(obj?.services) ? obj.services : getServiceAccess(obj?.grantedScopes ?? []);
  }
}

export default AuthResolver;
