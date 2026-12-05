/** Deterministic projection of a seat's startup sources. Does not turn bytes into tokens: a source whose tokens aren't
 * measured makes the measured token total unknown, and the estimate is its own labelled field. */
export interface StartupSource { name: string; kind: string; path?: string; bytes: number; tokens: number | null }
export interface StartupContextReport {
  firstTurnTokens: number | null;
  totalBytes: number;
  estimatedTokens: number;
  topSources: StartupSource[];
  limitBytes: number | null;
  overLimit: boolean | null;
  trim?: { source: string; kind: string; bytes: number };
}

export const ESTIMATE_BYTES_PER_TOKEN = 4;

export function summarizeStartupContext(sources: readonly StartupSource[], limitBytes: number | null): StartupContextReport {
  if (limitBytes !== null && (!Number.isSafeInteger(limitBytes) || limitBytes < 1)) throw new Error("invalid startup byte limit");
  if (sources.some(s => !s.name.trim() || !Number.isSafeInteger(s.bytes) || s.bytes < 0
    || (s.tokens !== null && (!Number.isSafeInteger(s.tokens) || s.tokens < 0)))) {
    throw new Error("invalid startup source");
  }
  if (new Set(sources.map(s => s.name)).size !== sources.length) throw new Error("duplicate startup source");
  const complete = sources.length > 0 && sources.every(s => s.tokens !== null);
  const firstTurnTokens = complete ? sources.reduce((sum, s) => sum + (s.tokens ?? 0), 0) : null;
  const totalBytes = sources.reduce((sum, s) => sum + s.bytes, 0);
  const topSources = [...sources].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)).slice(0, 3);
  const overLimit = limitBytes === null ? null : totalBytes > limitBytes;
  const largest = topSources[0];
  return {
    firstTurnTokens, totalBytes, estimatedTokens: Math.ceil(totalBytes / ESTIMATE_BYTES_PER_TOKEN), topSources, limitBytes, overLimit,
    ...(overLimit && largest ? { trim: { source: largest.name, kind: largest.kind, bytes: largest.bytes } } : {}),
  };
}
