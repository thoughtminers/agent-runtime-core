import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { ConversationStore, TraceStore, TranscriptStore } from '../types/store.js';

/**
 * Executable specification for TranscriptStore adapters (transcript + trace). Runner-agnostic:
 * call it from any test framework — it throws on the first violation.
 * Uses fresh random conversation ids so it can run repeatedly against a
 * shared database.
 */
export const runStoreConformance = async (store: TranscriptStore): Promise<void> => {
  const conv = `conf-${randomUUID()}`;
  await seenConformance(store);
  await transcriptConformance(store, conv);
  await traceConformance(store, conv);
};

/** Executable specification for TraceStore adapters (trace only). */
export const runTraceStoreConformance = async (store: TraceStore): Promise<void> => {
  const conv = `conf-${randomUUID()}`;
  await seenConformance(store);
  await store.appendTrace(userTrace(conv, `run-${randomUUID()}`, 'ext-1'));
  assert.deepEqual((await store.loadHistory(conv)).messages, [], 'a trace store has no transcript');
  await traceConformance(store, `conf-${randomUUID()}`);
};

// seen() answers from the user trace row that carries the key, for both store kinds.
const seenConformance = async (store: ConversationStore): Promise<void> => {
  const conv = `conf-${randomUUID()}`;
  assert.equal(await store.seen(conv, 'ext-1'), false, 'seen() must be false before ingest');
  await store.appendTrace(userTrace(conv, `run-${randomUUID()}`, 'ext-1'));
  assert.equal(await store.seen(conv, 'ext-1'), true, 'seen() must be true after ingest');
  assert.equal(await store.seen(conv, 'ext-other'), false, 'seen() is per-externalMessageId');
  assert.equal(
    await store.seen(`conf-${randomUUID()}`, 'ext-1'),
    false,
    'seen() is scoped per conversation'
  );
};

const transcriptConformance = async (store: TranscriptStore, conv: string): Promise<void> => {
  const appendMessage = store.appendMessage.bind(store);
  const first = await appendMessage({
    conversationId: conv,
    role: 'user',
    content: 'hello',
    externalMessageId: 'ext-1',
  });
  assert.ok(first.id, 'appendMessage must assign an id');
  assert.ok(first.createdAt instanceof Date, 'appendMessage must stamp createdAt');
  assert.equal(first.interrupted, false, 'interrupted defaults to false');

  // ── appendMessage idempotency on (conversationId, externalMessageId) ─────
  const dup = await appendMessage({
    conversationId: conv,
    role: 'user',
    content: 'hello again (should be ignored)',
    externalMessageId: 'ext-1',
  });
  assert.equal(dup.id, first.id, 'duplicate externalMessageId must return the existing row');
  assert.equal(dup.content, 'hello', 'duplicate must not overwrite content');

  // Same externalMessageId in ANOTHER conversation is a different message.
  const otherConv = `conf-${randomUUID()}`;
  const crossConv = await appendMessage({
    conversationId: otherConv,
    role: 'user',
    content: 'other conversation',
    externalMessageId: 'ext-1',
  });
  assert.notEqual(crossConv.id, first.id, 'uniqueness is scoped per conversation');

  // Null externalMessageId rows never dedupe.
  const anonA = await appendMessage({
    conversationId: conv,
    role: 'assistant',
    content: 'reply',
    externalMessageId: null,
  });
  const anonB = await appendMessage({
    conversationId: conv,
    role: 'assistant',
    content: 'reply',
    externalMessageId: null,
  });
  assert.notEqual(anonA.id, anonB.id, 'null externalMessageId rows are always distinct');
};

