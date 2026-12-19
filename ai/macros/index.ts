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
import { DEFAULT_DOC_TEXT_LIMIT, documentUrl } from '../../utils/doc-text';
import { spreadsheetUrl } from '../../utils/sheet-values';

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
    const pageSize = Math.min(Math.max(Math.trunc(Number(params.pageSize)) || 20, 1), 100);
    const data = await driveService.searchFiles(String(context.user?._id), params.query, {
      maxResults: pageSize,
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
        description:
          "Search Google Drive (My Drive and files shared with the user; not shared drives) with a Drive search expression, not plain words, e.g. name contains 'Budget' and mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false. Returns files[] (id, name, mimeType, webViewLink, modifiedTime, owners, parents) and nextPageToken when more files matched. The findingDriveFiles skill has the full syntax.",
        parameters: {
          type: 'object',
          properties: {
            query: {
              type: 'string',
              description:
                "Drive search expression, e.g. name contains 'Budget' and trashed = false. Values go in single quotes; escape a quote inside a value with a backslash.",
            },
            pageSize: { type: 'number', description: 'Maximum files to return, 1 to 100 (default 20)' },
          },
          required: ['query'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Google Sheets
//
// GetSpreadsheetInfo and ReadSpreadsheet only read, so they run without asking.
// The write tools are not safe for auto-execution, so approval modes ask the
// user first. Values are written as if typed into Sheets (USER_ENTERED).
// ─────────────────────────────────────────────────────────────────────────────
const sheetsServiceFrom = (state: ChatState) =>
  state?.context?.getService('google.SheetsService@1.0.0') as any;

const SPREADSHEET_ID_PARAM = {
  type: 'string',
  description: 'Spreadsheet ID: the part after /spreadsheets/d/ in its link. Use SearchDrive to find it by name.',
};

const A1_RANGE_NOTE =
  "A1 notation, e.g. \"Sheet1!A1:C10\". Quote sheet names with spaces: \"'Q3 Sales'!A1\". A sheet name alone means the whole sheet.";

const SHEET_ROWS_PARAM = {
  type: 'array',
  description:
    'Rows of cells, e.g. [["Name", "Total"], ["Ann", "3"]]. Cells are read as if typed into Sheets: numbers and dates become numbers and dates, and text starting with = is a formula. An empty string leaves a cell empty.',
  items: { type: 'array', items: { type: 'string' } },
};

const GetSpreadsheetInfo = async (params: any, state: ChatState) => {
  const sheetsService = sheetsServiceFrom(state);
  if (!sheetsService) return fail('GetSpreadsheetInfo', params, 'Sheets Service not available');
  try {
    const data = await sheetsService.getSpreadsheetSummary(String(state.context.user?._id), params.spreadsheetId);
    return ok('GetSpreadsheetInfo', params, data);
  } catch (error) {
    return failFrom('GetSpreadsheetInfo', params, error);
  }
};

const GetSpreadsheetInfoMacro: MacroComponentDefinition<typeof GetSpreadsheetInfo> = {
  nameSpace: GOOGLE_NS,
  name: 'GetSpreadsheetInfo',
  version: GOOGLE_VERSION,
  component: GetSpreadsheetInfo,
  description: 'List the sheets (tabs) of a Google Sheets spreadsheet',
  alias: 'GetSpreadsheetInfo',
  runat: 'server',
  icon: 'table_view',
  roles: ROLE_SET,
  tags: ['google', 'sheets', 'spreadsheet', 'read'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'GetSpreadsheetInfo',
        icon: 'table_view',
        description:
          'Describe a Google Sheets spreadsheet: its title, url, sheets[] (title, sheetId, rowCount, columnCount, frozenRowCount, hidden) and named ranges. Call it first to learn the sheet names for ReadSpreadsheet and the write tools. rowCount is the grid size, not how many rows hold data.',
        parameters: {
          type: 'object',
          properties: { spreadsheetId: SPREADSHEET_ID_PARAM },
          required: ['spreadsheetId'],
        },
      },
    },
  ],
};

const ReadSpreadsheet = async (params: any, state: ChatState) => {
  const sheetsService = sheetsServiceFrom(state);
  if (!sheetsService) return fail('ReadSpreadsheet', params, 'Sheets Service not available');
  try {
    const data = await sheetsService.getValues(
      String(state.context.user?._id),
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
        description:
          'Read the values in a Google Sheets range, as shown in the sheet. Returns { range, values } with one array per row; trailing empty rows and cells are left out.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: SPREADSHEET_ID_PARAM,
            range: { type: 'string', description: A1_RANGE_NOTE },
          },
          required: ['spreadsheetId', 'range'],
        },
      },
    },
  ],
};

