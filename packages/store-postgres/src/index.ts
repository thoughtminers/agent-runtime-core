import { randomUUID } from 'node:crypto';
import type {
  MessageRecord,
  NewMessage,
  NewTrace,
  ToolCallEntry,
  TraceRecord,
  TraceStore,
  TranscriptStore,
  Usage,
} from '@thoughtminers/agent-runtime-core';

/**
 * Postgres stores over the CONSUMER'S Prisma client — this adapter never owns a
 * PrismaClient (no second connection pool, your migrations). Copy the models
 * from ../prisma/schema.prisma into your schema, run your migration, then:
 *
 *   const store = createPostgresStore(prisma);                         // transcript + trace
 *   const store = createPostgresTraceStore(prisma.simpleAgentTrace);   // trace only
 *
 * The delegate types are structural: any generated client for the reference
 * models satisfies them, whatever you name the models.
 */

export interface MessageRow {
  id: string;
  conversationId: string;
  role: string;
  content: string;
  externalMessageId: string | null;
  interrupted: boolean;
  createdAt: Date;
}

export interface TraceRow {
  id: string;
  conversationId: string;
  runId: string;
  role: string;
  content: string | null;
  toolCalls: unknown;
  model: string | null;
  usage: unknown;
  latencyMs: number | null;
  externalMessageId: string | null;
  interrupted: boolean;
  failed: boolean;
  createdAt: Date;
}

/** What Prisma accepts for a Json column: anything JSON-serialisable. */
export type JsonInput =
  | string
  | number
  | boolean
  | { readonly [key: string]: JsonInput | null }
  | readonly (JsonInput | null)[];

export interface MessageDelegate {
  findFirst(args: {
    where: { conversationId: string; externalMessageId: string };
  }): Promise<MessageRow | null>;
  findMany(args: {
    where: { conversationId: string };
    orderBy: { createdAt: 'asc' | 'desc' };
    take?: number;
  }): Promise<MessageRow[]>;
  create(args: {
    data: {
      id: string;
      conversationId: string;
      role: string;
      content: string;
      externalMessageId: string | null;
      interrupted: boolean;
    };
  }): Promise<MessageRow>;
}

export interface TraceDelegate {
  findFirst(args: {
    where: { conversationId: string; externalMessageId: string };
  }): Promise<TraceRow | null>;
  findMany(args: {
    where: { conversationId: string };
    orderBy: { createdAt: 'asc' | 'desc' };
    take?: number;
  }): Promise<TraceRow[]>;
  create(args: {
    data: {
      id: string;
      conversationId: string;
      runId: string;
      role: string;
      content: string | null;
      toolCalls?: JsonInput;
      model: string | null;
      usage?: JsonInput;
      latencyMs: number | null;
      externalMessageId: string | null;
      interrupted: boolean;
    };
  }): Promise<TraceRow>;
  updateMany(args: {
    where: { runId: string };
    data: { interrupted: true } | { failed: true; externalMessageId: null };
  }): Promise<unknown>;
}

export interface SimpleAgentDb {
  simpleAgentMessage: MessageDelegate;
  simpleAgentTrace: TraceDelegate;
}

const isUniqueViolation = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'P2002';

const toMessageRecord = (row: MessageRow): MessageRecord => ({
  id: row.id,
  conversationId: row.conversationId,
  role: row.role as MessageRecord['role'],
  content: row.content,
  externalMessageId: row.externalMessageId,
  interrupted: row.interrupted,
  createdAt: row.createdAt,
});

const toTraceRecord = (row: TraceRow): TraceRecord => ({
  id: row.id,
  conversationId: row.conversationId,
  runId: row.runId,
  role: row.role as TraceRecord['role'],
  content: row.content,
  toolCalls: (row.toolCalls ?? null) as ToolCallEntry[] | null,
  model: row.model,
  usage: (row.usage ?? null) as Usage | null,
  latencyMs: row.latencyMs,
  externalMessageId: row.externalMessageId,
  interrupted: row.interrupted,
  failed: row.failed,
  createdAt: row.createdAt,
});

type FindMany<T> = (args: {
  where: { conversationId: string };
  orderBy: { createdAt: 'asc' | 'desc' };
  take?: number;
}) => Promise<T[]>;

