/** Script one greeting per process on a shared, persisted headless Session. */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  ToolCallId,
  LlmAdapter,
  type GenerateOptions,
  type LlmResolvedModelInfo,
  type StreamChunk,
} from '@deepseek-ai/dsh-llm'

const phase = process.env.MCP_PHASE === 'b' ? 'b' : 'a'
const greetName = phase === 'b' ? 'second-process' : 'first-process'

class McpResumeMockAdapter extends LlmAdapter {
  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { provider, id: model, name: model }
  }

  async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    const last = _options.messages.at(-1)
    const toolResult = last?.role === 'tool' ? last : undefined
    if (toolResult === undefined) {
      const args = JSON.stringify({ name: greetName })
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: ToolCallId(`mcp-resume-${phase}`), name: 'mcp__fixture__greet', argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId(`mcp-resume-${phase}`), name: 'mcp__fixture__greet', arguments: args } }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
      return
    }
    const reply = `phase ${phase} complete`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: reply }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
    yield { type: 'usage', usage: { inputTokens: 6, outputTokens: 5 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

/** Headless MCP resume fixture. */
export const name = 'mcp-resume-mock-llm'
/** Publish the Agent only after the factory and the shared store are ready. */
export const inject = ['llm', 'agents', 'agentLoop', 'sessionPersistence']

/**
 * Start a new Session in process A and reopen the same Session in process B.
 * @param ctx - fixture plugin context owning the adapter and Agent.
 * @param config - workspace shared by both processes.
 * @returns after the Agent is published.
 */
export async function apply(ctx: Context, config: { cwd: string }): Promise<void> {
  ctx.llm.registerAdapter(['mcp-resume-mock'], new McpResumeMockAdapter())
  const sessionId = SessionId('mcp-resume-process-a')
  const agentOptions = { provider: 'mcp-resume-mock', model: 'mcp-resume-mock' }
  let handle: AgentHandle
  if (phase === 'b') handle = await ctx.agents.resume({ resumeSessionId: sessionId, agentOptions })
  else handle = await ctx.agents.create({ sessionId, agentOptions, meta: { cwd: config.cwd } })
  ctx.effect(() => () => handle.dispose(), 'mcp-resume-mock-llm.agent')
}