const traceConformance = async (store: ConversationStore, conv: string): Promise<void> => {
  // ── appendTrace idempotency on (conversationId, externalMessageId) ───────
  const keyedConv = `conf-${randomUUID()}`;
  const keyedRun = `run-${randomUUID()}`;
  const keyed = await store.appendTrace({
    conversationId: keyedConv,
    runId: keyedRun,
    role: 'user',
    content: 'keyed',
    toolCalls: null,
    model: null,
    usage: null,
    latencyMs: null,
    externalMessageId: 'trace-ext-1',
  });
  assert.equal(keyed.externalMessageId, 'trace-ext-1', 'appendTrace must keep externalMessageId');
  const keyedDup = await store.appendTrace({
    conversationId: keyedConv,
    runId: `run-${randomUUID()}`,
    role: 'user',
    content: 'keyed again (should be ignored)',
    toolCalls: null,
    model: null,
    usage: null,
    latencyMs: null,
    externalMessageId: 'trace-ext-1',
  });
  assert.equal(keyedDup.id, keyed.id, 'a duplicate keyed trace row must return the existing row');
  assert.equal(keyedDup.runId, keyedRun, 'the existing row keeps its run');
  const keyedHistory = await store.loadHistory(keyedConv);
  assert.deepEqual(
    keyedHistory.trace.filter((t) => t.externalMessageId !== null).map((t) => t.id),
    [keyed.id],
    'loadHistory must return externalMessageId, once'
  );

  // Two deliveries racing past seen() converge on one row and one run.
  const raceConv = `conf-${randomUUID()}`;
  const [raceA, raceB] = await Promise.all(
    [`run-${randomUUID()}`, `run-${randomUUID()}`].map((runId) =>
      store.appendTrace(userTrace(raceConv, runId, 'race-ext'))
    )
  );
  assert.equal(raceA!.id, raceB!.id, 'concurrent keyed appendTrace must converge on one row');
  assert.equal(raceA!.runId, raceB!.runId, 'both racers must see the same run');

  // ── markRunFailed releases the key, so a redelivery runs again ───────────
  const failConv = `conf-${randomUUID()}`;
  const failedRun = `run-${randomUUID()}`;
  await store.appendTrace(userTrace(failConv, failedRun, 'fail-ext'));
  await store.markRunFailed(failedRun);
  assert.equal(await store.seen(failConv, 'fail-ext'), false, 'a failed run is not seen');
  const retryRun = `run-${randomUUID()}`;
  const retry = await store.appendTrace(userTrace(failConv, retryRun, 'fail-ext'));
  assert.equal(retry.runId, retryRun, 'the redelivery starts its own run');
  const failHistory = await store.loadHistory(failConv);
  assert.deepEqual(
    failHistory.trace.map((t) => [t.runId, t.failed, t.externalMessageId]),
    [
      [failedRun, true, null],
      [retryRun, false, 'fail-ext'],
    ],
    'the failed row is kept, flagged, without its key'
  );

  // ── loadHistory({ limit }) keeps the newest rows, oldest first ───────────
  const limitConv = `conf-${randomUUID()}`;
  for (let i = 0; i < 6; i++) {
    await store.appendTrace({ ...userTrace(limitConv, `run-${i}`, null), content: `t${i}` });
  }
  assert.deepEqual(
    (await store.loadHistory(limitConv, { limit: 1 })).trace.map((t) => t.content),
    ['t2', 't3', 't4', 't5'],
    'limit keeps the newest trace rows (limit * 4), in chronological order'
  );

  // ── trace: append + chronological loadHistory ────────────────────────────
  const runA = `run-${randomUUID()}`;
  const runB = `run-${randomUUID()}`;
  await store.appendTrace({
    conversationId: conv,
    runId: runA,
    role: 'user',
    content: 'q1',
    toolCalls: null,
    model: null,
    usage: null,
    latencyMs: null,
  });
  await store.appendTrace({
    conversationId: conv,
    runId: runA,
    role: 'assistant',
    content: 'a1',
    toolCalls: [{ id: 't1', name: 'lookup', input: { q: 1 }, result: { ok: true }, error: null }],
    model: 'test-model',
    usage: { inputTokens: 10, outputTokens: 5 },
    latencyMs: 42,
  });
  await store.appendTrace({
    conversationId: conv,
    runId: runB,
    role: 'user',
    content: 'q2',
    toolCalls: null,
    model: null,
    usage: null,
    latencyMs: null,
  });

  const history = await store.loadHistory(conv);
  assert.deepEqual(
    history.trace.map((t) => [t.runId, t.role]),
    [
      [runA, 'user'],
      [runA, 'assistant'],
      [runB, 'user'],
    ],
    'trace must be chronological'
  );
  assert.ok(
    history.trace.every((t) => t.externalMessageId === null && !t.failed),
    'externalMessageId defaults to null, failed to false'
  );
  const withTools = history.trace[1]!;
  assert.deepEqual(withTools.toolCalls, [
    { id: 't1', name: 'lookup', input: { q: 1 }, result: { ok: true }, error: null },
  ]);
  assert.deepEqual(withTools.usage, { inputTokens: 10, outputTokens: 5 });
  assert.equal(withTools.latencyMs, 42);
  assert.ok(
    history.messages.every((m) => m.conversationId === conv),
    'loadHistory must not leak other conversations'
  );

  // ── markRunInterrupted: flags exactly that run ───────────────────────────
  await store.markRunInterrupted(runA);
  const after = await store.loadHistory(conv);
  for (const row of after.trace) {
    assert.equal(
      row.interrupted,
      row.runId === runA,
      `interrupted flag wrong for run ${row.runId}`
    );
  }
};

const userTrace = (conversationId: string, runId: string, externalMessageId: string | null) => ({
  conversationId,
  runId,
  role: 'user' as const,
  content: 'hello',
  toolCalls: null,
  model: null,
  usage: null,
  latencyMs: null,
  externalMessageId,
});
