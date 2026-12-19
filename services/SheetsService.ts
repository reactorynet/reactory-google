import Reactory from '@reactorynet/reactory-core';
import { service } from '@reactory/server-core/application/decorators/service';
import { google } from 'googleapis';
import {
  IGoogleSpreadsheet,
  ISheetValues,
  ISheetUpdateResponse,
  ISheetAppendResponse,
  IBatchGetResponse,
  IBatchUpdateResponse,
  INamedRange,
  ISpreadsheetCreateOptions,
  ISpreadsheetSummary,
} from '../types/sheets.types';
import { SPREADSHEET_MIME_TYPE, spreadsheetUrl, toSheetRows } from '../utils/sheet-values';

/**
 * Public API is **userId-first** (matching GoogleAuthService and the module's
 * resolvers / macros / CLI). `userId` falls back to the execution context user
 * when omitted.
 *
 * Reading needs the `sheets` or `sheets_readonly` scope and writing needs
 * `sheets`. Creating a spreadsheet in a Drive folder also needs Drive access.
 */
@service({
  id: 'google.SheetsService@1.0.0',
  name: 'SheetsService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Sheets API operations service',
  serviceType: 'data',
  lifeCycle: 'singleton',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'google.DriveService@1.0.0', alias: 'googleDriveService' },
  ],
})
class SheetsService implements Reactory.Service.IReactoryService {
  name: string = 'SheetsService';
  nameSpace: string = 'google';
  version: string = '1.0.0';
  context: Reactory.Server.IReactoryContext;

  constructor(
    _props: Reactory.Service.IReactoryServiceProps,
    context: Reactory.Server.IReactoryContext
  ) {
    this.context = context;
  }

  private get authService(): any {
    return this.context.getService('google.GoogleAuthService@1.0.0');
  }

  private get driveService(): any {
    return this.context.getService('google.DriveService@1.0.0');
  }

  private getUserId(userId?: string): string {
    return String(userId || this.context.user?._id);
  }

  private async getClient(userId?: string) {
    const uid = this.getUserId(userId);
    const authClient = await this.authService.getAuthorizedClient(uid);
    return google.sheets({ version: 'v4', auth: authClient });
  }

  async getSpreadsheet(userId: string, spreadsheetId: string): Promise<IGoogleSpreadsheet> {
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.get({ spreadsheetId });
    return res.data as IGoogleSpreadsheet;
  }

  /** The spreadsheet's title, link, sheets (tabs) with their sizes, and named ranges. */
  async getSpreadsheetSummary(userId: string, spreadsheetId: string): Promise<ISpreadsheetSummary> {
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.get({
      spreadsheetId,
      fields:
        'spreadsheetId,spreadsheetUrl,properties(title,locale,timeZone),' +
        'sheets(properties(sheetId,title,index,sheetType,hidden,gridProperties(rowCount,columnCount,frozenRowCount))),' +
        'namedRanges(name)',
    });
    const data: any = res.data ?? {};
    const id = data.spreadsheetId ?? spreadsheetId;
    return {
      spreadsheetId: id,
      title: data.properties?.title ?? null,
      url: data.spreadsheetUrl ?? spreadsheetUrl(id),
      locale: data.properties?.locale ?? null,
      timeZone: data.properties?.timeZone ?? null,
      sheets: (data.sheets ?? []).map((sheet: any) => {
        const p = sheet?.properties ?? {};
        return {
          sheetId: p.sheetId ?? null,
          title: p.title ?? '',
          index: p.index ?? null,
          sheetType: p.sheetType ?? null,
          hidden: p.hidden === true,
          rowCount: p.gridProperties?.rowCount ?? null,
          columnCount: p.gridProperties?.columnCount ?? null,
          frozenRowCount: p.gridProperties?.frozenRowCount ?? 0,
        };
      }),
      namedRanges: (data.namedRanges ?? []).map((range: any) => range?.name).filter(Boolean),
    };
  }

  /**
   * Create a spreadsheet, with one sheet (tab) per title (Google adds "Sheet1"
   * when none are given). With `folderId` it is created through Drive, because
   * the Sheets API cannot place a file in a folder; that needs Drive access,
   * and the sheet titles are then applied to the new file. If that fails the
   * error names the new spreadsheet's id.
   */
  async createSpreadsheet(
    userId: string,
    title: string,
    sheetTitles: string[] = [],
    options: ISpreadsheetCreateOptions = {},
  ): Promise<IGoogleSpreadsheet> {
    // Defensive: callers historically passed a folderId string here. Only a real
    // array of titles should seed sheets.
    const titles = (Array.isArray(sheetTitles) ? sheetTitles : []).filter(
      (t) => typeof t === 'string' && t.trim() !== '',
    );
    const sheets = await this.getClient(userId);

    if (!options?.folderId) {
      const res = await sheets.spreadsheets.create({
        requestBody: {
          properties: { title },
          sheets: titles.map((t) => ({ properties: { title: t } })),
        },
      });
      return res.data as IGoogleSpreadsheet;
    }

    const file = await this.driveService.createFile(userId, {
      name: title,
      mimeType: SPREADSHEET_MIME_TYPE,
      parents: [options.folderId],
    });
    try {
      if (titles.length > 0) {
        const created = await this.getSpreadsheet(userId, file.id);
        const firstSheetId = created.sheets?.[0]?.properties?.sheetId ?? 0;
        await sheets.spreadsheets.batchUpdate({
          spreadsheetId: file.id,
          requestBody: {
            requests: [
              { updateSheetProperties: { properties: { sheetId: firstSheetId, title: titles[0] }, fields: 'title' } },
              ...titles.slice(1).map((t) => ({ addSheet: { properties: { title: t } } })),
            ],
          },
        });
      }
      return await this.getSpreadsheet(userId, file.id);
    } catch (error: any) {
      throw Object.assign(
        new Error(`The spreadsheet was created (spreadsheetId ${file.id}) but could not be set up: ${error?.message ?? error}`),
        { code: error?.code, spreadsheetId: file.id },
      );
    }
  }