const CreateSpreadsheet = async (params: any, state: ChatState) => {
  const sheetsService = sheetsServiceFrom(state);
  if (!sheetsService) return fail('CreateSpreadsheet', params, 'Sheets Service not available');
  try {
    const created = await sheetsService.createSpreadsheet(
      String(state.context.user?._id),
      params.title,
      Array.isArray(params.sheetTitles) ? params.sheetTitles : [],
      { folderId: params.folderId || undefined },
    );
    const data = {
      spreadsheetId: created?.spreadsheetId,
      title: created?.properties?.title ?? params.title,
      url: created?.spreadsheetUrl ?? (created?.spreadsheetId ? spreadsheetUrl(created.spreadsheetId) : undefined),
      sheets: (created?.sheets ?? []).map((sheet: any) => ({
        sheetId: sheet?.properties?.sheetId,
        title: sheet?.properties?.title,
      })),
    };
    return ok('CreateSpreadsheet', params, data, `Spreadsheet created: ${data.url}`);
  } catch (error) {
    return failFrom('CreateSpreadsheet', params, error);
  }
};

const CreateSpreadsheetMacro: MacroComponentDefinition<typeof CreateSpreadsheet> = {
  nameSpace: GOOGLE_NS,
  name: 'CreateSpreadsheet',
  version: GOOGLE_VERSION,
  component: CreateSpreadsheet,
  description: 'Create a new Google Sheets spreadsheet',
  alias: 'CreateSpreadsheet',
  runat: 'server',
  icon: 'add_chart',
  roles: ROLE_SET,
  tags: ['google', 'sheets', 'spreadsheet', 'create'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'CreateSpreadsheet',
        icon: 'add_chart',
        description:
          'Create a new, empty Google Sheets spreadsheet. Returns { spreadsheetId, title, url, sheets[] }. Fill it with WriteSpreadsheetRange.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Spreadsheet title' },
            sheetTitles: {
              type: 'array',
              items: { type: 'string' },
              description: 'Names for its sheets (tabs), in order. Omit for one sheet called Sheet1.',
            },
            folderId: {
              type: 'string',
              description: 'Drive folder ID to create it in. Needs the drive service as well as sheets.',
            },
          },
          required: ['title'],
        },
      },
    },
  ],
};

const WriteSpreadsheetRange = async (params: any, state: ChatState) => {
  const sheetsService = sheetsServiceFrom(state);
  if (!sheetsService) return fail('WriteSpreadsheetRange', params, 'Sheets Service not available');
  try {
    const result = await sheetsService.updateValues(
      String(state.context.user?._id),
      params.spreadsheetId,
      params.range,
      params.values,
    );
    const data = {
      updatedRange: result?.updatedRange,
      updatedRows: result?.updatedRows ?? 0,
      updatedColumns: result?.updatedColumns ?? 0,
      updatedCells: result?.updatedCells ?? 0,
    };
    return ok('WriteSpreadsheetRange', params, data, `Wrote ${data.updatedCells} cell(s) in ${data.updatedRange}.`);
  } catch (error) {
    return failFrom('WriteSpreadsheetRange', params, error);
  }
};

