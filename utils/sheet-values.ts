/**
 * Checks and shapes for values written to Google Sheets.
 *
 * Kept out of SheetsService so the service module exports only the service
 * (tests find the service class as the module's first exported function).
 */

export const SPREADSHEET_MIME_TYPE = 'application/vnd.google-apps.spreadsheet';

export const spreadsheetUrl = (spreadsheetId: string): string =>
  `https://docs.google.com/spreadsheets/d/${encodeURIComponent(spreadsheetId)}/edit`;

export type SheetCell = string | number | boolean;

const sheetsError = (code: string, message: string) => Object.assign(new Error(message), { code });

/**
 * Rows to write: a non-empty array of arrays whose cells are text, numbers or
 * booleans. An empty cell (null or undefined) is written as ''. Anything else
 * is refused with `GOOGLE_SHEETS_INVALID_VALUES`, naming the first bad cell, so
 * an object never lands in a sheet as "[object Object]".
 */
export function toSheetRows(values: unknown): SheetCell[][] {
  if (!Array.isArray(values) || values.length === 0) {
    throw sheetsError('GOOGLE_SHEETS_INVALID_VALUES', 'values must be a non-empty list of rows.');
  }
  return values.map((row, rowIndex) => {
    if (!Array.isArray(row)) {
      throw sheetsError(
        'GOOGLE_SHEETS_INVALID_VALUES',
        `Row ${rowIndex + 1} is not a list of cells. Send values as rows, e.g. [["Name", "Total"], ["Ann", 3]].`,
      );
    }
    return row.map((cell, columnIndex) => {
      if (cell === null || cell === undefined) return '';
      if (typeof cell === 'string' || typeof cell === 'boolean') return cell;
      if (typeof cell === 'number' && Number.isFinite(cell)) return cell;
      throw sheetsError(
        'GOOGLE_SHEETS_INVALID_VALUES',
        `The cell in row ${rowIndex + 1}, column ${columnIndex + 1} is not text, a number or true/false.`,
      );
    });
  });
}
