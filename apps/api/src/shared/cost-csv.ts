// format=csv on the cost list routes runs the same filtered query as the
// JSON response, then serializes it here instead of returning a JSON body.
// Capped so a finance export can't walk an unbounded account: the cap is
// reported in x-kortix-row-cap so the caller can warn instead of silently
// truncating.
import { encodeCsvField } from './csv-field';

export const CSV_ROW_CAP = 10_000;

// Pure and synchronous on purpose: every row is already in memory (the
// caller queried at most CSV_ROW_CAP rows), so there is nothing to stream
// and nothing here needs a database or the request context.
export function toCsv(headers: string[], rows: (string | number | null)[][]): string {
  const lines = [headers.map(encodeCsvField).join(',')];
  for (const row of rows) lines.push(row.map(encodeCsvField).join(','));
  return lines.join('\r\n');
}
