export function omissionMarker(omitted: number): string {
  return `… (${omitted} more lines omitted)`;
}

export const ERROR_LINE = /\b(?:ERROR|FATAL|CRITICAL|PANIC)\b|\bpanic:|\bTraceback \(most recent|\b[A-Z][A-Za-z0-9]*(?:Error|Exception)\b|\berror(?:\[[A-Za-z0-9]+\])?:/;
const MAX_RESCUED_LINES = 20;
const MAX_RESCUED_LENGTH = 4_096;

const READY_TABLE = /^(?:NAMESPACE\s+)?NAME\s+(?:READY|STATUS\s+ROLES)\s/;

function notReady(row: string): boolean {
  if (/\sNotReady\b/.test(row)) return true;
  const cells = /\s(\d+)\/(\d+)\s+(\S+)/.exec(row);
  return cells !== null && !/^(?:Completed|Succeeded)$/.test(cells[3]!) && (cells[1] !== cells[2] || /BackOff|Err|Evicted|Terminating|Unknown/.test(cells[3]!));
}

export function headTailLines(lines: string[], cap: number): { kept: string[]; dropped: string[] } {
  if (lines.length <= cap) return { kept: lines, dropped: [] };
  const head = Math.ceil(cap * 0.7);
  const tail = cap - head;
  const dropped = lines.slice(head, lines.length - tail);
  const readyTable = READY_TABLE.test(lines[0]!);
  const rescued = dropped.filter((line) => line.length <= MAX_RESCUED_LENGTH && (ERROR_LINE.test(line) || (readyTable && notReady(line)))).slice(0, MAX_RESCUED_LINES);
  const omitted = dropped.length - rescued.length;
  return {
    kept: [...lines.slice(0, head), ...(omitted > 0 ? [omissionMarker(omitted)] : []), ...rescued, ...lines.slice(lines.length - tail)],
    dropped
  };
}
