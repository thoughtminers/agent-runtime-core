import type Anthropic from '@anthropic-ai/sdk';
import type {
  ContentPart,
  SystemBlock,
  SystemPrompt,
  ToolSpec,
  Turn,
} from '@thoughtminers/agent-runtime-core';

/**
 * Render provider-neutral turns to the Anthropic Messages wire format.
 * Contracts:
 *  - prompt caching: a string system prompt is one block with cache_control ephemeral on it;
 *    blocks carry cache_control only where `cache` asks for it;
 *  - consecutive tool_result turns are grouped into ONE user message
 *    (the parallel-tool answer contract — the API rejects orphans).
 */

// The API's own limits: 4 breakpoints per request, and a 1h entry never after a 5m one.
const MAX_CACHE_BREAKPOINTS = 4;

const cacheControl = (cache: SystemBlock['cache']): Anthropic.CacheControlEphemeral | undefined =>
  cache === '1h' ? { type: 'ephemeral', ttl: '1h' } : cache ? { type: 'ephemeral' } : undefined;

const checkBreakpoints = (blocks: SystemBlock[]): void => {
  const cached = blocks.filter((b) => b.cache);
  if (cached.length > MAX_CACHE_BREAKPOINTS) {
    throw new Error(
      `system has ${cached.length} cached blocks; Anthropic allows ${MAX_CACHE_BREAKPOINTS}`
    );
  }
  const firstDefault = cached.findIndex((b) => b.cache === true);
  if (firstDefault !== -1 && cached.slice(firstDefault).some((b) => b.cache === '1h')) {
    throw new Error("system has a '1h' cached block after a default one; put '1h' blocks first");
  }
};

export const renderSystem = (
  system: SystemPrompt | undefined
): Anthropic.TextBlockParam[] | undefined => {
  if (system === undefined) return undefined;
  if (typeof system === 'string') {
    return system === ''
      ? undefined
      : [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }];
  }
  // The API rejects an empty text block. One that carries `cache` can't be dropped without
  // losing its breakpoint, so that is the caller's mistake to fix.
  if (system.some((b) => b.text === '' && b.cache)) {
    throw new Error('system has an empty block with cache; put cache on a block with text');
  }
  const blocks = system.filter((b) => b.text !== '');
  if (blocks.length === 0) return undefined;
  checkBreakpoints(blocks);
  return blocks.map((b) => {
    const cache_control = cacheControl(b.cache);
    return { type: 'text', text: b.text, ...(cache_control ? { cache_control } : {}) };
  });
};

export const renderTools = (tools: ToolSpec[] | undefined): Anthropic.Tool[] | undefined =>
  tools === undefined || tools.length === 0
    ? undefined
    : tools.map((t) => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema as Anthropic.Tool.InputSchema,
      }));

export const renderToolChoice = (
  choice: 'auto' | 'any' | 'none' | undefined
): Anthropic.ToolChoice | undefined => (choice === undefined ? undefined : { type: choice });

const renderContentPart = (part: ContentPart): unknown => {
  if ('type' in part && part.type === 'text') return { type: 'text', text: part.text };
  if ('type' in part && part.type === 'image') {
    const p = part as { type: 'image'; mediaType: string; data: string };
    return {
      type: 'image',
      source: { type: 'base64', media_type: p.mediaType, data: p.data },
    };
  }
  return part; // pass-through escape hatch
};

const renderUserContent = (
  content: string | ContentPart[]
): string | Anthropic.ContentBlockParam[] =>
  typeof content === 'string'
    ? content
    : (content.map(renderContentPart) as Anthropic.ContentBlockParam[]);

const toolResultBlock = (turn: Extract<Turn, { role: 'tool_result' }>): unknown => ({
  type: 'tool_result',
  tool_use_id: turn.toolUseId,
  content:
    typeof turn.content === 'string'
      ? turn.content
      : (turn.content.map(renderContentPart) as Anthropic.ContentBlockParam[]),
  ...(turn.isError ? { is_error: true } : {}),
});

export const renderTurns = (turns: Turn[]): Anthropic.MessageParam[] => {
  const messages: Anthropic.MessageParam[] = [];
  let i = 0;
  while (i < turns.length) {
    const turn = turns[i]!;
    switch (turn.role) {
      case 'system':
        // System never travels in turns for this adapter — skip defensively.
        i++;
        break;
      case 'user':
        messages.push({ role: 'user', content: renderUserContent(turn.content) });
        i++;
        break;
      case 'assistant': {
        const blocks: Anthropic.ContentBlockParam[] = [];
        if (turn.content !== '') blocks.push({ type: 'text', text: turn.content });
        for (const call of turn.toolCalls ?? []) {
          blocks.push({
            type: 'tool_use',
            id: call.id,
            name: call.name,
            input: call.input ?? {},
          });
        }
        // An assistant turn with no text and no tool calls is unrepresentable
        // on the wire — skip it.
        if (blocks.length > 0) messages.push({ role: 'assistant', content: blocks });
        i++;
        break;
      }
      case 'tool_result': {
        // Group the whole consecutive run into ONE user message.
        const group: Anthropic.ContentBlockParam[] = [];
        while (i < turns.length && turns[i]!.role === 'tool_result') {
          group.push(
            toolResultBlock(
              turns[i] as Extract<Turn, { role: 'tool_result' }>
            ) as Anthropic.ContentBlockParam
          );
          i++;
        }
        messages.push({ role: 'user', content: group });
        break;
      }
    }
  }
  return messages;
};
