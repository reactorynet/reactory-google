/**
 * Google Workspace AI Macros
 *
 * Callable Reactor macros for Google Workspace operations.
 *
 * Each entry conforms to the standard reactor macro/tool contract —
 * a `MacroComponentDefinition` carrying a `component` function plus one or more
 * `tools` — so `ReactorMacroService.collectMacros` registers it and personas can
 * expose the tools to the model. The component resolves Google services from
 * `state.context.getService(...)`.
 *
 * NOTE: the previous implementation used the legacy `Reactory.AI.IMacro` shape
 * (`handler` + `parameters[]`), which lacks the `component` field the registry
 * requires — so every macro was rejected as an "Invalid macro definition".
 */

import {
  ChatState,
  MacroComponentDefinition,
  MacroToolDefinition,
} from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';
import { GOOGLE_SLIDE_LAYOUTS } from '../../types/slides.types';

const GOOGLE_NS = 'google';
const GOOGLE_VERSION = '1.0.0';
const ROLE_SET = ['USER', 'ADMIN'];

/** Structured success envelope returned by every Google macro. */
const ok = (tool: string, params: any, data: any, message?: string) => ({
  success: true,
  data,
  tool,
  params,
  ...(message ? { message } : {}),
});

/** Structured failure envelope returned by every Google macro. */
const fail = (tool: string, params: any, error: string, instructions?: string) => ({
  success: false,
  error,
  tool,
  params,
  ...(instructions ? { instructions } : {}),
});

const RECONNECT_INSTRUCTIONS =
  'Call GetAuthUrl with the services this task needs and give the user the link to reconnect their Google account, then retry once they have.';

/** What the agent should do next, keyed by the codes GoogleAuthService throws. */
const AUTH_ERROR_INSTRUCTIONS = new Map<string, string>([
  [
    'GOOGLE_NOT_CONNECTED',
    "The user's Google account is not connected. Call GetAuthUrl with the services this task needs and give the user the link to connect it.",
  ],
  [
    'GOOGLE_RECONNECT_REQUIRED',
    `Google no longer accepts this user's stored credentials: access was removed at Google or has expired. ${RECONNECT_INSTRUCTIONS}`,
  ],
  [
    'GOOGLE_UNKNOWN_SCOPE',
    'Use service names: gmail, calendar, drive, docs, sheets, slides, contacts, tasks, or their _readonly variants.',
  ],
]);

/**
 * Failure envelope for a thrown error. Adds the error's code and, for an
 * authorisation problem, instructions that send the agent to GetAuthUrl.
 */
const failFrom = (tool: string, params: any, error: unknown) => {
  const err: any = error;
  const message = error instanceof Error ? error.message : 'Unknown error';
  const code = typeof err?.code === 'string' || typeof err?.code === 'number' ? err.code : undefined;

  let instructions = typeof code === 'string' ? AUTH_ERROR_INSTRUCTIONS.get(code) : undefined;
  if (!instructions && code === 403 && /insufficient authentication scopes/i.test(message)) {
    instructions = `The Google connection lacks a permission this task needs. ${RECONNECT_INSTRUCTIONS}`;
  } else if (!instructions && code === 401) {
    instructions =
      'Google rejected the access token. Call GetConnectionStatus, and if it reports needsReconnect, ' +
      'call GetAuthUrl with the services this task needs and give the user the link to reconnect.';
  }

  return {
    ...fail(tool, params, message, instructions),
    ...(code !== undefined ? { code } : {}),
  };
};

// ─────────────────────────────────────────────────────────────────────────────
// GetConnectionStatus
// ─────────────────────────────────────────────────────────────────────────────
const GetConnectionStatus = async (params: any, state: ChatState) => {
  const { context } = state;
  const authService = context?.getService('google.GoogleAuthService@1.0.0') as any;
  if (!authService) return fail('GetConnectionStatus', params, 'Google Auth Service not available');
  try {
    const services: string[] | undefined = Array.isArray(params?.services) ? params.services : undefined;
    const data = await authService.getConnectionStatus(String(context.user?._id), {
      services,
      verify: true,
    });
    let message: string | undefined;
    if (data?.needsReconnect) {
      message = `The Google account must be reconnected (${data.reconnectReason}). ${RECONNECT_INSTRUCTIONS}`;
    } else if (data?.status === 'PARTIAL_ACCESS') {
      const lacking = (data.services || [])
        .filter((access: any) => services?.includes(access.service) && !access.granted)
        .map((access: any) => access.service);
      message =
        `The Google account is connected but lacks permissions for: ${lacking.join(', ') || (data.missingScopes || []).join(', ')}. ` +
        'Call GetAuthUrl with those services and give the user the link.';
    }
    return ok('GetConnectionStatus', params, data, message);
  } catch (error) {
    return failFrom('GetConnectionStatus', params, error);
  }
};