const WriteSpreadsheetRangeMacro: MacroComponentDefinition<typeof WriteSpreadsheetRange> = {
  nameSpace: GOOGLE_NS,
  name: 'WriteSpreadsheetRange',
  version: GOOGLE_VERSION,
  component: WriteSpreadsheetRange,
  description: 'Write values into a Google Sheets range',
  alias: 'WriteSpreadsheetRange',
  runat: 'server',
  icon: 'edit_note',
  roles: ROLE_SET,
  tags: ['google', 'sheets', 'spreadsheet', 'write'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'WriteSpreadsheetRange',
        icon: 'edit_note',
        description:
          'Write rows of values into a Google Sheets range, starting at its top-left cell and replacing what is there. Read the range first if it may hold data. Returns { updatedRange, updatedRows, updatedColumns, updatedCells }. To add rows after existing data, use AppendSpreadsheetRows.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: SPREADSHEET_ID_PARAM,
            range: { type: 'string', description: `Where to write. ${A1_RANGE_NOTE} A single cell such as "Sheet1!A1" is enough.` },
            values: SHEET_ROWS_PARAM,
          },
          required: ['spreadsheetId', 'range', 'values'],
        },
      },
    },
  ],
};

const AppendSpreadsheetRows = async (params: any, state: ChatState) => {
  const sheetsService = sheetsServiceFrom(state);
  if (!sheetsService) return fail('AppendSpreadsheetRows', params, 'Sheets Service not available');
  try {
    const result = await sheetsService.appendValues(
      String(state.context.user?._id),
      params.spreadsheetId,
      params.range,
      params.rows,
    );
    const data = {
      tableRange: result?.tableRange ?? null,
      updatedRange: result?.updates?.updatedRange,
      updatedRows: result?.updates?.updatedRows ?? 0,
      updatedCells: result?.updates?.updatedCells ?? 0,
    };
    return ok('AppendSpreadsheetRows', params, data, `Added ${data.updatedRows} row(s) at ${data.updatedRange}.`);
  } catch (error) {
    return failFrom('AppendSpreadsheetRows', params, error);
  }
};

const AppendSpreadsheetRowsMacro: MacroComponentDefinition<typeof AppendSpreadsheetRows> = {
  nameSpace: GOOGLE_NS,
  name: 'AppendSpreadsheetRows',
  version: GOOGLE_VERSION,
  component: AppendSpreadsheetRows,
  description: 'Add rows after the data in a Google Sheets table',
  alias: 'AppendSpreadsheetRows',
  runat: 'server',
  icon: 'playlist_add',
  roles: ROLE_SET,
  tags: ['google', 'sheets', 'spreadsheet', 'append', 'write'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'AppendSpreadsheetRows',
        icon: 'playlist_add',
        description:
          'Add rows after the last row of a table in a Google Sheet. Google finds the table in the range and inserts the new rows below it, so nothing is overwritten. Returns { tableRange, updatedRange, updatedRows, updatedCells }.',
        parameters: {
          type: 'object',
          properties: {
            spreadsheetId: SPREADSHEET_ID_PARAM,
            range: { type: 'string', description: `The table to add to, e.g. "Sheet1" or "Sheet1!A:D". ${A1_RANGE_NOTE}` },
            rows: { ...SHEET_ROWS_PARAM, description: `Rows to add, in the table's column order. ${SHEET_ROWS_PARAM.description}` },
          },
          required: ['spreadsheetId', 'range', 'rows'],
        },
      },
    },
  ],
};

// ─────────────────────────────────────────────────────────────────────────────
// Google Docs
//
// ReadGoogleDoc only reads, so it runs without asking. The write tools are not
// safe for auto-execution, so approval modes ask the user first. Text is
// written as plain text: markdown marks are not turned into formatting.
// ─────────────────────────────────────────────────────────────────────────────
const docsServiceFrom = (state: ChatState) =>
  state?.context?.getService('google.DocsService@1.0.0') as any;

