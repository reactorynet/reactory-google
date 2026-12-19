/**
 * Google Docs and Sheets writing: the text and value helpers, DocsService and
 * SheetsService (with the googleapis clients mocked, so no network call is
 * made), the resolvers, the schema and the AI tools.
 */
import fs from 'fs';
import path from 'path';
import { buildSchema, parse, validate } from 'graphql';
import { DocsService } from '../services/DocsService';
import { SheetsService } from '../services/SheetsService';
import DocsResolver from '../graphql/resolvers/DocsResolver';
import SheetsResolver from '../graphql/resolvers/SheetsResolver';
import { GOOGLE_MACROS } from '../ai/macros';
import { DOCUMENT_MIME_TYPE, documentText, lastParagraphText } from '../utils/doc-text';
import { SPREADSHEET_MIME_TYPE, toSheetRows } from '../utils/sheet-values';

const mockDocsClient = {
  documents: { get: jest.fn(), create: jest.fn(), batchUpdate: jest.fn() },
};
const mockSheetsClient = {
  spreadsheets: {
    get: jest.fn(),
    create: jest.fn(),
    batchUpdate: jest.fn(),
    values: { get: jest.fn(), update: jest.fn(), append: jest.fn(), batchUpdate: jest.fn() },
  },
};
const mockDocsFactory = jest.fn((_options: any) => mockDocsClient);
const mockSheetsFactory = jest.fn((_options: any) => mockSheetsClient);

jest.mock('googleapis', () => ({
  google: {
    docs: (options: any) => mockDocsFactory(options),
    sheets: (options: any) => mockSheetsFactory(options),
  },
}));

const USER_ID = 'user-1';

const resetMocks = () => {
  [mockDocsFactory, mockSheetsFactory].forEach((fn) => fn.mockClear());
  Object.values(mockDocsClient.documents).forEach((fn) => fn.mockReset());
  const { values, ...rest } = mockSheetsClient.spreadsheets;
  [...Object.values(rest), ...Object.values(values)].forEach((fn: any) => fn.mockReset());
};

const para = (text: string, style: Record<string, unknown> = {}) => ({
  paragraph: { elements: [{ textRun: { content: `${text}\n` } }], ...style },
});

const docFixture: any = {
  documentId: 'doc-1',
  title: 'Plan',
  revisionId: 'rev-3',
  body: {
    content: [
      { sectionBreak: {} },
      para('Plan', { paragraphStyle: { namedStyleType: 'TITLE' } }),
      para('Goals', { paragraphStyle: { namedStyleType: 'HEADING_2' } }),
      para('Ship it', { bullet: { listId: 'l1' } }),
      para('Test it', { bullet: { listId: 'l1', nestingLevel: 1 } }),
      {
        paragraph: {
          elements: [
            { textRun: { content: 'Owner: ' } },
            { person: { personProperties: { name: 'Ann Lee', email: 'ann@example.com' } } },
            { textRun: { content: ', see ' } },
            { richLink: { richLinkProperties: { title: 'Brief', uri: 'https://example.com/brief' } } },
            { textRun: { content: '\u000bsecond line\n' } },
          ],
        },
      },
      {
        table: {
          tableRows: [
            { tableCells: [{ content: [para('Region')] }, { content: [para('Sales')] }] },
            { tableCells: [{ content: [para('')] }, { content: [para('')] }] },
            { tableCells: [{ content: [para('North'), para('East')] }, { content: [para('12')] }] },
          ],
        },
      },
      para(''),
    ],
  },
};

describe('documentText', () => {
  it('keeps the structure: headings, list items, chips, line breaks and table rows', () => {
    expect(documentText(docFixture).split('\n')).toEqual([
      '# Plan',
      '## Goals',
      '- Ship it',
      '  - Test it',
      'Owner: Ann Lee, see Brief',
      'second line',
      'Region | Sales',
      'North / East | 12',
    ]);
  });

  it('reads the last paragraph so appended text can start a new one', () => {
    expect(lastParagraphText(docFixture)).toBe('');
    expect(lastParagraphText({ body: { content: [para('Last words')] } })).toBe('Last words');
    expect(lastParagraphText({})).toBe('');
  });
});

