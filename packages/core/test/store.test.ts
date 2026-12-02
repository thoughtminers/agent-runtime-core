import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  createAgent,
  createInMemoryLock,
  createInMemoryStore,
  createInMemoryTraceStore,
  createMockProvider,
  mockTextTurn,
  runStoreConformance,
  runTraceStoreConformance,
  silentLogger,
  type AgentEvent,
  type PreHook,
} from '../dist/index.js';

test('in-memory store passes the ConversationStore conformance suite', async () => {
  await runStoreConformance(createInMemoryStore());
});

test('in-memory trace store passes the trace store conformance suite', async () => {
  await runTraceStoreConformance(createInMemoryTraceStore());
});

test('trace store: the run writes no transcript and a redelivery short-circuits', async () => {
  const store = createInMemoryTraceStore();
  const provider = createMockProvider({ turns: [mockTextTurn('Hi there.')] });
  const agent = createAgent({ provider, model: 'm', system: 's', store, log: silentLogger });

  const first = await agent.handle({
    conversationId: 'c1',
    text: 'hi',
    ctx: {},
    externalMessageId: 'e1',
  });
  assert.equal(first.response, 'Hi there.');
  const history = await store.loadHistory('c1');
  assert.deepEqual(history.messages, []);
  assert.deepEqual(
    history.trace.map((t) => [t.role, t.externalMessageId]),
    [
      ['user', 'e1'],
      ['assistant', null],
    ]
  );

  const again = await agent.handle({
    conversationId: 'c1',
    text: 'hi',
    ctx: {},
    externalMessageId: 'e1',
  });
  assert.equal(again.turns, 0);
  assert.equal(again.duplicate, true);
  assert.equal((await store.loadHistory('c1')).trace.length, 2);
});

for (const [kind, makeStore] of [
  ['transcript', () => createInMemoryStore()],
  ['trace', () => createInMemoryTraceStore()],
] as const) {
  test(`${kind} store: two concurrent deliveries of one message run once`, async () => {
    const store = makeStore();
    const provider = createMockProvider({
      turns: [mockTextTurn('A'), mockTextTurn('B')],
      delayMs: 2,
    });
    const agent = createAgent({
      provider,
      model: 'm',
      system: 's',
      store,
      lock: createInMemoryLock(),
      log: silentLogger,
    });
    const msg = { conversationId: 'c1', text: 'hi', ctx: {}, externalMessageId: 'e1' };
    const [a, b] = await Promise.all([agent.handle(msg), agent.handle(msg)]);
    const answered = [a, b].filter((r) => !r.duplicate);
    assert.equal(answered.length, 1, 'exactly one run answers');
    assert.equal(answered[0]!.interrupted, false, 'the answering run is not superseded');
    const users = (await store.loadHistory('c1')).trace.filter((t) => t.role === 'user');
    assert.equal(users.length, 1, 'one user trace row');
  });
}

test('trace store: an aborted run keeps the delivered partial in the trace, flagged', async () => {
  const store = createInMemoryTraceStore();
  const provider = createMockProvider({
    turns: [mockTextTurn('This is a long answer that will be cut short.')],
    delayMs: 5,
  });
  const controller = new AbortController();
  const agent = createAgent({ provider, model: 'm', system: 's', store, log: silentLogger });
  const events: AgentEvent[] = [];
  for await (const ev of agent.stream({
    conversationId: 'c1',
    text: 'go',
    ctx: {},
    signal: controller.signal,
  })) {
    events.push(ev);
    if (ev.type === 'text_delta') controller.abort();
  }
  const done = events.at(-1)!;
  assert.ok(done.type === 'done' && done.interrupted);
  const history = await store.loadHistory('c1');
  assert.deepEqual(history.messages, []);
  const assistant = history.trace.find((t) => t.role === 'assistant');
  assert.ok(assistant, 'partial mirrored into the trace');
  assert.equal(assistant.content, done.response);
  assert.ok(
    history.trace.every((t) => t.interrupted),
    'the run is flagged interrupted'
  );
});

test('trace store: a pre-hook halt keeps the canned reply in the trace only', async () => {
  const store = createInMemoryTraceStore();
  const provider = createMockProvider({ turns: [] });
  const guard: PreHook = {
    name: 'guard',
    mode: 'blocking',
    run: async () => ({ action: 'halt', response: 'No.' }),
  };
  const agent = createAgent({
    provider,
    model: 'm',
    system: 's',
    store,
    preHooks: [guard],
    log: silentLogger,
  });
  const result = await agent.handle({ conversationId: 'c1', text: 'x', ctx: {} });
  assert.equal(result.halted, true);
  const history = await store.loadHistory('c1');
  assert.deepEqual(history.messages, []);
  assert.deepEqual(
    history.trace.map((t) => [t.role, t.content]),
    [
      ['user', 'x'],
      ['assistant', 'No.'],
    ]
  );
});

for (const [kind, makeStore] of [
  ['transcript', () => createInMemoryStore()],
  ['trace', () => createInMemoryTraceStore()],
] as const) {
  test(`${kind} store: a failed run's message is answered on redelivery`, async () => {
    const store = makeStore();
    const msg = { conversationId: 'c1', text: 'hi', ctx: {}, externalMessageId: 'e1' };
    const broken = createAgent({
      provider: createMockProvider({ turns: [] }), // throws: no scripted turn
      model: 'm',
      system: 's',
      store,
      log: silentLogger,
    });
    await assert.rejects(broken.handle(msg));

    const provider = createMockProvider({ turns: [mockTextTurn('Hello.')] });
    const agent = createAgent({ provider, model: 'm', system: 's', store, log: silentLogger });
    const retry = await agent.handle(msg);
    assert.equal(retry.response, 'Hello.');
    assert.equal(retry.duplicate, false);
    // The failed run is not replayed: the model sees the message once.
    const sent = provider.requests[0]!.turns.filter((t) => t.role === 'user');
    assert.equal(sent.length, 1);

    const again = await agent.handle(msg);
    assert.equal(again.duplicate, true, 'once answered, a redelivery is a duplicate');
  });
}

test('a pre-hook halt is not a duplicate', async () => {
  const guard: PreHook = {
    name: 'guard',
    mode: 'blocking',
    run: async () => ({ action: 'halt', response: '' }),
  };
  const agent = createAgent({
    provider: createMockProvider({ turns: [] }),
    model: 'm',
    system: 's',
    store: createInMemoryTraceStore(),
    preHooks: [guard],
    log: silentLogger,
  });
  const result = await agent.handle({
    conversationId: 'c1',
    text: 'x',
    ctx: {},
    externalMessageId: 'e1',
  });
  assert.equal(result.halted, true);
  assert.equal(result.duplicate, false);
});