const DOCUMENT_ID_PARAM = {
  type: 'string',
  description: 'Document ID: the part after /document/d/ in its link. Use SearchDrive to find it by name.',
};

const ReadGoogleDoc = async (params: any, state: ChatState) => {
  const docsService = docsServiceFrom(state);
  if (!docsService) return fail('ReadGoogleDoc', params, 'Docs Service not available');
  try {
    const data = await docsService.getDocumentContent(String(state.context.user?._id), params.documentId);
    const message = data?.truncated
      ? `The document is long: only the first ${data.text.length} of ${data.length} characters are included.`
      : undefined;
    return ok('ReadGoogleDoc', params, data, message);
  } catch (error) {
    return failFrom('ReadGoogleDoc', params, error);
  }
};

const ReadGoogleDocMacro: MacroComponentDefinition<typeof ReadGoogleDoc> = {
  nameSpace: GOOGLE_NS,
  name: 'ReadGoogleDoc',
  version: GOOGLE_VERSION,
  component: ReadGoogleDoc,
  description: 'Read the text of a Google Docs document',
  alias: 'ReadGoogleDoc',
  runat: 'server',
  icon: 'article',
  roles: ROLE_SET,
  tags: ['google', 'docs', 'document', 'read'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: true,
      function: {
        name: 'ReadGoogleDoc',
        icon: 'article',
        description:
          `Read a Google Docs document as text. Returns { documentId, title, url, text, length, truncated }. text has one line per paragraph; headings start with #, list items with "- ", and table rows join their cells with " | ". Only the first ${DEFAULT_DOC_TEXT_LIMIT} characters are returned.`,
        parameters: {
          type: 'object',
          properties: { documentId: DOCUMENT_ID_PARAM },
          required: ['documentId'],
        },
      },
    },
  ],
};

const CreateGoogleDoc = async (params: any, state: ChatState) => {
  const docsService = docsServiceFrom(state);
  if (!docsService) return fail('CreateGoogleDoc', params, 'Docs Service not available');
  try {
    const doc = await docsService.createDocument(String(state.context.user?._id), params.title, {
      folderId: params.folderId || undefined,
      content: typeof params.content === 'string' ? params.content : undefined,
    });
    const data = {
      documentId: doc?.documentId,
      title: doc?.title ?? params.title,
      url: doc?.documentId ? documentUrl(doc.documentId) : undefined,
    };
    return ok('CreateGoogleDoc', params, data, `Document created: ${data.url}`);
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
      safeForAutoExecution: false,
      function: {
        name: 'CreateGoogleDoc',
        icon: 'description',
        description:
          'Create a new Google Docs document, optionally with text and in a Drive folder. Returns { documentId, title, url }.',
        parameters: {
          type: 'object',
          properties: {
            title: { type: 'string', description: 'Document title' },
            content: {
              type: 'string',
              description: 'Plain text for the document. Separate paragraphs with new lines; markdown is not turned into formatting.',
            },
            folderId: {
              type: 'string',
              description: 'Drive folder ID to create the doc in. Needs the drive service as well as docs.',
            },
          },
          required: ['title'],
        },
      },
    },
  ],
};

const AppendToGoogleDoc = async (params: any, state: ChatState) => {
  const docsService = docsServiceFrom(state);
  if (!docsService) return fail('AppendToGoogleDoc', params, 'Docs Service not available');
  try {
    const data = await docsService.appendText(String(state.context.user?._id), params.documentId, params.text);
    return ok('AppendToGoogleDoc', params, data, 'Text added at the end of the document');
  } catch (error) {
    return failFrom('AppendToGoogleDoc', params, error);
  }
};