describe('toSheetRows', () => {
  it('passes text, numbers and booleans and writes empty cells as ""', () => {
    expect(toSheetRows([['a', 1, true], [null, undefined, '=SUM(A1:A2)']])).toEqual([
      ['a', 1, true],
      ['', '', '=SUM(A1:A2)'],
    ]);
  });

  it.each([
    ['no rows', []],
    ['not a list', 'a,b'],
    ['a row that is not a list', [['a'], 'b']],
    ['an object cell', [[{ a: 1 }]]],
    ['a number that is not finite', [[Number.NaN]]],
  ])('refuses %s', (_label, values) => {
    expect(() => toSheetRows(values)).toThrow(expect.objectContaining({ code: 'GOOGLE_SHEETS_INVALID_VALUES' }));
  });
});

const buildContext = () => {
  const auth = { getAuthorizedClient: jest.fn(async (uid: string) => ({ authFor: uid })) };
  const drive = { createFile: jest.fn() };
  const context: any = {
    user: { _id: 'context-user' },
    getService: jest.fn((id: string) => {
      if (id === 'google.GoogleAuthService@1.0.0') return auth;
      if (id === 'google.DriveService@1.0.0') return drive;
      return null;
    }),
  };
  return { context, auth, drive };
};

describe('DocsService', () => {
  const build = () => {
    const { context, auth, drive } = buildContext();
    return { svc: new DocsService({} as any, context), auth, drive };
  };
  const requestsOf = (callIndex: number) =>
    mockDocsClient.documents.batchUpdate.mock.calls[callIndex][0].requestBody.requests;

  beforeEach(resetMocks);

  it('reads a document as text, as the named user', async () => {
    const { svc, auth } = build();
    mockDocsClient.documents.get.mockResolvedValue({ data: docFixture });

    const content = await svc.getDocumentContent(USER_ID, 'doc-1');

    expect(auth.getAuthorizedClient).toHaveBeenCalledWith(USER_ID);
    expect(mockDocsFactory).toHaveBeenCalledWith({ version: 'v1', auth: { authFor: USER_ID } });
    expect(content).toMatchObject({
      documentId: 'doc-1',
      title: 'Plan',
      revisionId: 'rev-3',
      url: 'https://docs.google.com/document/d/doc-1/edit',
      truncated: false,
    });
    expect(content.text.startsWith('# Plan\n## Goals')).toBe(true);
    expect(content.length).toBe(content.text.length);
  });

  it('cuts long text and says so', async () => {
    const { svc } = build();
    mockDocsClient.documents.get.mockResolvedValue({ data: docFixture });

    const content = await svc.getDocumentContent(USER_ID, 'doc-1', { maxLength: 10 });

    expect(content.text).toBe('# Plan\n## ');
    expect(content.truncated).toBe(true);
    expect(content.length).toBeGreaterThan(10);
  });

  it('creates a document through the Docs API when no folder is given', async () => {
    const { svc, drive } = build();
    mockDocsClient.documents.create.mockResolvedValue({ data: { documentId: 'new-1', title: 'Notes' } });

    const doc = await svc.createDocument(USER_ID, 'Notes');

    expect(mockDocsClient.documents.create).toHaveBeenCalledWith({ requestBody: { title: 'Notes' } });
    expect(drive.createFile).not.toHaveBeenCalled();
    expect(mockDocsClient.documents.batchUpdate).not.toHaveBeenCalled();
    expect(doc).toEqual({ documentId: 'new-1', title: 'Notes' });
  });

  it('creates a document in a folder through Drive and adds its text', async () => {
    const { svc, drive } = build();
    drive.createFile.mockResolvedValue({ id: 'new-2', name: 'Notes' });
    mockDocsClient.documents.batchUpdate.mockResolvedValue({ data: {} });

    const doc = await svc.createDocument(USER_ID, 'Notes', { folderId: 'folder-1', content: 'Hello\nWorld' });

    expect(drive.createFile).toHaveBeenCalledWith(USER_ID, {
      name: 'Notes',
      mimeType: DOCUMENT_MIME_TYPE,
      parents: ['folder-1'],
    });
    expect(mockDocsClient.documents.create).not.toHaveBeenCalled();
    expect(mockDocsClient.documents.batchUpdate.mock.calls[0][0].documentId).toBe('new-2');
    expect(requestsOf(0)).toEqual([{ insertText: { endOfSegmentLocation: {}, text: 'Hello\nWorld' } }]);
    expect(doc).toEqual({ documentId: 'new-2', title: 'Notes' });
  });

  it('takes a string third argument as the folder id', async () => {
    const { svc, drive } = build();
    drive.createFile.mockResolvedValue({ id: 'new-3', name: 'Notes' });

    await svc.createDocument(USER_ID, 'Notes', 'folder-9');

    expect(drive.createFile).toHaveBeenCalledWith(USER_ID, expect.objectContaining({ parents: ['folder-9'] }));
  });

  it('names the new document when its text cannot be added', async () => {
    const { svc } = build();
    mockDocsClient.documents.create.mockResolvedValue({ data: { documentId: 'new-4', title: 'Notes' } });
    mockDocsClient.documents.batchUpdate.mockRejectedValue(Object.assign(new Error('quota'), { code: 429 }));

    await expect(svc.createDocument(USER_ID, 'Notes', { content: 'Hi' })).rejects.toMatchObject({
      message: 'The document was created (documentId new-4) but its text could not be added: quota',
      code: 429,
      documentId: 'new-4',
    });
  });

  it('appends on a new paragraph when the last one has text', async () => {
    const { svc } = build();
    mockDocsClient.documents.get.mockResolvedValue({ data: { body: { content: [para('Last words')] } } });
    mockDocsClient.documents.batchUpdate.mockResolvedValue({ data: {} });

    const result = await svc.appendText(USER_ID, 'doc-1', 'More');

    expect(mockDocsClient.documents.get).toHaveBeenCalledWith({ documentId: 'doc-1', fields: 'documentId,body(content)' });
    expect(requestsOf(0)).toEqual([{ insertText: { endOfSegmentLocation: {}, text: '\nMore' } }]);
    expect(result).toEqual({ documentId: 'doc-1', newParagraph: true });
  });

  it('appends into an empty last paragraph as it is', async () => {
    const { svc } = build();
    mockDocsClient.documents.get.mockResolvedValue({ data: docFixture });
    mockDocsClient.documents.batchUpdate.mockResolvedValue({ data: {} });

    const result = await svc.appendText(USER_ID, 'doc-1', 'More');

    expect(requestsOf(0)).toEqual([{ insertText: { endOfSegmentLocation: {}, text: 'More' } }]);
    expect(result.newParagraph).toBe(false);
  });

  it('refuses to append empty text without calling Google', async () => {
    const { svc } = build();
    await expect(svc.appendText(USER_ID, 'doc-1', '')).rejects.toMatchObject({ code: 'GOOGLE_DOCS_EMPTY_TEXT' });
    expect(mockDocsClient.documents.get).not.toHaveBeenCalled();
  });

  it('replaces text with the requested case matching and returns the count', async () => {
    const { svc } = build();
    mockDocsClient.documents.batchUpdate.mockResolvedValue({
      data: { replies: [{ replaceAllText: { occurrencesChanged: 3 } }] },
    });

    await expect(svc.replaceText(USER_ID, 'doc-1', 'Q3', 'Q4', { matchCase: true })).resolves.toBe(3);
    expect(requestsOf(0)).toEqual([
      { replaceAllText: { containsText: { text: 'Q3', matchCase: true }, replaceText: 'Q4' } },
    ]);
  });

  it('reports 0 when nothing matched and ignores case by default', async () => {
    const { svc } = build();
    mockDocsClient.documents.batchUpdate.mockResolvedValue({ data: { replies: [{}] } });

    await expect(svc.replaceText(USER_ID, 'doc-1', 'x', 'y')).resolves.toBe(0);
    expect(requestsOf(0)[0].replaceAllText.containsText.matchCase).toBe(false);
  });

  it('refuses an empty search', async () => {
    const { svc } = build();
    await expect(svc.replaceText(USER_ID, 'doc-1', '', 'y')).rejects.toMatchObject({ code: 'GOOGLE_DOCS_EMPTY_FIND' });
    expect(mockDocsClient.documents.batchUpdate).not.toHaveBeenCalled();
  });

  it('inserts at the start when GraphQL sends a null index', async () => {
    const { svc } = build();
    mockDocsClient.documents.batchUpdate.mockResolvedValue({ data: {} });

    await svc.insertText(USER_ID, 'doc-1', 'Hi', null);

    expect(requestsOf(0)).toEqual([{ insertText: { location: { index: 1 }, text: 'Hi' } }]);
  });
});