  async getValues(userId: string, spreadsheetId: string, range: string): Promise<ISheetValues> {
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.values.get({ spreadsheetId, range });
    return {
      range: res.data.range || range,
      majorDimension: res.data.majorDimension || 'ROWS',
      values: res.data.values || [],
    };
  }

  async updateValues(
    userId: string,
    spreadsheetId: string,
    range: string,
    values: any[][]
  ): Promise<ISheetUpdateResponse> {
    const rows = toSheetRows(values);
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      requestBody: { range, majorDimension: 'ROWS', values: rows },
    });
    return res.data as ISheetUpdateResponse;
  }

  async appendValues(
    userId: string,
    spreadsheetId: string,
    range: string,
    values: any[][]
  ): Promise<ISheetAppendResponse> {
    const rows = toSheetRows(values);
    const sheets = await this.getClient(userId);
    // INSERT_ROWS adds rows after the table instead of writing over whatever
    // sits below it.
    const res = await sheets.spreadsheets.values.append({
      spreadsheetId,
      range,
      valueInputOption: 'USER_ENTERED',
      insertDataOption: 'INSERT_ROWS',
      requestBody: { range, majorDimension: 'ROWS', values: rows },
    });
    return res.data as ISheetAppendResponse;
  }

  async batchGetValues(
    userId: string,
    spreadsheetId: string,
    ranges: string[]
  ): Promise<IBatchGetResponse> {
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges,
    });
    return {
      spreadsheetId,
      valueRanges: res.data.valueRanges as ISheetValues[],
    };
  }

  async batchUpdateValues(
    userId: string,
    spreadsheetId: string,
    data: Array<{ range: string; values: any[][] }>
  ): Promise<IBatchUpdateResponse> {
    const sheets = await this.getClient(userId);
    const checked = (data ?? []).map((d) => ({ range: d.range, majorDimension: 'ROWS', values: toSheetRows(d.values) }));
    const res = await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: 'USER_ENTERED',
        data: checked,
      },
    });
    return res.data as IBatchUpdateResponse;
  }

  async clearValues(userId: string, spreadsheetId: string, range: string): Promise<void> {
    const sheets = await this.getClient(userId);
    await sheets.spreadsheets.values.clear({ spreadsheetId, range });
  }

  async addSheet(
    userId: string,
    spreadsheetId: string,
    title: string,
    options: any = {}
  ): Promise<any> {
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ addSheet: { properties: { title, ...options } } }],
      },
    });
    return res.data;
  }

  async deleteSheet(userId: string, spreadsheetId: string, sheetId: number): Promise<void> {
    const sheets = await this.getClient(userId);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [{ deleteSheet: { sheetId } }],
      },
    });
  }

  async formatCells(
    userId: string,
    spreadsheetId: string,
    sheetId: number,
    startRowIndex: number,
    endRowIndex: number,
    startColumnIndex: number,
    endColumnIndex: number,
    format: any
  ): Promise<void> {
    const sheets = await this.getClient(userId);
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            repeatCell: {
              range: { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex },
              cell: { userEnteredFormat: format },
              fields: 'userEnteredFormat',
            },
          },
        ],
      },
    });
  }

  async createNamedRange(
    userId: string,
    spreadsheetId: string,
    name: string,
    sheetId: number,
    startRowIndex: number,
    endRowIndex: number,
    startColumnIndex: number,
    endColumnIndex: number
  ): Promise<INamedRange> {
    const sheets = await this.getClient(userId);
    const res = await sheets.spreadsheets.batchUpdate({
      spreadsheetId,
      requestBody: {
        requests: [
          {
            addNamedRange: {
              namedRange: {
                name,
                range: { sheetId, startRowIndex, endRowIndex, startColumnIndex, endColumnIndex },
              },
            },
          },
        ],
      },
    });
    const reply = res.data.replies?.[0]?.addNamedRange?.namedRange;
    return reply as INamedRange;
  }

  async getNamedRanges(userId: string, spreadsheetId: string): Promise<INamedRange[]> {
    const spreadsheet = await this.getSpreadsheet(userId, spreadsheetId);
    return spreadsheet.namedRanges || [];
  }
}

export const SheetsServiceDefinition: Reactory.Service.IReactoryServiceDefinition<SheetsService> = {
  service: (props: any, context: any) => new SheetsService(props, context),
  id: 'google.SheetsService@1.0.0',
  name: 'SheetsService',
  nameSpace: 'google',
  version: '1.0.0',
  description: 'Google Sheets API operations service',
  serviceType: 'data',
  dependencies: [
    { id: 'google.GoogleAuthService@1.0.0', alias: 'googleAuthService' },
    { id: 'google.DriveService@1.0.0', alias: 'googleDriveService' },
  ],
};

export { SheetsService };
