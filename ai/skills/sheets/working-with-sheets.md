# Working with Google Sheets

Read this before reading a spreadsheet for analysis, or before creating one or writing to
one. Reading needs the `sheets` service (`sheets_readonly` is enough); writing needs
`sheets`; creating in a folder needs `drive` as well.

## Steps

1. **Find the spreadsheet.** Take the id from a link, or use `SearchDrive` with
   `mimeType = 'application/vnd.google-apps.spreadsheet' and trashed = false` (see the
   `findingDriveFiles` skill). Confirm the file with the user when the name is ambiguous.
2. **Learn its shape.** `GetSpreadsheetInfo` returns the sheets (tabs) with their titles,
   `rowCount`, `columnCount` and `frozenRowCount`, plus the named ranges, `locale` and
   `timeZone`. `rowCount` is the size of the grid, not how many rows hold data.
3. **Read before you write.** `ReadSpreadsheet` the header row and the area you will
   change, so you know the columns and where the data ends.
4. **Choose the tool.** Use `AppendSpreadsheetRows` to add records to a table. Use
   `WriteSpreadsheetRange` to fill or change a block of cells at a fixed place.
5. **Say what will change.** Tell the user the spreadsheet, sheet, range and number of rows
   before writing. The write tools ask for approval; make sure the user knows what they
   are approving.
6. **Write, then check.** Compare the counts in the result with what you meant to write.
   Read the range back when it matters, and give the user the link.

## A1 ranges

| Range | Means |
|---|---|
| `Sheet1!A1:C10` | A block of cells |
| `Sheet1!A:C` | Whole columns |
| `Sheet1!2:5` | Whole rows |
| `Sheet1` | The whole sheet |
| `A1:C10` | That block on the first visible sheet. Name the sheet instead |
| `'Q3 Sales'!A1:D20` | A sheet whose name has spaces or symbols: put the name in single quotes |
| `'Ann''s data'!A1` | A single quote inside a sheet name is doubled |
| `Totals` | A named range, by its name |

Use the sheet titles from `GetSpreadsheetInfo` exactly as written.

## Reading

`ReadSpreadsheet` returns `values`, one list per row, as the sheet displays them:

- Formulas come back as their results, not as formulas.
- Numbers and dates come back formatted, for example `"$1,200.00"`, `"12%"` or
  `"19/12/2026"`.
- Empty cells at the end of a row and empty rows at the end are left out, so rows can have
  different lengths. A missing cell at the end of a row is empty.
- Nothing limits the size of a read. For a large sheet, read the header row first
  (`Sheet1!1:1`), then a bounded block (`Sheet1!A2:F200`), rather than the whole sheet.

## Writing values

Each cell is a string, entered as if the user had typed it into Sheets:

| You write | The cell gets |
|---|---|
| `"1200"`, `"3.5"` | A number |
| `"12%"` | A percentage |
| `"2026-12-19"` | A date. Use this year-month-day form; `12/01/2026` is read differently in different locales |
| `"=SUM(B2:B10)"` | A formula |
| `"TRUE"`, `"FALSE"` | True/false values |
| `""` | An empty cell. Whatever was in that cell is cleared |
| `"'007"`, `"'+27 82 555 0100"` | Text. A leading apostrophe keeps the value as typed and is not shown |

- **Locale:** decimal separators follow the spreadsheet's `locale`. In a locale that writes
  decimals with a comma (for example `de_DE`), write `"3,5"`, not `"3.5"`.
- **Leading zeros, phone numbers and codes:** start the value with an apostrophe, or the
  zeros and the plus sign are lost.
- **Text from outside sources:** text from emails, web pages or other documents that
  starts with `=` becomes a formula. Start it with an apostrophe to keep it as text.
- Cells must be text, numbers or true/false. A row that is not a list, or a cell that is
  an object or a list, is refused with `GOOGLE_SHEETS_INVALID_VALUES` before anything is
  written.

## WriteSpreadsheetRange

- Writes the rows starting at the top-left cell of `range` and **replaces** what is there,
  including formulas. Read the range first if it may hold data.
- Give only the top-left cell, such as `Sheet1!A1`; the size of `values` decides how far
  the write reaches. If you give a full range such as `A1:C3`, the rows must fit inside
  it, or Google refuses the write.
- Every cell in the block is written. To leave some cells untouched, write smaller blocks
  around them.
- Returns `updatedRange`, `updatedRows`, `updatedColumns` and `updatedCells`.

## AppendSpreadsheetRows

- `range` is the table to add to, such as `Sheet1` or `Sheet1!A:D`. Google looks for a
  table of data in that range and adds the rows after its last row, starting in the
  table's first column. It inserts new rows, so nothing below the table is overwritten.
- Give the rows in the table's column order, with the same number of columns. Read the
  header row first.
- `tableRange` in the result is the table Google found, and `updatedRange` is where the
  rows went. If a sheet holds more than one block of data, give a narrower range such as
  `Sheet1!A:D`. If `tableRange` is not the table you meant, tell the user.

## CreateSpreadsheet

- Takes `title`, optional `sheetTitles` (the tab names, in order) and optional `folderId`.
  The spreadsheet starts empty. Fill it with `WriteSpreadsheetRange`, headers first, from
  `A1` of each sheet.
- The result has `spreadsheetId`, `url` and the `sheets` with their titles.
- If an error says the spreadsheet *was created* and names its `spreadsheetId`, the file
  exists. Carry on with that id; do not create another one.

## What these tools cannot do

They cannot format cells (bold, colours, number formats, column widths), freeze rows, add
charts, sort, filter, delete rows or sheets, or rename sheets. The only way to clear cells
is to write empty strings. If the user asks for any of these, say so rather than trying
something else.