describe('SheetsService', () => {
  const build = () => {
    const { context, auth, drive } = buildContext();
    return { svc: new SheetsService({} as any, context), auth, drive };
  };

  beforeEach(resetMocks);

  it('summarises a spreadsheet: sheets, sizes and named ranges', async () => {
    const { svc, auth } = build();
    mockSheetsClient.spreadsheets.get.mockResolvedValue({
      data: {
        spreadsheetId: 'ss-1',
        properties: { title: 'Budget', locale: 'en_GB', timeZone: 'Europe/London' },
        sheets: [
          { properties: { sheetId: 0, title: 'Totals', index: 0, sheetType: 'GRID', gridProperties: { rowCount: 1000, columnCount: 26, frozenRowCount: 1 } } },
          { properties: { sheetId: 7, title: 'Old', index: 1, hidden: true, gridProperties: { rowCount: 10, columnCount: 3 } } },
        ],
        namedRanges: [{ name: 'Rates' }],
      },
    });

    const summary = await svc.getSpreadsheetSummary(USER_ID, 'ss-1');

    expect(auth.getAuthorizedClient).toHaveBeenCalledWith(USER_ID);
    expect(mockSheetsClient.spreadsheets.get.mock.calls[0][0]).toMatchObject({ spreadsheetId: 'ss-1' });
    expect(mockSheetsClient.spreadsheets.get.mock.calls[0][0].fields).toMatch(/gridProperties\(rowCount,columnCount,frozenRowCount\)/);
    expect(summary).toEqual({
      spreadsheetId: 'ss-1',
      title: 'Budget',
      url: 'https://docs.google.com/spreadsheets/d/ss-1/edit',
      locale: 'en_GB',
      timeZone: 'Europe/London',
      sheets: [
        { sheetId: 0, title: 'Totals', index: 0, sheetType: 'GRID', hidden: false, rowCount: 1000, columnCount: 26, frozenRowCount: 1 },
        { sheetId: 7, title: 'Old', index: 1, sheetType: null, hidden: true, rowCount: 10, columnCount: 3, frozenRowCount: 0 },
      ],
      namedRanges: ['Rates'],
    });
  });

  it('creates a spreadsheet with its sheets through the Sheets API when no folder is given', async () => {
    const { svc, drive } = build();
    mockSheetsClient.spreadsheets.create.mockResolvedValue({ data: { spreadsheetId: 'new-1' } });

    await svc.createSpreadsheet(USER_ID, 'Budget', ['Totals', ' ', 'Notes']);

    expect(mockSheetsClient.spreadsheets.create).toHaveBeenCalledWith({
      requestBody: {
        properties: { title: 'Budget' },
        sheets: [{ properties: { title: 'Totals' } }, { properties: { title: 'Notes' } }],
      },
    });
    expect(drive.createFile).not.toHaveBeenCalled();
  });

  it('creates a spreadsheet in a folder through Drive, then names its sheets', async () => {
    const { svc, drive } = build();
    drive.createFile.mockResolvedValue({ id: 'new-2' });
    mockSheetsClient.spreadsheets.get
      .mockResolvedValueOnce({ data: { spreadsheetId: 'new-2', sheets: [{ properties: { sheetId: 0, title: 'Sheet1' } }] } })
      .mockResolvedValueOnce({ data: { spreadsheetId: 'new-2', sheets: [{ properties: { sheetId: 0, title: 'Totals' } }] } });
    mockSheetsClient.spreadsheets.batchUpdate.mockResolvedValue({ data: {} });

    const created = await svc.createSpreadsheet(USER_ID, 'Budget', ['Totals', 'Notes'], { folderId: 'folder-1' });

    expect(drive.createFile).toHaveBeenCalledWith(USER_ID, {
      name: 'Budget',
      mimeType: SPREADSHEET_MIME_TYPE,
      parents: ['folder-1'],
    });
    expect(mockSheetsClient.spreadsheets.create).not.toHaveBeenCalled();
    expect(mockSheetsClient.spreadsheets.batchUpdate.mock.calls[0][0]).toEqual({
      spreadsheetId: 'new-2',
      requestBody: {
        requests: [
          { updateSheetProperties: { properties: { sheetId: 0, title: 'Totals' }, fields: 'title' } },
          { addSheet: { properties: { title: 'Notes' } } },
        ],
      },
    });
    expect(created.spreadsheetId).toBe('new-2');
  });

  it('leaves the sheets alone when a folder is given without titles', async () => {
    const { svc, drive } = build();
    drive.createFile.mockResolvedValue({ id: 'new-3' });
    mockSheetsClient.spreadsheets.get.mockResolvedValue({ data: { spreadsheetId: 'new-3' } });

    await svc.createSpreadsheet(USER_ID, 'Budget', [], { folderId: 'folder-1' });

    expect(mockSheetsClient.spreadsheets.batchUpdate).not.toHaveBeenCalled();
    expect(mockSheetsClient.spreadsheets.get).toHaveBeenCalledTimes(1);
  });

  it('names the new spreadsheet when setting it up fails', async () => {
    const { svc, drive } = build();
    drive.createFile.mockResolvedValue({ id: 'new-4' });
    mockSheetsClient.spreadsheets.get.mockResolvedValue({ data: { spreadsheetId: 'new-4', sheets: [] } });
    mockSheetsClient.spreadsheets.batchUpdate.mockRejectedValue(Object.assign(new Error('duplicate title'), { code: 400 }));

    await expect(svc.createSpreadsheet(USER_ID, 'Budget', ['A', 'A'], { folderId: 'folder-1' })).rejects.toMatchObject({
      message: 'The spreadsheet was created (spreadsheetId new-4) but could not be set up: duplicate title',
      code: 400,
      spreadsheetId: 'new-4',
    });
  });

  it('writes a range as typed, with empty cells', async () => {
    const { svc } = build();
    mockSheetsClient.spreadsheets.values.update.mockResolvedValue({ data: { updatedRange: 'Sheet1!A1:B2', updatedCells: 4 } });

    await svc.updateValues(USER_ID, 'ss-1', 'Sheet1!A1', [['Name', 'Total'], ['Ann', null]]);

    expect(mockSheetsClient.spreadsheets.values.update).toHaveBeenCalledWith({
      spreadsheetId: 'ss-1',
      range: 'Sheet1!A1',
      valueInputOption: 'USER_ENTERED',
      requestBody: { range: 'Sheet1!A1', majorDimension: 'ROWS', values: [['Name', 'Total'], ['Ann', '']] },
    });
  });

  it('refuses values that are not rows before calling Google', async () => {
    const { svc } = build();
    await expect(svc.updateValues(USER_ID, 'ss-1', 'A1', ['a', 'b'] as any)).rejects.toMatchObject({
      code: 'GOOGLE_SHEETS_INVALID_VALUES',
    });
    await expect(svc.appendValues(USER_ID, 'ss-1', 'A1', [[{ total: 1 }]])).rejects.toMatchObject({
      code: 'GOOGLE_SHEETS_INVALID_VALUES',
    });
    expect(mockSheetsClient.spreadsheets.values.update).not.toHaveBeenCalled();
    expect(mockSheetsClient.spreadsheets.values.append).not.toHaveBeenCalled();
  });

  it('appends rows by inserting them, so nothing below the table is overwritten', async () => {
    const { svc } = build();
    mockSheetsClient.spreadsheets.values.append.mockResolvedValue({ data: { updates: { updatedRange: 'Sheet1!A5:B5' } } });

    await svc.appendValues(USER_ID, 'ss-1', 'Sheet1', [['Bo', 2]]);

    expect(mockSheetsClient.spreadsheets.values.append).toHaveBeenCalledWith({
      spreadsheetId: 'ss-1',
      range: 'Sheet1',
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { range: 'Sheet1', majorDimension: 'ROWS', values: [['Bo', 2]] },
    });
  });
});

