/**
 * OAuth scope management helpers for Google services
 */

export const GOOGLE_SCOPES: Record<string, string[]> = {
  profile: [
    'https://www.googleapis.com/auth/userinfo.profile',
    'https://www.googleapis.com/auth/userinfo.email',
  ],
  gmail: [
    'https://www.googleapis.com/auth/gmail.modify',
    'https://www.googleapis.com/auth/gmail.send',
    'https://www.googleapis.com/auth/gmail.compose',
    'https://www.googleapis.com/auth/gmail.readonly',
  ],
  gmail_send: [
    'https://www.googleapis.com/auth/gmail.send',
  ],
  gmail_readonly: [
    'https://www.googleapis.com/auth/gmail.readonly',
  ],
  calendar: [
    'https://www.googleapis.com/auth/calendar',
  ],
  calendar_readonly: [
    'https://www.googleapis.com/auth/calendar.readonly',
  ],
  drive: [
    'https://www.googleapis.com/auth/drive',
  ],
  drive_readonly: [
    'https://www.googleapis.com/auth/drive.readonly',
  ],
  drive_file: [
    'https://www.googleapis.com/auth/drive.file',
  ],
  docs: [
    'https://www.googleapis.com/auth/documents',
  ],
  docs_readonly: [
    'https://www.googleapis.com/auth/documents.readonly',
  ],
  sheets: [
    'https://www.googleapis.com/auth/spreadsheets',
  ],
  sheets_readonly: [
    'https://www.googleapis.com/auth/spreadsheets.readonly',
  ],
  slides: [
    'https://www.googleapis.com/auth/presentations',
  ],
  slides_readonly: [
    'https://www.googleapis.com/auth/presentations.readonly',
  ],
  contacts: [
    'https://www.googleapis.com/auth/contacts',
  ],
  contacts_readonly: [
    'https://www.googleapis.com/auth/contacts.readonly',
  ],
  contacts_other: [
    'https://www.googleapis.com/auth/contacts.other.readonly',
  ],
  directory: [
    'https://www.googleapis.com/auth/directory.readonly',
  ],
  tasks: [
    'https://www.googleapis.com/auth/tasks',
  ],
  tasks_readonly: [
    'https://www.googleapis.com/auth/tasks.readonly',
  ],
};

/**
 * Get the default minimal scopes (profile + email).
 */
export function getDefaultScopes(): string[] {
  return [...GOOGLE_SCOPES.profile];
}

/** The services a user chooses between when connecting, in display order. */
export const GOOGLE_CONNECTABLE_SERVICES: string[] = [
  'gmail',
  'calendar',
  'drive',
  'docs',
  'sheets',
  'slides',
  'contacts',
  'tasks',
];

// A Map, not GOOGLE_SCOPES[key]: the key comes from callers (GraphQL, REST,
// tool calls), and a plain-object lookup would also match 'constructor' etc.
const SCOPES_BY_SERVICE = new Map<string, string[]>(Object.entries(GOOGLE_SCOPES));
const KNOWN_SCOPE_URLS = new Set<string>([
  ...Object.values(GOOGLE_SCOPES).flat(),
  'openid',
]);

/**
 * Turn a scope request into scope URLs.
 *
 * Each entry is a service key from GOOGLE_SCOPES (gmail, calendar,
 * drive_readonly, …; case and surrounding space ignored) or one of the scope
 * URLs those keys contain. Any other entry throws, naming it, so a typo or an
 * unsupported service cannot silently produce a consent screen that asks only
 * for the profile. The profile scopes are added unless `includeProfile` is
 * false.
 */
export function resolveRequestedScopes(
  requested: string[] = [],
  options: { includeProfile?: boolean } = {},
): string[] {
  const scopeSet = new Set<string>(options.includeProfile === false ? [] : getDefaultScopes());
  const unknown: string[] = [];

  for (const raw of requested ?? []) {
    const entry = String(raw ?? '').trim();
    if (!entry) continue;
    const serviceScopes = SCOPES_BY_SERVICE.get(entry.toLowerCase());
    if (serviceScopes) {
      serviceScopes.forEach((scope) => scopeSet.add(scope));
    } else if (KNOWN_SCOPE_URLS.has(entry)) {
      scopeSet.add(entry);
    } else {
      unknown.push(entry);
    }
  }

  if (unknown.length > 0) {
    throw Object.assign(
      new Error(
        `Unknown Google service or scope: ${unknown.join(', ')}. ` +
          `Use one of: ${Array.from(SCOPES_BY_SERVICE.keys()).join(', ')}`,
      ),
      { code: 'GOOGLE_UNKNOWN_SCOPE' },
    );
  }
  return Array.from(scopeSet);
}

/** Whether the granted scopes cover one service. */
export interface IGoogleServiceAccess {
  service: string;
  granted: boolean;
  /** Scopes the service needs that were not granted. */
  missingScopes: string[];
}

/**
 * Report, per service, whether the granted scopes cover it. Defaults to the
 * services a user can choose when connecting.
 */
export function getServiceAccess(
  granted: string[] = [],
  services: string[] = GOOGLE_CONNECTABLE_SERVICES,
): IGoogleServiceAccess[] {
  return services.map((service) => {
    const missingScopes = getMissingScopes(granted ?? [], SCOPES_BY_SERVICE.get(service) ?? []);
    return { service, granted: missingScopes.length === 0, missingScopes };
  });
}

/**
 * Get the combined scopes for a list of service names. Unknown names are
 * ignored; use resolveRequestedScopes to reject them instead.
 */
export function getScopesForServices(services: string[]): string[] {
  const scopeSet = new Set<string>(getDefaultScopes());
  for (const svc of services) {
    const scopes = SCOPES_BY_SERVICE.get(svc);
    if (scopes) {
      for (const scope of scopes) {
        scopeSet.add(scope);
      }
    }
  }
  return Array.from(scopeSet);
}

/**
 * Check whether all required scopes are present in the granted set.
 */
export function hasRequiredScopes(granted: string[], required: string[]): boolean {
  const grantedSet = new Set(granted);
  return required.every((scope) => grantedSet.has(scope));
}

/**
 * Return the scopes from required that are NOT in granted.
 */
export function getMissingScopes(granted: string[], required: string[]): string[] {
  const grantedSet = new Set(granted);
  return required.filter((scope) => !grantedSet.has(scope));
}
