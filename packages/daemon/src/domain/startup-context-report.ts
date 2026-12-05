import { estimateTokensFromBytes } from "./context-packs/token-estimate.js";

/** A seat's startup sources added up against its optional byte limit. */
export interface StartupSource { name: string; kind: string; bytes: number }
export interface StartupContextReport {
  totalBytes: number;
  estimatedTokens: number;
  topSources: StartupSource[];
  limitBytes: number | null;
  overLimit: boolean | null;
  trim?: { source: string; kind: string; bytes: number };
}

export function summarizeStartupContext(sources: readonly StartupSource[], limitBytes: number | null): StartupContextReport {
  const totalBytes = sources.reduce((sum, s) => sum + s.bytes, 0);
  const topSources = [...sources].sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)).slice(0, 3);
  const overLimit = limitBytes === null ? null : totalBytes > limitBytes;
  const largest = topSources[0];
  return {
    totalBytes, estimatedTokens: estimateTokensFromBytes(totalBytes), topSources, limitBytes, overLimit,
    ...(overLimit && largest ? { trim: { source: largest.name, kind: largest.kind, bytes: largest.bytes } } : {}),
  };
}