const resolverCaller = (ResolverClass: any, context: any) => {
  const instance = Object.create(ResolverClass.prototype);
  return (name: string, params: Record<string, unknown>) =>
    ResolverClass.prototype[name].call(instance, {}, params, context);
};

describe('DocsResolver', () => {
  const resolverMap: any = (DocsResolver as any).prototype.resolver;
  const docsService: any = {
    getDocumentContent: jest.fn().mockResolvedValue({ documentId: 'd' }),
    createDocument: jest.fn().mockResolvedValue({ documentId: 'd', title: 'T' }),
    appendText: jest.fn().mockResolvedValue({ documentId: 'd', newParagraph: true }),
    replaceText: jest.fn().mockResolvedValue(2),
  };
  const call = resolverCaller(DocsResolver, {
    user: { _id: USER_ID },
    hasRole: () => true,
    getService: (id: string) => (id === 'google.DocsService@1.0.0' ? docsService : null),
  });

  it('registers the new query, mutation and the url field', () => {
    expect(resolverMap.Query.googleDocContent).toBeDefined();
    expect(resolverMap.Mutation.googleDocAppendText).toBeDefined();
    expect(resolverMap.GoogleDoc.url).toBeDefined();
    expect((DocsResolver as any).prototype.resolveUrl({ documentId: 'd 1' })).toBe(
      'https://docs.google.com/document/d/d%201/edit',
    );
  });

  it('passes the folder, the case option and the length limit through, and returns the replacement count', async () => {
    await call('createDocument', { title: 'T', folderId: null });
    expect(docsService.createDocument).toHaveBeenCalledWith(USER_ID, 'T', { folderId: undefined });

    await call('getDocumentContent', { documentId: 'd', maxLength: null });
    expect(docsService.getDocumentContent).toHaveBeenCalledWith(USER_ID, 'd', { maxLength: undefined });

    await expect(call('appendText', { documentId: 'd', text: 'x' })).resolves.toEqual({ documentId: 'd', newParagraph: true });

    await expect(call('replaceText', { documentId: 'd', findText: 'a', replaceText: 'b', matchCase: null })).resolves.toBe(2);
    expect(docsService.replaceText).toHaveBeenCalledWith(USER_ID, 'd', 'a', 'b', { matchCase: false });
  });
});