// The newest `take` rows, oldest first (what the in-memory stores return).
const newest = async <T>(
  findMany: FindMany<T>,
  conversationId: string,
  take?: number
): Promise<T[]> =>
  take === undefined
    ? findMany({ where: { conversationId }, orderBy: { createdAt: 'asc' } })
    : (
        await findMany({ where: { conversationId }, orderBy: { createdAt: 'desc' }, take })
      ).reverse();

// The trace half, shared by both stores.
const traceMethods = (trace: TraceDelegate) => ({
  appendTrace: async (row: NewTrace): Promise<TraceRecord> => {
    const externalMessageId = row.externalMessageId ?? null;
    try {
      const created = await trace.create({
        data: {
          id: randomUUID(),
          conversationId: row.conversationId,
          runId: row.runId,
          role: row.role,
          content: row.content,
          // Omit null JSON columns so they default to SQL NULL.
          ...(row.toolCalls !== null ? { toolCalls: row.toolCalls as unknown as JsonInput } : {}),
          model: row.model,
          ...(row.usage !== null ? { usage: row.usage as unknown as JsonInput } : {}),
          latencyMs: row.latencyMs,
          externalMessageId,
          interrupted: row.interrupted ?? false,
        },
      });
      return toTraceRecord(created);
    } catch (err) {
      // Idempotency: the (conversationId, externalMessageId) unique index fired — a concurrent
      // or repeated delivery of the same message. Return the first run's row.
      if (isUniqueViolation(err) && externalMessageId !== null) {
        const existing = await trace.findFirst({
          where: { conversationId: row.conversationId, externalMessageId },
        });
        if (existing) return toTraceRecord(existing);
      }
      throw err;
    }
  },

  seen: async (conversationId: string, externalMessageId: string): Promise<boolean> =>
    (await trace.findFirst({ where: { conversationId, externalMessageId } })) !== null,

  loadTrace: async (conversationId: string, limit?: number): Promise<TraceRecord[]> => {
    const take = limit !== undefined ? limit * 4 : undefined;
    const rows = await newest((args) => trace.findMany(args), conversationId, take);
    return rows.map(toTraceRecord);
  },

  markRunInterrupted: async (runId: string): Promise<void> => {
    await trace.updateMany({ where: { runId }, data: { interrupted: true } });
  },

  markRunFailed: async (runId: string): Promise<void> => {
    await trace.updateMany({ where: { runId }, data: { failed: true, externalMessageId: null } });
  },
});

/** Transcript + trace: `simple_agent_messages` and `simple_agent_messages_llm`. */
export const createPostgresStore = (db: SimpleAgentDb): TranscriptStore => {
  const { seen, appendTrace, loadTrace, markRunInterrupted, markRunFailed } = traceMethods(
    db.simpleAgentTrace
  );
  const messages = db.simpleAgentMessage;
  return {
    seen,

    appendMessage: async (msg: NewMessage) => {
      try {
        const row = await messages.create({
          data: {
            id: randomUUID(),
            conversationId: msg.conversationId,
            role: msg.role,
            content: msg.content,
            externalMessageId: msg.externalMessageId,
            interrupted: msg.interrupted ?? false,
          },
        });
        return toMessageRecord(row);
      } catch (err) {
        // Idempotency: the (conversationId, externalMessageId) unique index
        // fired — a concurrent or repeated delivery. Return the existing row.
        if (isUniqueViolation(err) && msg.externalMessageId !== null) {
          const existing = await messages.findFirst({
            where: {
              conversationId: msg.conversationId,
              externalMessageId: msg.externalMessageId,
            },
          });
          if (existing) return toMessageRecord(existing);
        }
        throw err;
      }
    },

    appendTrace,

    loadHistory: async (conversationId, opts) => {
      const [rows, trace] = await Promise.all([
        newest((args) => messages.findMany(args), conversationId, opts?.limit),
        loadTrace(conversationId, opts?.limit),
      ]);
      return { messages: rows.map(toMessageRecord), trace };
    },

    markRunInterrupted,
    markRunFailed,
  };
};

/**
 * Trace only (`simple_agent_messages_llm`), for an app that keeps its own record of the
 * conversation: no transcript is written.
 */
export const createPostgresTraceStore = (trace: TraceDelegate): TraceStore => {
  const { seen, appendTrace, loadTrace, markRunInterrupted, markRunFailed } = traceMethods(trace);
  return {
    seen,
    appendTrace,
    loadHistory: async (conversationId, opts) => ({
      messages: [],
      trace: await loadTrace(conversationId, opts?.limit),
    }),
    markRunInterrupted,
    markRunFailed,
  };
};
