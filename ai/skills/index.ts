/**
 * Google Workspace skills.
 *
 * A skill is a markdown guide an agent loads on demand: `searchSkills` finds it
 * by name, description and tags, and `readSkill` returns the file. The module
 * registers these through `reactor.skills` (see ../../index.ts). Each file
 * describes the tools in ../macros as they behave today; keep them in step.
 */
import { ISkillDefinition } from '@reactory/server-modules/reactory-reactor/ai/openai/types/chat';

const NAMESPACE = 'google';
const VERSION = '1.0.0';
const ROLES = ['USER', 'ADMIN'];

const skill = (
  name: string,
  filePath: string,
  description: string,
  tags: string[],
): ISkillDefinition => ({
  id: `${NAMESPACE}.${name}@${VERSION}`,
  name,
  nameSpace: NAMESPACE,
  version: VERSION,
  description,
  filePath,
  tags,
  roles: ROLES,
  examples: [`@readSkill(id: "${NAMESPACE}.${name}@${VERSION}")`],
});

export const GOOGLE_SKILLS: ISkillDefinition[] = [
  skill(
    'googleConnection',
    require.resolve('./connection/google-connection.md'),
    'How to check and fix the Google account connection: which service names each Google Workspace task needs, reading GetConnectionStatus, getting the user a consent link with GetAuthUrl, what each Google error code means, and disconnecting safely. Read it when a Google tool fails with a connection or permission error.',
    ['google', 'connection', 'oauth', 'permissions', 'scopes', 'reconnect', 'disconnect', 'errors', 'authentication'],
  ),
  skill(
    'findingDriveFiles',
    require.resolve('./drive/finding-drive-files.md'),
    'How to find a Google Drive file or folder: taking ids from Google Docs, Sheets and Slides links, writing SearchDrive query expressions (name, mimeType, folder, trashed, dates), choosing between several matches, and picking a folder for a new file.',
    ['google', 'drive', 'search', 'files', 'folders', 'query', 'find'],
  ),
  skill(
    'workingWithSheets',
    require.resolve('./sheets/working-with-sheets.md'),
    'How to read and write Google Sheets spreadsheets: learning the sheets with GetSpreadsheetInfo, A1 ranges, what ReadSpreadsheet returns, how written values are interpreted (numbers, dates, formulas, locale, keeping text), WriteSpreadsheetRange versus AppendSpreadsheetRows, creating a spreadsheet, and what the tools cannot do.',
    ['google', 'sheets', 'google sheets', 'spreadsheet', 'a1', 'range', 'append', 'write', 'table', 'data'],
  ),
  skill(
    'workingWithDocs',
    require.resolve('./docs/working-with-docs.md'),
    'How to read and write Google Docs documents: what ReadGoogleDoc returns, writing plain text with CreateGoogleDoc and AppendToGoogleDoc, replacing text safely with ReplaceGoogleDocText, filling templates, and what the tools cannot do.',
    ['google', 'docs', 'google docs', 'document', 'write', 'append', 'replace', 'template', 'text'],
  ),
  skill(
    'buildingPresentations',
    require.resolve('./slides/building-presentations.md'),
    'How to build and edit Google Slides presentations: planning a deck, CreatePresentation and its empty first slide, choosing layouts for AddSlide, speaker notes, replacing text, rewriting and deleting slides, and what the tools cannot do.',
    ['google', 'slides', 'google slides', 'presentation', 'deck', 'slide', 'layout', 'speaker notes'],
  ),
];

export default GOOGLE_SKILLS;