describe('SheetsResolver', () => {
  const sheetsService: any = { createSpreadsheet: jest.fn().mockResolvedValue({ spreadsheetId: 's' }) };
  const call = resolverCaller(SheetsResolver, {
    user: { _id: USER_ID },
    hasRole: () => true,
    getService: (id: string) => (id === 'google.SheetsService@1.0.0' ? sheetsService : null),
  });

  it('passes the sheet titles and the folder to the service', async () => {
    await call('createSpreadsheet', { title: 'Budget', folderId: 'f', sheetTitles: ['A'] });
    expect(sheetsService.createSpreadsheet).toHaveBeenCalledWith(USER_ID, 'Budget', ['A'], { folderId: 'f' });

    await call('createSpreadsheet', { title: 'Budget', folderId: null, sheetTitles: null });
    expect(sheetsService.createSpreadsheet).toHaveBeenLastCalledWith(USER_ID, 'Budget', [], { folderId: undefined });
  });
});

describe('Docs and Sheets schema', () => {
  const typesDir = path.join(__dirname, '../graphql/types');
  const sdl = ['Docs.graphql', 'Sheets.graphql'].map((file) => fs.readFileSync(path.join(typesDir, file), 'utf8')).join('\n');
  const schema = buildSchema(`scalar JSON\ntype Query { _empty: Boolean }\ntype Mutation { _empty: Boolean }\n${sdl}`);

  it('accepts the documents a client would send', () => {
    const documents = [
      'query { googleDoc(documentId: "d") { documentId title url } }',
      'query { googleDocContent(documentId: "d", maxLength: 100) { documentId title url text length truncated } }',
      'mutation { googleDocCreate(title: "T", folderId: "f") { documentId url } }',
      'mutation { googleDocAppendText(documentId: "d", text: "x") { documentId newParagraph } }',
      'mutation { googleDocReplaceText(documentId: "d", findText: "a", replaceText: "b", matchCase: true) }',
      'mutation { spreadsheetCreate(title: "T", folderId: "f", sheetTitles: ["A", "B"]) { spreadsheetId spreadsheetUrl } }',
    ];
    for (const document of documents) {
      expect(validate(schema, parse(document))).toEqual([]);
    }
  });
});