const GetConnectionStatusMacro: MacroComponentDefinition<typeof GetConnectionStatus> = {
  nameSpace: GOOGLE_NS,
  name: 'GetConnectionStatus',
  version: GOOGLE_VERSION,
  component: GetConnectionStatus,
  description: "Check the current user's Google Workspace connection status",
  alias: 'GetConnectionStatus',
  runat: 'server',
  icon: 'link',
  roles: ROLE_SET,
  tags: ['google', 'auth', 'status'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'GetConnectionStatus',
        icon: 'link',
        description:
          "Check whether the current user's Google Workspace account is connected and usable. Refreshes the access token if it is due, so it also detects access the user removed at Google. Returns status (CONNECTED, PARTIAL_ACCESS, TOKEN_EXPIRED, REVOKED or DISCONNECTED), needsReconnect, and per-service coverage in services[]. Pass services to check that a task's permissions are granted.",
        parameters: {
          type: 'object',
          properties: {
            services: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Services the task needs: gmail, calendar, drive, docs, sheets, slides, contacts, tasks. Missing permissions make the status PARTIAL_ACCESS.',
            },
          },
          required: [],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// GetAuthUrl
//
// Generates the Google OAuth consent URL for the current user. This is the
// tool-call half of the "connect your Google account" flow: the agent can hand
// the user a link without any UI being mounted. The same URL is exposed to
// forms via the `google.GoogleAuthUrlWidget@1.0.0` client widget, which calls
// the equivalent `googleAuthUrl` GraphQL query.
//
// `services` takes service names (gmail, calendar, drive, docs, sheets,
// slides, contacts, tasks, or their _readonly variants); GoogleAuthService maps them to
// scope URLs and rejects unknown names. Omitting it requests the profile only.
// ─────────────────────────────────────────────────────────────────────────────
const GetAuthUrl = async (params: any, state: ChatState) => {
  const { context } = state;
  const authService = context?.getService('google.GoogleAuthService@1.0.0') as any;
  if (!authService) return fail('GetAuthUrl', params, 'Google Auth Service not available');

  const userId = String(context.user?._id);
  if (!userId || userId === 'undefined') {
    return fail(
      'GetAuthUrl',
      params,
      'No authenticated user in context',
      'GetAuthUrl requires a signed-in user — the consent URL is bound to a user id via the OAuth state parameter.',
    );
  }

  try {
    const services = Array.isArray(params.services) ? params.services : [];
    const url = await authService.getAuthorizationUrl(userId, services);
    return ok('GetAuthUrl', params, { url, services }, 'Open this URL in a browser to grant Google Workspace access.');
  } catch (error) {
    return failFrom('GetAuthUrl', params, error);
  }
};

const GetAuthUrlMacro: MacroComponentDefinition<typeof GetAuthUrl> = {
  nameSpace: GOOGLE_NS,
  name: 'GetAuthUrl',
  version: GOOGLE_VERSION,
  component: GetAuthUrl,
  description: 'Generate the Google OAuth consent URL for the current user',
  alias: 'GetAuthUrl',
  runat: 'server',
  icon: 'link',
  roles: ROLE_SET,
  tags: ['google', 'auth', 'oauth', 'url', 'connect'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'GetAuthUrl',
        icon: 'link',
        description:
          'Generate a Google OAuth consent URL the user can open to grant Workspace access (Gmail, Calendar, Drive, Docs, Sheets, Slides, Contacts, Tasks). Returns { url }. Use when Google calls fail with an expired or revoked token.',
        parameters: {
          type: 'object',
          properties: {
            services: {
              type: 'array',
              items: { type: 'string' },
              description:
                'Services to request: gmail, calendar, drive, docs, sheets, slides, contacts, tasks, or their _readonly variants (e.g. drive_readonly). Unknown names are an error. Omit for the profile only.',
            },
          },
          required: [],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// DisconnectGoogle
//
// Ends the current user's Google Workspace connection: GoogleAuthService
// revokes the grant at Google and deletes the stored credentials, the cached
// token and the sync cursors. Not safe for auto-execution, so approval modes
// ask the user first; `confirm: true` is required as well, so a bare call does
// nothing.
// ─────────────────────────────────────────────────────────────────────────────
const GOOGLE_ACCOUNT_CONNECTIONS_URL = 'https://myaccount.google.com/permissions';

const DisconnectGoogle = async (params: any, state: ChatState) => {
  const { context } = state;
  const authService = context?.getService('google.GoogleAuthService@1.0.0') as any;
  if (!authService) return fail('DisconnectGoogle', params, 'Google Auth Service not available');

  const userId = String(context.user?._id);
  if (!userId || userId === 'undefined') {
    return fail('DisconnectGoogle', params, 'No authenticated user in context');
  }

  if (params?.confirm !== true) {
    return fail(
      'DisconnectGoogle',
      params,
      'Disconnect not confirmed',
      'Ask the user to confirm that they want to disconnect their Google account, then call DisconnectGoogle again with confirm: true.',
    );
  }

  try {
    const result = await authService.revokeAccess(userId);
    if (!result?.removed) {
      return ok('DisconnectGoogle', params, result, 'No Google account was connected, so there was nothing to remove.');
    }
    const message = result.revokedAtGoogle
      ? 'Google account disconnected: access was revoked at Google and the stored credentials were deleted.'
      : `Google account disconnected: the stored credentials were deleted, but Google did not confirm the revocation. The user can remove the app from their Google Account at ${GOOGLE_ACCOUNT_CONNECTIONS_URL}.`;
    return ok('DisconnectGoogle', params, result, message);
  } catch (error) {
    return failFrom('DisconnectGoogle', params, error);
  }
};

const DisconnectGoogleMacro: MacroComponentDefinition<typeof DisconnectGoogle> = {
  nameSpace: GOOGLE_NS,
  name: 'DisconnectGoogle',
  version: GOOGLE_VERSION,
  component: DisconnectGoogle,
  description: "Disconnect the current user's Google Workspace account and delete its stored credentials",
  alias: 'DisconnectGoogle',
  runat: 'server',
  icon: 'link_off',
  roles: ROLE_SET,
  tags: ['google', 'auth', 'oauth', 'disconnect', 'revoke'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'DisconnectGoogle',
        icon: 'link_off',
        description:
          "Disconnect the current user's Google Workspace account: revoke the access granted to this app at Google and delete the stored credentials. Every Google tool stops working until the user connects again. Only call it when the user has asked to disconnect, and pass confirm: true once they have confirmed. Returns { removed, revokedAtGoogle, googleEmail }.",
        parameters: {
          type: 'object',
          properties: {
            confirm: {
              type: 'boolean',
              description: 'Must be true. Set it only after the user has confirmed they want to disconnect.',
            },
          },
          required: ['confirm'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// SendEmail
// ─────────────────────────────────────────────────────────────────────────────
const SendEmail = async (params: any, state: ChatState) => {
  const { context } = state;
  const gmailService = context?.getService('google.GmailService@1.0.0') as any;
  if (!gmailService) return fail('SendEmail', params, 'Gmail Service not available');
  try {
    const data = await gmailService.sendMessage(String(context.user?._id), params);
    return ok('SendEmail', params, data, 'Email sent');
  } catch (error) {
    return failFrom('SendEmail', params, error);
  }
};

const SendEmailMacro: MacroComponentDefinition<typeof SendEmail> = {
  nameSpace: GOOGLE_NS,
  name: 'SendEmail',
  version: GOOGLE_VERSION,
  component: SendEmail,
  description: 'Send an email via Gmail on behalf of the connected user',
  alias: 'SendEmail',
  runat: 'server',
  icon: 'send',
  roles: ROLE_SET,
  tags: ['google', 'gmail', 'email', 'send'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      function: {
        name: 'SendEmail',
        icon: 'send',
        description: 'Compose and send an email via Gmail on behalf of the connected user.',
        parameters: {
          type: 'object',
          properties: {
            to: { type: 'array', items: { type: 'string' }, description: 'Recipient email addresses' },
            cc: { type: 'array', items: { type: 'string' }, description: 'CC recipients' },
            bcc: { type: 'array', items: { type: 'string' }, description: 'BCC recipients' },
            subject: { type: 'string', description: 'Email subject' },
            body: { type: 'string', description: 'Email body (HTML or plain text)' },
            isHtml: { type: 'boolean', description: 'Whether the body is HTML' },
          },
          required: ['to', 'subject', 'body'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// SearchEmail
// ─────────────────────────────────────────────────────────────────────────────
const SearchEmail = async (params: any, state: ChatState) => {
  const { context } = state;
  const gmailService = context?.getService('google.GmailService@1.0.0') as any;
  if (!gmailService) return fail('SearchEmail', params, 'Gmail Service not available');
  try {
    // `metadata` keeps search results compact (headers + snippet, no body); pass
    // bodyFormat: 'text' when full message bodies are actually needed.
    const data = await gmailService.listMessages(String(context.user?._id), {
      query: params.query,
      maxResults: params.maxResults || 10,
      bodyFormat: params.bodyFormat || 'metadata',
    });
    return ok('SearchEmail', params, data);
  } catch (error) {
    return failFrom('SearchEmail', params, error);
  }
};

const SearchEmailMacro: MacroComponentDefinition<typeof SearchEmail> = {
  nameSpace: GOOGLE_NS,
  name: 'SearchEmail',
  version: GOOGLE_VERSION,
  component: SearchEmail,
  description: 'Search Gmail messages using Gmail query syntax',
  alias: 'SearchEmail',
  runat: 'server',
  icon: 'search',
  roles: ROLE_SET,
  tags: ['google', 'gmail', 'search', 'email'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'SearchEmail',
        icon: 'search',
        description: 'Search Gmail messages using Gmail query syntax (e.g. "from:user@example.com is:unread"). Returns compact results by default (metadata: subject/from/date/snippet); request bodyFormat "text" for message bodies.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Gmail search query (e.g. "from:user@example.com")' },
            maxResults: { type: 'number', description: 'Maximum results to return (default 10)' },
            bodyFormat: { type: 'string', description: 'Body detail: metadata (headers+snippet only, default), text (plain text, HTML stripped), html, or full' },
          },
          required: ['query'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// CreateCalendarEvent
// ─────────────────────────────────────────────────────────────────────────────
const CreateCalendarEvent = async (params: any, state: ChatState) => {
  const { context } = state;
  const calendarService = context?.getService('google.CalendarService@1.0.0') as any;
  if (!calendarService) return fail('CreateCalendarEvent', params, 'Calendar Service not available');
  try {
    const { calendarId = 'primary', ...eventData } = params;
    const data = await calendarService.createEvent(String(context.user?._id), calendarId, eventData);
    return ok('CreateCalendarEvent', params, data, 'Calendar event created');
  } catch (error) {
    return failFrom('CreateCalendarEvent', params, error);
  }
};

const CreateEventMacro: MacroComponentDefinition<typeof CreateCalendarEvent> = {
  nameSpace: GOOGLE_NS,
  name: 'CreateCalendarEvent',
  version: GOOGLE_VERSION,
  component: CreateCalendarEvent,
  description: 'Create a Google Calendar event for the connected user',
  alias: 'CreateCalendarEvent',
  runat: 'server',
  icon: 'event',
  roles: ROLE_SET,
  tags: ['google', 'calendar', 'event', 'create'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      function: {
        name: 'CreateCalendarEvent',
        icon: 'event',
        description: 'Create a Google Calendar event for the connected user.',
        parameters: {
          type: 'object',
          properties: {
            summary: { type: 'string', description: 'Event title' },
            startDateTime: { type: 'string', description: 'Start date/time in ISO 8601 format' },
            endDateTime: { type: 'string', description: 'End date/time in ISO 8601 format' },
            description: { type: 'string', description: 'Event description' },
            location: { type: 'string', description: 'Event location' },
            attendeeEmails: { type: 'array', items: { type: 'string' }, description: 'Attendee email addresses' },
            calendarId: { type: 'string', description: 'Calendar ID (default: primary)' },
          },
          required: ['summary', 'startDateTime', 'endDateTime'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// ListCalendarEvents
// ─────────────────────────────────────────────────────────────────────────────
const ListCalendarEvents = async (params: any, state: ChatState) => {
  const { context } = state;
  const calendarService = context?.getService('google.CalendarService@1.0.0') as any;
  if (!calendarService) return fail('ListCalendarEvents', params, 'Calendar Service not available');
  try {
    const { calendarId = 'primary', ...options } = params;
    const data = await calendarService.listEvents(String(context.user?._id), calendarId, options);
    return ok('ListCalendarEvents', params, data);
  } catch (error) {
    return failFrom('ListCalendarEvents', params, error);
  }
};

const ListEventsMacro: MacroComponentDefinition<typeof ListCalendarEvents> = {
  nameSpace: GOOGLE_NS,
  name: 'ListCalendarEvents',
  version: GOOGLE_VERSION,
  component: ListCalendarEvents,
  description: 'List upcoming Google Calendar events',
  alias: 'ListCalendarEvents',
  runat: 'server',
  icon: 'event_note',
  roles: ROLE_SET,
  tags: ['google', 'calendar', 'events', 'list'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'ListCalendarEvents',
        icon: 'event_note',
        description: 'List upcoming Google Calendar events for the connected user.',
        parameters: {
          type: 'object',
          properties: {
            calendarId: { type: 'string', description: 'Calendar ID (default: primary)' },
            timeMin: { type: 'string', description: 'Start of time range (ISO 8601)' },
            timeMax: { type: 'string', description: 'End of time range (ISO 8601)' },
            maxResults: { type: 'number', description: 'Maximum events to return' },
          },
          required: [],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// SearchDrive
// ─────────────────────────────────────────────────────────────────────────────
const SearchDrive = async (params: any, state: ChatState) => {
  const { context } = state;
  const driveService = context?.getService('google.DriveService@1.0.0') as any;
  if (!driveService) return fail('SearchDrive', params, 'Drive Service not available');
  try {
    const data = await driveService.searchFiles(String(context.user?._id), params.query, {
      pageSize: params.pageSize || 20,
    });
    return ok('SearchDrive', params, data);
  } catch (error) {
    return failFrom('SearchDrive', params, error);
  }
};

const SearchDriveMacro: MacroComponentDefinition<typeof SearchDrive> = {
  nameSpace: GOOGLE_NS,
  name: 'SearchDrive',
  version: GOOGLE_VERSION,
  component: SearchDrive,
  description: 'Search for files in Google Drive',
  alias: 'SearchDrive',
  runat: 'server',
  icon: 'folder',
  roles: ROLE_SET,
  tags: ['google', 'drive', 'search', 'files'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'SearchDrive',
        icon: 'folder',
        description: 'Search for files in Google Drive.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Drive search query' },
            pageSize: { type: 'number', description: 'Maximum files to return (default 20)' },
          },
          required: ['query'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// ReadSpreadsheet
// ─────────────────────────────────────────────────────────────────────────────
const ReadSpreadsheet = async (params: any, state: ChatState) => {
  const { context } = state;
  const sheetsService = context?.getService('google.SheetsService@1.0.0') as any;
  if (!sheetsService) return fail('ReadSpreadsheet', params, 'Sheets Service not available');
  try {
    const data = await sheetsService.getValues(
      String(context.user?._id),
      params.spreadsheetId,
      params.range,
    );
    return ok('ReadSpreadsheet', params, data);
  } catch (error) {
    return failFrom('ReadSpreadsheet', params, error);
  }
};

const ReadSheetMacro: MacroComponentDefinition<typeof ReadSpreadsheet> = {
  nameSpace: GOOGLE_NS,
  name: 'ReadSpreadsheet',
  version: GOOGLE_VERSION,
  component: ReadSpreadsheet,
  description: 'Read values from a Google Sheets spreadsheet',
  alias: 'ReadSpreadsheet',
  runat: 'server',
  icon: 'table_chart',
  roles: ROLE_SET,
  tags: ['google', 'sheets', 'read', 'spreadsheet'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'ReadSpreadsheet',
        icon: 'table_chart',
        description: 'Read values from a Google Sheets spreadsheet range.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: { type: 'string', description: 'Spreadsheet ID' },
            range: { type: 'string', description: 'A1 notation range (e.g. "Sheet1!A1:C10")' },
          },
          required: ['spreadsheetId', 'range'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// CreateGoogleDoc
// ─────────────────────────────────────────────────────────────────────────────
const CreateGoogleDoc = async (params: any, state: ChatState) => {
  const { context } = state;
  const docsService = context?.getService('google.DocsService@1.0.0') as any;
  if (!docsService) return fail('CreateGoogleDoc', params, 'Docs Service not available');
  try {
    const data = await docsService.createDocument(
      String(context.user?._id),
      params.title,
      params.folderId,
    );
    return ok('CreateGoogleDoc', params, data, 'Document created');
  } catch (error) {
    return failFrom('CreateGoogleDoc', params, error);
  }
};

const CreateDocMacro: MacroComponentDefinition<typeof CreateGoogleDoc> = {
  nameSpace: GOOGLE_NS,
  name: 'CreateGoogleDoc',
  version: GOOGLE_VERSION,
  component: CreateGoogleDoc,
  description: 'Create a new Google Docs document',
  alias: 'CreateGoogleDoc',
  runat: 'server',
  icon: 'description',
  roles: ROLE_SET,
  tags: ['google', 'docs', 'create', 'document'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      function: {
        name: 'CreateGoogleDoc',
        icon: 'description',
        description: 'Create a new Google Docs document, optionally in a Drive folder.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Document title' },
            folderId: { type: 'string', description: 'Drive folder ID to create the doc in' },
          },
          required: ['title'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Google Slides
//
// ReadPresentation gives the slide ids the write tools take. The write tools
// are not safe for auto-execution, so approval modes ask the user first.
// ─────────────────────────────────────────────────────────────────────────────
const SLIDE_LAYOUT_NAMES = [...GOOGLE_SLIDE_LAYOUTS];

const slidesServiceFrom = (state: ChatState) =>
  state?.context?.getService('google.SlidesService@1.0.0') as any;

const ReadPresentation = async (params: any, state: ChatState) => {
  const slidesService = slidesServiceFrom(state);
  if (!slidesService) return fail('ReadPresentation', params, 'Slides Service not available');
  try {
    const data = await slidesService.getPresentationOutline(
      String(state.context.user?._id),
      params.presentationId,
    );
    return ok('ReadPresentation', params, data);
  } catch (error) {
    return failFrom('ReadPresentation', params, error);
  }
};

const ReadPresentationMacro: MacroComponentDefinition<typeof ReadPresentation> = {
  nameSpace: GOOGLE_NS,
  name: 'ReadPresentation',
  version: GOOGLE_VERSION,
  component: ReadPresentation,
  description: 'Read the slides of a Google Slides presentation',
  alias: 'ReadPresentation',
  runat: 'server',
  icon: 'slideshow',
  roles: ROLE_SET,
  tags: ['google', 'slides', 'presentation', 'read'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'ReadPresentation',
        icon: 'slideshow',
        description:
          'Read a Google Slides presentation. Returns its title, url and slides[], each with slideId, index (from 0), title, text[] (the other shapes and table rows), notes (speaker notes) and skipped. Call it before changing a presentation to get the slide ids.',
        parameters: {
          type: 'object',
          properties: {
            presentationId: {
              type: 'string',
              description: 'Presentation ID: the part after /presentation/d/ in its link. Use SearchDrive to find it by name.',
            },
          },
          required: ['presentationId'],
        },
      },
    },
  ],
};

const CreatePresentation = async (params: any, state: ChatState) => {
  const slidesService = slidesServiceFrom(state);
  if (!slidesService) return fail('CreatePresentation', params, 'Slides Service not available');
  try {
    const data = await slidesService.createPresentation(String(state.context.user?._id), params.title, {
      folderId: params.folderId || undefined,
    });
    return ok('CreatePresentation', params, data, `Presentation created: ${data?.url}`);
  } catch (error) {
    return failFrom('CreatePresentation', params, error);
  }
};

const CreatePresentationMacro: MacroComponentDefinition<typeof CreatePresentation> = {
  nameSpace: GOOGLE_NS,
  name: 'CreatePresentation',
  version: GOOGLE_VERSION,
  component: CreatePresentation,
  description: 'Create a new Google Slides presentation',
  alias: 'CreatePresentation',
  runat: 'server',
  icon: 'slideshow',
  roles: ROLE_SET,
  tags: ['google', 'slides', 'presentation', 'create'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'CreatePresentation',
        icon: 'slideshow',
        description:
          'Create a new Google Slides presentation. Google adds one title slide. Returns the same shape as ReadPresentation, including presentationId and url. Add slides with AddSlide.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Presentation title' },
            folderId: {
              type: 'string',
              description: 'Drive folder ID to create it in. Needs the drive service as well as slides.',
            },
          },
          required: ['title'],
        },
      },
    },
  ],
};

const AddSlide = async (params: any, state: ChatState) => {
  const slidesService = slidesServiceFrom(state);
  if (!slidesService) return fail('AddSlide', params, 'Slides Service not available');
  try {
    const data = await slidesService.addSlide(String(state.context.user?._id), params.presentationId, {
      layout: params.layout || undefined,
      insertionIndex: typeof params.insertionIndex === 'number' ? params.insertionIndex : undefined,
      title: params.title,
      body: params.body,
      notes: params.notes,
    });
    const message = data?.unplaced?.length
      ? `Slide added, but the ${data.layout} layout has no place for: ${data.unplaced.join(', ')}. That text was not added; choose a layout that has it, or tell the user.`
      : 'Slide added';
    return ok('AddSlide', params, data, message);
  } catch (error) {
    return failFrom('AddSlide', params, error);
  }
};

const AddSlideMacro: MacroComponentDefinition<typeof AddSlide> = {
  nameSpace: GOOGLE_NS,
  name: 'AddSlide',
  version: GOOGLE_VERSION,
  component: AddSlide,
  description: 'Add a slide to a Google Slides presentation',
  alias: 'AddSlide',
  runat: 'server',
  icon: 'add_to_queue',
  roles: ROLE_SET,
  tags: ['google', 'slides', 'presentation', 'slide', 'write'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'AddSlide',
        icon: 'add_to_queue',
        description:
          "Add a slide to a Google Slides presentation and fill in its title, body and speaker notes. Text goes into the layout's placeholders; parts the layout has no place for come back in unplaced. Returns { slideId, layout, unplaced }.",
        parameters: {
          type: 'object',
          properties: {
            presentationId: { type: 'string', description: 'Presentation ID' },
            layout: {
              type: 'string',
              enum: SLIDE_LAYOUT_NAMES,
              description:
                'Slide layout. Defaults to TITLE_AND_BODY. TITLE puts body text in the subtitle; TITLE_ONLY, SECTION_HEADER and MAIN_POINT have no body; BLANK has neither title nor body.',
            },
            insertionIndex: {
              type: 'integer',
              description: 'Position for the new slide, counted from 0. Omit to add it at the end.',
            },
            title: { type: 'string', description: 'Slide title' },
            body: {
              type: 'string',
              description: 'Body text. Separate bullet points with new lines.',
            },
            notes: { type: 'string', description: 'Speaker notes' },
          },
          required: ['presentationId'],
        },
      },
    },
  ],
};

const ReplacePresentationText = async (params: any, state: ChatState) => {
  const slidesService = slidesServiceFrom(state);
  if (!slidesService) return fail('ReplacePresentationText', params, 'Slides Service not available');
  try {
    const occurrencesChanged = await slidesService.replaceText(
      String(state.context.user?._id),
      params.presentationId,
      params.findText,
      params.replaceText,
      {
        matchCase: params.matchCase === true,
        slideIds: Array.isArray(params.slideIds) ? params.slideIds : undefined,
      },
    );
    const message = occurrencesChanged === 0
      ? 'No text matched, so nothing was changed.'
      : `Replaced ${occurrencesChanged} occurrence(s).`;
    return ok('ReplacePresentationText', params, { occurrencesChanged }, message);
  } catch (error) {
    return failFrom('ReplacePresentationText', params, error);
  }
};

const ReplacePresentationTextMacro: MacroComponentDefinition<typeof ReplacePresentationText> = {
  nameSpace: GOOGLE_NS,
  name: 'ReplacePresentationText',
  version: GOOGLE_VERSION,
  component: ReplacePresentationText,
  description: 'Replace text in a Google Slides presentation',
  alias: 'ReplacePresentationText',
  runat: 'server',
  icon: 'find_replace',
  roles: ROLE_SET,
  tags: ['google', 'slides', 'presentation', 'replace', 'write'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'ReplacePresentationText',
        icon: 'find_replace',
        description:
          'Replace every occurrence of a piece of text in a Google Slides presentation, including speaker notes and tables, or only on the given slides. Returns { occurrencesChanged }.',
        parameters: {
          type: 'object',
          properties: {
            presentationId: { type: 'string', description: 'Presentation ID' },
            findText: { type: 'string', description: 'Text to find. Must not be empty.' },
            replaceText: { type: 'string', description: 'Replacement text. An empty string deletes the matches.' },
            matchCase: { type: 'boolean', description: 'Match upper and lower case exactly. Defaults to false.' },
            slideIds: {
              type: 'array',
              items: { type: 'string' },
              description: 'Only replace on these slides (ids from ReadPresentation). Omit for the whole presentation.',
            },
          },
          required: ['presentationId', 'findText', 'replaceText'],
        },
      },
    },
  ],
};

const DeleteSlide = async (params: any, state: ChatState) => {
  const slidesService = slidesServiceFrom(state);
  if (!slidesService) return fail('DeleteSlide', params, 'Slides Service not available');
  try {
    await slidesService.deleteSlide(String(state.context.user?._id), params.presentationId, params.slideId);
    return ok('DeleteSlide', params, { deleted: true, slideId: params.slideId }, 'Slide deleted');
  } catch (error) {
    return failFrom('DeleteSlide', params, error);
  }
};

const DeleteSlideMacro: MacroComponentDefinition<typeof DeleteSlide> = {
  nameSpace: GOOGLE_NS,
  name: 'DeleteSlide',
  version: GOOGLE_VERSION,
  component: DeleteSlide,
  description: 'Delete a slide from a Google Slides presentation',
  alias: 'DeleteSlide',
  runat: 'server',
  icon: 'remove_from_queue',
  roles: ROLE_SET,
  tags: ['google', 'slides', 'presentation', 'slide', 'delete'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'DeleteSlide',
        icon: 'remove_from_queue',
        description:
          'Delete one slide from a Google Slides presentation. Only takes a slide id from ReadPresentation; any other id is refused. Confirm the slide with the user first.',
        parameters: {
          type: 'object',
          properties: {
            presentationId: { type: 'string', description: 'Presentation ID' },
            slideId: { type: 'string', description: 'Slide id from ReadPresentation' },
          },
          required: ['presentationId', 'slideId'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// ListContacts
// ─────────────────────────────────────────────────────────────────────────────
const ListContacts = async (params: any, state: ChatState) => {
  const { context } = state;
  const contactsService = context?.getService('google.ContactsService@1.0.0') as any;
  if (!contactsService) return fail('ListContacts', params, 'Contacts Service not available');
  try {
    const data = params.query
      ? await contactsService.searchContacts(String(context.user?._id), params.query)
      : await contactsService.listContacts(String(context.user?._id), {
          pageSize: params.pageSize || 20,
        });
    return ok('ListContacts', params, data);
  } catch (error) {
    return failFrom('ListContacts', params, error);
  }
};

const ListContactsMacro: MacroComponentDefinition<typeof ListContacts> = {
  nameSpace: GOOGLE_NS,
  name: 'ListContacts',
  version: GOOGLE_VERSION,
  component: ListContacts,
  description: "List or search the user's Google Contacts",
  alias: 'ListContacts',
  runat: 'server',
  icon: 'contacts',
  roles: ROLE_SET,
  tags: ['google', 'contacts', 'people', 'list'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'ListContacts',
        icon: 'contacts',
        description: "List or search the user's Google Contacts (searches when a query is provided).",
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'Search query for contacts' },
            pageSize: { type: 'number', description: 'Maximum contacts to return (default 20)' },
          },
          required: [],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// CreateTask
// ─────────────────────────────────────────────────────────────────────────────
const CreateTask = async (params: any, state: ChatState) => {
  const { context } = state;
  const tasksService = context?.getService('google.TasksService@1.0.0') as any;
  if (!tasksService) return fail('CreateTask', params, 'Tasks Service not available');
  try {
    const { taskListId = '@default', ...taskData } = params;
    const data = await tasksService.createTask(String(context.user?._id), taskListId, taskData);
    return ok('CreateTask', params, data, 'Task created');
  } catch (error) {
    return failFrom('CreateTask', params, error);
  }
};

const CreateTaskMacro: MacroComponentDefinition<typeof CreateTask> = {
  nameSpace: GOOGLE_NS,
  name: 'CreateTask',
  version: GOOGLE_VERSION,
  component: CreateTask,
  description: 'Create a task in Google Tasks',
  alias: 'CreateTask',
  runat: 'server',
  icon: 'task_alt',
  roles: ROLE_SET,
  tags: ['google', 'tasks', 'create', 'todo'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      function: {
        name: 'CreateTask',
        icon: 'task_alt',
        description: 'Create a task in Google Tasks.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Task title' },
            notes: { type: 'string', description: 'Task notes or description' },
            due: { type: 'string', description: 'Due date in RFC 3339 format' },
            taskListId: { type: 'string', description: 'Task list ID (default: @default)' },
          },
          required: ['title'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Registry
// ─────────────────────────────────────────────────────────────────────────────
export const GOOGLE_MACROS: MacroComponentDefinition<unknown>[] = [
  GetConnectionStatusMacro,
  GetAuthUrlMacro,
  DisconnectGoogleMacro,
  SendEmailMacro,
  SearchEmailMacro,
  CreateEventMacro,
  ListEventsMacro,
  SearchDriveMacro,
  ReadSheetMacro,
  CreateDocMacro,
  ReadPresentationMacro,
  CreatePresentationMacro,
  AddSlideMacro,
  ReplacePresentationTextMacro,
  DeleteSlideMacro,
  ListContactsMacro,
  CreateTaskMacro,
];

/**
 * Flattened tool definitions contributed by the Google macros. Personas expose
 * these as their callable tools (`MacroToolDefinition[]`).
 */
export const GOOGLE_TOOLS: MacroToolDefinition[] = GOOGLE_MACROS.flatMap(
  (macro) => macro.tools ?? [],
);

export {
  GetConnectionStatusMacro,
  GetAuthUrlMacro,
  DisconnectGoogleMacro,
  SendEmailMacro,
  SearchEmailMacro,
  CreateEventMacro,
  ListEventsMacro,
  SearchDriveMacro,
  ReadSheetMacro,
  CreateDocMacro,
  ReadPresentationMacro,
  CreatePresentationMacro,
  AddSlideMacro,
  ReplacePresentationTextMacro,
  DeleteSlideMacro,
  ListContactsMacro,
  CreateTaskMacro,
};

export default GOOGLE_MACROS;
