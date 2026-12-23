const DEFAULT_BYTES_PER_TOKEN = 4;
const CLAUDE_BYTES_PER_TOKEN = 2.1;

export function bytesPerToken(host: string | undefined): number | undefined {
  return host === "claude-code" ? CLAUDE_BYTES_PER_TOKEN : undefined;
}

export function defaultRateBytes(bytes: number, rate: number): number {
  return Math.round((bytes * DEFAULT_BYTES_PER_TOKEN) / rate);
}
