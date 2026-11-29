export const HISTORY_READ_DEFAULT_CHARS = 20_000;
export const HISTORY_READ_MAX_CHARS = 100_000;
export const HISTORY_SEARCH_DEFAULT_LIMIT = 20;
export const HISTORY_SEARCH_MAX_LIMIT = 50;

export interface HistoryReadInput {
  fromSeq: number;
  toSeq?: number;
  maxChars?: number;
}

export interface HistoryReadPage {
  text: string;
  nextSeq?: number;
}

export interface HistorySearchInput {
  query: string;
  before?: number;
  limit?: number;
}

export interface HistorySearchRange {
  /** UTF-16 offsets in the snippet, with an exclusive end. */
  start: number;
  end: number;
}

export interface HistorySearchHit {
  seq: number;
  kind: "user" | "assistant" | "tool" | "summary";
  name?: string;
  snippet: string;
  ranges: HistorySearchRange[];
}

export interface HistorySearchPage {
  hits: HistorySearchHit[];
  hasMore: boolean;
}

export interface HistoryAccess {
  read(input: HistoryReadInput, callId: string): HistoryReadPage | { error: string };
  search(input: HistorySearchInput, callId: string): HistorySearchPage;
}
