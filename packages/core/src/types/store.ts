import type { Usage } from './provider.js';

/**
 * Storage model:
 *  - `messages_llm`  — the raw agent trace (what the model actually did). Required: replay
 *    reads it, and its user rows carry the inbound message's idempotency key.
 *  - `messages`      — the user-facing transcript (what the human saw). Optional: a consumer
 *    that keeps its own record of the conversation leaves it out (a trace-only store).
 *
 * The trace is APPEND-ONLY: the wire payload is reconstructed at replay time
 * (with per-tool compaction policies applied); stored rows are never mutated
 * except the `interrupted` flag.
 */

export interface MessageRecord {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  content: string;
  /** Idempotency key (e.g. the transport's message id). UNIQUE per conversation. */
  externalMessageId: string | null;
  interrupted: boolean;
  createdAt: Date;
}

export interface ToolCallEntry {
  /** Provider tool-use id, verbatim. */
  id: string;
  /** Registry key — the compaction policy is resolved by this name at replay. */
  name: string;
  /** Verbatim model args. */
  input: unknown;
  /** Verbatim result, OR { lazy: true } stub (lazyload tools), OR null on error. */
  result: unknown;
  error: string | null;
}

/** One trace row. Tool results live embedded on the assistant row. */
export interface TraceRecord {
  id: string;
  conversationId: string;
  /** Groups every row produced for one inbound message. */
  runId: string;
  role: 'user' | 'assistant';
  content: string | null;
  toolCalls: ToolCallEntry[] | null;
  model: string | null;
  usage: Usage | null;
  latencyMs: number | null;
  /** The inbound message's transport id, on the user row of the run it started; else null. */
  externalMessageId: string | null;
  interrupted: boolean;
  /** The run ended in an error: replay skips it and its key is released (see markRunFailed). */
  failed: boolean;
  createdAt: Date;
}

export type NewMessage = Omit<MessageRecord, 'id' | 'createdAt' | 'interrupted'> & {
  interrupted?: boolean;
};
export type NewTrace = Omit<
  TraceRecord,
  'id' | 'createdAt' | 'interrupted' | 'failed' | 'externalMessageId'
> & {
  interrupted?: boolean;
  externalMessageId?: string | null;
};

export interface ConversationHistory {
  /** Chronological user-facing messages; empty for a trace-only store. */
  messages: MessageRecord[];
  /** Chronological trace rows (all runs). */
  trace: TraceRecord[];
}

export interface ConversationStore {
  /**
   * Idempotency: has this external message id already been ingested? Answered from the
   * trace's externalMessageId, so a failed run's released key reads as not seen.
   */
  seen(conversationId: string, externalMessageId: string): Promise<boolean>;

  /**
   * Append a user-facing message. MUST be idempotent on
   * (conversationId, externalMessageId): a duplicate returns the existing row.
   * Absent on a trace-only store (TraceStore): the agent then writes no transcript.
   */
  appendMessage?(msg: NewMessage): Promise<MessageRecord>;

  /**
   * Append one raw trace row (append-only). MUST be idempotent on
   * (conversationId, externalMessageId) when externalMessageId is set: a duplicate returns the
   * existing row, so two deliveries of one message racing past seen() converge on one run.
   */
  appendTrace(row: NewTrace): Promise<TraceRecord>;

  /** Everything the replay pipeline needs, chronological. */
  /** With limit, the newest rows (limit messages, limit * 4 trace rows), oldest first. */
  loadHistory(conversationId: string, opts?: { limit?: number }): Promise<ConversationHistory>;

  /** Flag every row of an aborted run (rows were written incrementally). */
  markRunInterrupted(runId: string): Promise<void>;

  /**
   * The run ended in an error (not an abort): flag its rows failed and set their
   * externalMessageId to null, so a redelivery of the message is not seen and runs again.
   */
  markRunFailed(runId: string): Promise<void>;
}

/** A store that keeps the user-facing transcript alongside the trace. */
export type TranscriptStore = ConversationStore & {
  appendMessage(msg: NewMessage): Promise<MessageRecord>;
};

/**
 * A store that keeps only the trace, for an app that keeps its own record of the
 * conversation. seen() answers from the trace's externalMessageId.
 */
export type TraceStore = Omit<ConversationStore, 'appendMessage'> & { appendMessage?: never };
