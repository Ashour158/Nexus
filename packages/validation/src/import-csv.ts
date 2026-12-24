/**
 * Shared RFC 4180 scanner for upload, preview, rejection recovery and persistence.
 * Accept LF exports as well as CRLF. Embedded returns inside quotes are data.
 * Preserve spaces and empty cells, including an empty final quoted field.
 */
export function scanCsv(input: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let state: 'start' | 'text' | 'quoted' | 'closed' = 'start';
  function fail(reason: string): never {
    throw new Error('Row ' + (rows.length + 1) + ', column ' + (row.length + 1) + ': ' + reason);
  }
  function finishRow() {
    // Preserve original row numbers. A blank line becomes one empty record,
    // so required-field validation reports it without losing surrounding rows.
    if (rows.length && !row.length && !cell.trim() && state !== 'closed') {
      row = Array.from({ length: rows[0]!.length - 1 }, () => '');
      cell = '';
    }
    row.push(cell);
    if (rows.length && row.length !== rows[0]?.length) fail('Column count differs from the header.');
    rows.push(row);
    row = [];
    cell = '';
  }
  for (let i = input.startsWith('\uFEFF') ? 1 : 0; i < input.length; i++) {
    const char = input[i]!;
    if (char === '\0') fail('Unexpected NUL in CSV. Export the file as UTF-8.');
    if (state === 'quoted') {
      if (char !== '"') cell += char;
      else if (input[i + 1] === '"') { cell += '"'; i++; }
      else state = 'closed';
    } else if (char === ',') {
      row.push(cell);
      cell = '';
      state = 'start';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r') {
        if (input[i + 1] !== '\n') fail('A carriage return must be followed by a line feed.');
        i++;
      }
      finishRow();
      state = 'start';
    } else if (state === 'closed') fail('Unexpected text after a closing quote.');
    else if (char === '"') {
      if (state !== 'start') fail('Unexpected quote in an unquoted field.');
      state = 'quoted';
    } else {
      cell += char;
      state = 'text';
    }
  }
  if (state === 'quoted') fail('Unclosed quote.');
  if (state !== 'start' || row.length) finishRow();
  return rows;
}

export function readImportCsv(input: string) {
  const rows = scanCsv(input);
  const headers = rows.shift()?.map(name => name.trim()) ?? [];
  if (!headers.length || !rows.length) throw new Error('Choose a CSV with headers and at least one data row.');
  if (headers.some(name => !name) || new Set(headers).size !== headers.length) {
    throw new Error('Every column must have a unique, non-empty header.');
  }
  return { headers, rows };
}