describe('Docs and Sheets AI tools', () => {
  const macro = (name: string): any => GOOGLE_MACROS.find((m) => m.name === name);
  const docsService: any = {
    getDocumentContent: jest.fn(),
    createDocument: jest.fn(),
    appendText: jest.fn(),
    replaceText: jest.fn(),
  };
  const sheetsService: any = {
    getSpreadsheetSummary: jest.fn(),
    getValues: jest.fn(),
    createSpreadsheet: jest.fn(),
    updateValues: jest.fn(),
    appendValues: jest.fn(),
  };
  const stateWith = (services: Record<string, any>): any => ({
    context: { user: { _id: USER_ID }, getService: (id: string) => services[id] ?? null },
  });
  const state = stateWith({
    'google.DocsService@1.0.0': docsService,
    'google.SheetsService@1.0.0': sheetsService,
  });

  beforeEach(() => [...Object.values(docsService), ...Object.values(sheetsService)].forEach((fn: any) => fn.mockReset()));

  it('lets only the reading tools run without approval', () => {
    const names = [
      'GetSpreadsheetInfo',
      'ReadSpreadsheet',
      'CreateSpreadsheet',
      'WriteSpreadsheetRange',
      'AppendSpreadsheetRows',
      'ReadGoogleDoc',
      'CreateGoogleDoc',
      'AppendToGoogleDoc',
      'ReplaceGoogleDocText',
    ];
    const safety = Object.fromEntries(names.map((name) => [name, macro(name).tools[0].safeForAutoExecution]));
    expect(safety).toEqual({
      GetSpreadsheetInfo: true,
      ReadSpreadsheet: true,
      CreateSpreadsheet: false,
      WriteSpreadsheetRange: false,
      AppendSpreadsheetRows: false,
      ReadGoogleDoc: true,
      CreateGoogleDoc: false,
      AppendToGoogleDoc: false,
      ReplaceGoogleDocText: false,
    });
  });

  it('describes rows of cells as arrays of arrays', () => {
    const values = macro('WriteSpreadsheetRange').tools[0].function.parameters.properties.values;
    expect(values).toMatchObject({ type: 'array', items: { type: 'array', items: { type: 'string' } } });
    const rows = macro('AppendSpreadsheetRows').tools[0].function.parameters.properties.rows;
    expect(rows).toMatchObject({ type: 'array', items: { type: 'array', items: { type: 'string' } } });
  });

  it('reads a document and says when it was cut', async () => {
    docsService.getDocumentContent.mockResolvedValue({ documentId: 'd', text: 'abc', length: 9, truncated: true });
    const result = await macro('ReadGoogleDoc').component({ documentId: 'd' }, state);
    expect(docsService.getDocumentContent).toHaveBeenCalledWith(USER_ID, 'd');
    expect(result).toMatchObject({ success: true, data: { documentId: 'd' } });
    expect(result.message).toMatch(/first 3 of 9 characters/);
  });

  it('creates a document with its text and folder and returns its link', async () => {
    docsService.createDocument.mockResolvedValue({ documentId: 'd1', title: 'Notes' });
    const result = await macro('CreateGoogleDoc').component(
      { title: 'Notes', content: 'Hello', folderId: 'f' },
      state,
    );
    expect(docsService.createDocument).toHaveBeenCalledWith(USER_ID, 'Notes', { folderId: 'f', content: 'Hello' });
    expect(result.data).toEqual({ documentId: 'd1', title: 'Notes', url: 'https://docs.google.com/document/d/d1/edit' });
    expect(result.message).toBe('Document created: https://docs.google.com/document/d/d1/edit');
  });

  it('appends to and replaces text in a document', async () => {
    docsService.appendText.mockResolvedValue({ documentId: 'd', newParagraph: true });
    await expect(macro('AppendToGoogleDoc').component({ documentId: 'd', text: 'More' }, state)).resolves.toMatchObject({
      success: true,
      data: { newParagraph: true },
    });
    expect(docsService.appendText).toHaveBeenCalledWith(USER_ID, 'd', 'More');

    docsService.replaceText.mockResolvedValue(0);
    const result = await macro('ReplaceGoogleDocText').component(
      { documentId: 'd', findText: 'a', replaceText: 'b', matchCase: 'yes' },
      state,
    );
    expect(docsService.replaceText).toHaveBeenCalledWith(USER_ID, 'd', 'a', 'b', { matchCase: false });
    expect(result.message).toMatch(/nothing was changed/);
  });

  it('describes a spreadsheet', async () => {
    sheetsService.getSpreadsheetSummary.mockResolvedValue({ spreadsheetId: 's', sheets: [] });
    const result = await macro('GetSpreadsheetInfo').component({ spreadsheetId: 's' }, state);
    expect(sheetsService.getSpreadsheetSummary).toHaveBeenCalledWith(USER_ID, 's');
    expect(result).toMatchObject({ success: true, data: { spreadsheetId: 's' } });
  });

  it('creates a spreadsheet and returns its link and sheets', async () => {
    sheetsService.createSpreadsheet.mockResolvedValue({
      spreadsheetId: 's1',
      properties: { title: 'Budget' },
      sheets: [{ properties: { sheetId: 0, title: 'Totals' } }],
    });
    const result = await macro('CreateSpreadsheet').component({ title: 'Budget', sheetTitles: ['Totals'] }, state);
    expect(sheetsService.createSpreadsheet).toHaveBeenCalledWith(USER_ID, 'Budget', ['Totals'], { folderId: undefined });
    expect(result.data).toEqual({
      spreadsheetId: 's1',
      title: 'Budget',
      url: 'https://docs.google.com/spreadsheets/d/s1/edit',
      sheets: [{ sheetId: 0, title: 'Totals' }],
    });
  });

  it('writes a range and appends rows', async () => {
    sheetsService.updateValues.mockResolvedValue({ updatedRange: 'Sheet1!A1:B2', updatedRows: 2, updatedColumns: 2, updatedCells: 4 });
    const written = await macro('WriteSpreadsheetRange').component(
      { spreadsheetId: 's', range: 'Sheet1!A1', values: [['a', 'b'], ['c', 'd']] },
      state,
    );
    expect(sheetsService.updateValues).toHaveBeenCalledWith(USER_ID, 's', 'Sheet1!A1', [['a', 'b'], ['c', 'd']]);
    expect(written.message).toBe('Wrote 4 cell(s) in Sheet1!A1:B2.');

    sheetsService.appendValues.mockResolvedValue({ tableRange: 'Sheet1!A1:B4', updates: { updatedRange: 'Sheet1!A5:B5', updatedRows: 1, updatedCells: 2 } });
    const appended = await macro('AppendSpreadsheetRows').component(
      { spreadsheetId: 's', range: 'Sheet1', rows: [['e', 'f']] },
      state,
    );
    expect(sheetsService.appendValues).toHaveBeenCalledWith(USER_ID, 's', 'Sheet1', [['e', 'f']]);
    expect(appended.data).toEqual({ tableRange: 'Sheet1!A1:B4', updatedRange: 'Sheet1!A5:B5', updatedRows: 1, updatedCells: 2 });
  });

  it('returns the code when the values are refused', async () => {
    sheetsService.updateValues.mockRejectedValue(
      Object.assign(new Error('values must be a non-empty list of rows.'), { code: 'GOOGLE_SHEETS_INVALID_VALUES' }),
    );
    const result = await macro('WriteSpreadsheetRange').component({ spreadsheetId: 's', range: 'A1', values: [] }, state);
    expect(result).toMatchObject({ success: false, code: 'GOOGLE_SHEETS_INVALID_VALUES' });
    expect(result.instructions).toBeUndefined();
  });

  it('sends the agent to GetAuthUrl when the docs permission is missing', async () => {
    docsService.appendText.mockRejectedValue(
      Object.assign(new Error('Request had insufficient authentication scopes.'), { code: 403 }),
    );
    const result = await macro('AppendToGoogleDoc').component({ documentId: 'd', text: 'x' }, state);
    expect(result).toMatchObject({ success: false, code: 403 });
    expect(result.instructions).toMatch(/GetAuthUrl/);
  });

  it('fails cleanly when a service is not registered', async () => {
    await expect(macro('ReadGoogleDoc').component({ documentId: 'd' }, stateWith({}))).resolves.toMatchObject({
      success: false,
      error: 'Docs Service not available',
    });
    await expect(macro('CreateSpreadsheet').component({ title: 'T' }, stateWith({}))).resolves.toMatchObject({
      success: false,
      error: 'Sheets Service not available',
    });
  });
});
