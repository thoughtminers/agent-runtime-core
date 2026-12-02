import { randomUUID } from 'node:crypto';
import type {
  ConversationHistory,
  MessageRecord,
  NewMessage,
  NewTrace,
  TraceRecord,
  TraceStore,
  TranscriptStore,
} from '../types/store.js';

const listOf = <T>(map: Map<string, T[]>, key: string): T[] => {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  return list;
};

// The trace half, shared by both in-memory stores.
const createTrace = (now: () => number) => {
  const trace = new Map<string, TraceRecord[]>();

  const appendTrace = async (row: NewTrace): Promise<TraceRecord> => {
    const list = listOf(trace, row.conversationId);
    const key = row.externalMessageId ?? null;
    if (key !== null) {
      const existing = list.find((t) => t.externalMessageId === key);
      if (existing) return existing; // idempotent on the unique key
    }
    const record: TraceRecord = {
      id: randomUUID(),
      conversationId: row.conversationId,
      runId: row.runId,
      role: row.role,
      content: row.content,
      toolCalls: row.toolCalls,
      model: row.model,
      usage: row.usage,
      latencyMs: row.latencyMs,
      externalMessageId: key,
      interrupted: row.interrupted ?? false,
      failed: false,
      createdAt: new Date(now()),
    };
    list.push(record);
    return record;
  };

  const markRunInterrupted = async (runId: string): Promise<void> => {
    for (const rows of trace.values()) {
      for (const row of rows) {
        if (row.runId === runId) row.interrupted = true;
      }
    }
  };

  const markRunFailed = async (runId: string): Promise<void> => {
    for (const rows of trace.values()) {
      for (const row of rows) {
        if (row.runId !== runId) continue;
        row.failed = true;
        row.externalMessageId = null;
      }
    }
  };

  const seen = async (conversationId: string, externalMessageId: string): Promise<boolean> =>
    listOf(trace, conversationId).some((t) => t.externalMessageId === externalMessageId);

  return { trace, seen, appendTrace, markRunInterrupted, markRunFailed };
};

/**
 * In-memory TranscriptStore: the reference implementation for tests/dev and
 * the executable specification for real adapters (see the conformance suite).
 * `now` is injectable so TTL-compaction tests can share one fake clock with
 * the agent (a real DB's now() and the app clock agree the same way).
 */
export const createInMemoryStore = (opts?: { now?: () => number }): TranscriptStore => {
  const now = opts?.now ?? Date.now;
  const messages = new Map<string, MessageRecord[]>();
  const { trace, seen, appendTrace, markRunInterrupted, markRunFailed } = createTrace(now);

  return {
    seen,

    appendMessage: async (msg: NewMessage) => {
      const list = listOf(messages, msg.conversationId);
      if (msg.externalMessageId != null) {
        const existing = list.find((m) => m.externalMessageId === msg.externalMessageId);
        if (existing) return existing; // idempotent on the unique key
      }
      const record: MessageRecord = {
        id: randomUUID(),
        conversationId: msg.conversationId,
        role: msg.role,
        content: msg.content,
        externalMessageId: msg.externalMessageId,
        interrupted: msg.interrupted ?? false,
        createdAt: new Date(now()),
      };
      list.push(record);
      return record;
    },

    appendTrace,

    loadHistory: async (conversationId, opts): Promise<ConversationHistory> => {
      const all = {
        messages: [...listOf(messages, conversationId)],
        trace: [...listOf(trace, conversationId)],
      };
      if (opts?.limit != null) {
        all.messages = all.messages.slice(-opts.limit);
        // Trace rows are bounded by the run ids still present in messages —
        // keep it simple in-memory: same tail count heuristic.
        all.trace = all.trace.slice(-opts.limit * 4);
      }
      return all;
    },

    markRunInterrupted,
    markRunFailed,
  };
};

/** In-memory TraceStore: the trace only, for apps that keep their own transcript. */
export const createInMemoryTraceStore = (opts?: { now?: () => number }): TraceStore => {
  const { trace, seen, appendTrace, markRunInterrupted, markRunFailed } = createTrace(
    opts?.now ?? Date.now
  );

  return {
    seen,
    appendTrace,
    loadHistory: async (conversationId, opts): Promise<ConversationHistory> => {
      const rows = [...listOf(trace, conversationId)];
      return { messages: [], trace: opts?.limit != null ? rows.slice(-opts.limit * 4) : rows };
    },
    markRunInterrupted,
    markRunFailed,
  };
};
