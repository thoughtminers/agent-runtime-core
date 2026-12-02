# @thoughtminers/agent-runtime-postgres

Postgres stores for `@thoughtminers/agent-runtime-core`, layered over **your**
Prisma client — the adapter never owns a `PrismaClient`, a connection pool, or
a migration pipeline.

## Setup

1. Copy the models from [`prisma/schema.prisma`](prisma/schema.prisma) into
   your application's schema: both (`simple_agent_messages` +
   `simple_agent_messages_llm`) for `createPostgresStore`, or only
   `SimpleAgentTrace` for `createPostgresTraceStore` (your app keeps its own
   record of the conversation).
2. Run your usual migration (`prisma migrate dev` / your deploy flow).
3. Hand the adapter your generated client:

```ts
import { PrismaClient } from '@prisma/client';
import { createPostgresStore } from '@thoughtminers/agent-runtime-postgres';

const prisma = new PrismaClient();
const store = createPostgresStore(prisma); // transcript + trace (TranscriptStore)
// or: createPostgresTraceStore(prisma.simpleAgentTrace) — trace only (TraceStore)
```

The delegate types (`MessageDelegate`, `TraceDelegate`) are structural, so a
client generated from the reference models satisfies them whatever you name
the models — no cast needed.

## Guarantees

- The trace's user row carries the inbound `external_message_id`, unique per
  conversation: a duplicate delivery gets the first run's row back (P2002
  catch) and the agent stops, so concurrent deliveries of one message run once,
  in both stores. `appendMessage` is idempotent on the same key.
- `seen()` answers from the trace, in both stores. A failed run's rows are
  flagged `failed` and lose their key, so the message's retry runs again.
- `loadHistory({ limit })` returns the newest rows, oldest first.
- **Upgrading from 0.1 (required before deploying 0.2):** add to the trace table
  the nullable `external_message_id` column, the `failed` boolean (default
  false) and the **unique** index on `(conversation_id, external_message_id)`.
  Without the unique index everything still compiles, but concurrent duplicate
  deliveries silently run twice.
- Your models may have any name, but their **field names** must match the
  reference models.
- The trace table is append-only, apart from the `interrupted` and `failed`
  flags and a failed run's cleared key.

## Integration test

```bash
docker compose up -d
DATABASE_URL=postgresql://postgres:postgres@localhost:5439/simple_agent pnpm exec prisma db push
DATABASE_URL=postgresql://postgres:postgres@localhost:5439/simple_agent pnpm test
```

Without `DATABASE_URL` the integration test skips; a fake-delegate conformance
test (no DB) always runs.