const AppendToGoogleDocMacro: MacroComponentDefinition<typeof AppendToGoogleDoc> = {
  nameSpace: GOOGLE_NS,
  name: 'AppendToGoogleDoc',
  version: GOOGLE_VERSION,
  component: AppendToGoogleDoc,
  description: 'Add text at the end of a Google Docs document',
  alias: 'AppendToGoogleDoc',
  runat: 'server',
  icon: 'post_add',
  roles: ROLE_SET,
  tags: ['google', 'docs', 'document', 'append', 'write'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'AppendToGoogleDoc',
        icon: 'post_add',
        description:
          'Add plain text at the end of a Google Docs document. It starts on a new paragraph when the last paragraph already has text. Returns { documentId, newParagraph }.',
        parameters: {
          type: 'object',
          properties: {
            documentId: DOCUMENT_ID_PARAM,
            text: {
              type: 'string',
              description: 'Text to add. Separate paragraphs with new lines; markdown is not turned into formatting.',
            },
          },
          required: ['documentId', 'text'],
        },
      },
    },
  ],
};

const ReplaceGoogleDocText = async (params: any, state: ChatState) => {
  const docsService = docsServiceFrom(state);
  if (!docsService) return fail('ReplaceGoogleDocText', params, 'Docs Service not available');
  try {
    const occurrencesChanged = await docsService.replaceText(
      String(state.context.user?._id),
      params.documentId,
      params.findText,
      params.replaceText,
      { matchCase: params.matchCase === true },
    );
    const message = occurrencesChanged === 0
      ? 'No text matched, so nothing was changed.'
      : `Replaced ${occurrencesChanged} occurrence(s).`;
    return ok('ReplaceGoogleDocText', params, { occurrencesChanged }, message);
  } catch (error) {
    return failFrom('ReplaceGoogleDocText', params, error);
  }
};

const ReplaceGoogleDocTextMacro: MacroComponentDefinition<typeof ReplaceGoogleDocText> = {
  nameSpace: GOOGLE_NS,
  name: 'ReplaceGoogleDocText',
  version: GOOGLE_VERSION,
  component: ReplaceGoogleDocText,
  description: 'Replace text in a Google Docs document',
  alias: 'ReplaceGoogleDocText',
  runat: 'server',
  icon: 'find_replace',
  roles: ROLE_SET,
  tags: ['google', 'docs', 'document', 'replace', 'write'],
  tools: [
    {
      type: 'function',
      roles: ROLE_SET,
      safeForAutoExecution: false,
      function: {
        name: 'ReplaceGoogleDocText',
        icon: 'find_replace',
        description:
          'Replace every occurrence of a piece of text in a Google Docs document, including in tables. Returns { occurrencesChanged }.',
        parameters: {
          type: 'object',
          properties: {
            documentId: DOCUMENT_ID_PARAM,
            findText: { type: 'string', description: 'Text to find. Must not be empty.' },
            replaceText: { type: 'string', description: 'Replacement text. An empty string deletes the matches.' },
            matchCase: { type: 'boolean', description: 'Match upper and lower case exactly. Defaults to false.' },
          },
          required: ['documentId', 'findText', 'replaceText'],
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
  GetSpreadsheetInfoMacro,
  ReadSheetMacro,
  CreateSpreadsheetMacro,
  WriteSpreadsheetRangeMacro,
  AppendSpreadsheetRowsMacro,
  ReadGoogleDocMacro,
  CreateDocMacro,
  AppendToGoogleDocMacro,
  ReplaceGoogleDocTextMacro,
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
  GetSpreadsheetInfoMacro,
  ReadSheetMacro,
  CreateSpreadsheetMacro,
  WriteSpreadsheetRangeMacro,
  AppendSpreadsheetRowsMacro,
  ReadGoogleDocMacro,
  CreateDocMacro,
  AppendToGoogleDocMacro,
  ReplaceGoogleDocTextMacro,
  ReadPresentationMacro,
  CreatePresentationMacro,
  AddSlideMacro,
  ReplacePresentationTextMacro,
  DeleteSlideMacro,
  ListContactsMacro,
  CreateTaskMacro,
};

export default GOOGLE_MACROS;
