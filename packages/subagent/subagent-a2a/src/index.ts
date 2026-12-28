/**
 * Remote A2A subagent provider. Agent discovery, transport selection, and wire
 * validation belong to the official A2A JavaScript SDK; this package adapts
 * one blocking text request to the Harness subagent lifecycle.
 * @module @deepseek-ai/dsh-subagent-a2a
 */

import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-error'
import z from '@deepseek-ai/schemastery'
import { type Part, Role, type SendMessageRequest } from '@a2a-js/sdk'
import {
  ClientFactory,
  DefaultAgentCardResolver,
  JsonRpcTransportFactory,
  RestTransportFactory,
} from '@a2a-js/sdk/client'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import {
  NO_START_CAPABILITIES,
  type ResolvedSubagentStartRequest,
  type SubagentProvider,
  type SubagentResult,
  type SubagentRun,
} from '@deepseek-ai/dsh-subagent'
import { a2aResult, a2aTransportFailure } from './result.ts'

export const name = 'subagent-a2a'
export const inject = ['subagents']

/** Connection settings for one remote A2A agent. */
export interface Config {
  /** Provider name on `ctx.subagents` (default `a2a`). */
  providerName: string
  /** Absolute HTTP(S) base URL used to discover the remote Agent Card. */
  agentUrl: string
  /** Agent Card path relative to `agentUrl` (default `/.well-known/agent-card.json`). */
  agentCardPath: string
  /** Additional absolute origins allowed for Agent Card-declared interfaces. */
  allowedOrigins: string[]
  /** Explicit HTTP headers sent to Agent Card and message endpoints. */
  headers: Record<string, string>
}

export const Config: z<Config> = z.object({
  providerName: z.string().default('a2a'),
  agentUrl: z.transform(z.string().required(), (value) => {
    assertAgentUrl(value)
    return value
  }),
  agentCardPath: z.string().default('/.well-known/agent-card.json'),
  allowedOrigins: z.array(z.string()).default([]),
  headers: z.dict(z.string()).default({}),
})

type A2AErrorCode = 'A2A_INVALID_CONFIG' | 'A2A_INVALID_PROMPT' | 'A2A_PERMISSION_DENIED' | 'A2A_DISCOVERY_FAILED'

class A2AError extends HarnessError {
  constructor(message: string, code: A2AErrorCode, options?: ErrorOptions) {
    super(message, code, options)
    this.name = 'A2AError'
  }
}

function isLoopback(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1'
}

function assertAgentUrl(value: string): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch (cause) {
    throw new A2AError('subagent-a2a agentUrl must be an absolute HTTP(S) URL', 'A2A_INVALID_CONFIG', { cause })
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url.hostname))) {
    throw new A2AError('subagent-a2a agentUrl must use HTTPS, except for a loopback HTTP endpoint', 'A2A_INVALID_CONFIG')
  }
  return url
}

function assertOrigin(value: string): string {
  const url = assertAgentUrl(value)
  if (url.href !== `${url.origin}/`) {
    throw new A2AError('subagent-a2a allowedOrigins entries must be absolute origins without paths, queries, or fragments', 'A2A_INVALID_CONFIG')
  }
  return url.origin
}

function assertAgentCardPath(value: string): void {
  const parsed = URL.parse(value, 'https://a2a.invalid')
  if (!value.startsWith('/') || value.startsWith('//') || parsed?.origin !== 'https://a2a.invalid'
    || parsed.pathname !== value || parsed.search !== '' || parsed.hash !== '') {
    throw new A2AError('subagent-a2a agentCardPath must contain only an absolute URL path', 'A2A_INVALID_CONFIG')
  }
}

function authenticatedFetch(
  headers: Readonly<Record<string, string>>,
  allowedOrigins: ReadonlySet<string>,
  operationSignal: AbortSignal,
): typeof fetch {
  const configured = new Headers(headers)
  return async (input: URL | RequestInfo, init?: RequestInit): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : input.toString())
    if (!allowedOrigins.has(url.origin)) {
      throw new A2AError('A2A request origin is not allowed', 'A2A_PERMISSION_DENIED')
    }
    const merged = new Headers(configured)
    if (input instanceof Request) {
      input.headers.forEach((value, key) => { merged.set(key, value) })
    }
    new Headers(init?.headers).forEach((value, key) => { merged.set(key, value) })
    const initialSignal = init?.signal
    const signal = initialSignal === undefined || initialSignal === null
      ? operationSignal
      : AbortSignal.any([operationSignal, initialSignal])
    const response = await fetch(input, { ...init, headers: merged, signal, redirect: 'manual' })
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel()
      throw new A2AError('A2A HTTP redirects are not allowed', 'A2A_PERMISSION_DENIED')
    }
    return response
  }
}

function promptParts(content: readonly ContentBlock[]): Part[] {
  const parts: Part[] = []
  for (const block of content) {
    if (block.type !== 'text') {
      throw new A2AError(`subagent-a2a accepts text prompt blocks only; received ${block.type}`, 'A2A_INVALID_PROMPT')
    }
    parts.push({
      content: { $case: 'text', value: block.text },
      metadata: undefined,
      filename: '',
      mediaType: 'text/plain',
    })
  }
  if (parts.length === 0) throw new A2AError('subagent-a2a requires at least one text prompt block', 'A2A_INVALID_PROMPT')
  return parts
}

function messageRequest(parts: Part[]): SendMessageRequest {
  return {
    tenant: '',
    message: {
      messageId: randomUUID(),
      contextId: '',
      taskId: '',
      role: Role.ROLE_USER,
      parts,
      metadata: undefined,
      extensions: [],
      referenceTaskIds: [],
    },
    configuration: {
      acceptedOutputModes: ['text/plain'],
      taskPushNotificationConfig: undefined,
      returnImmediately: false,
    },
    metadata: undefined,
  }
}

function startRun(
  request: ResolvedSubagentStartRequest,
  parts: Part[],
  client: Awaited<ReturnType<ClientFactory['createFromUrl']>>,
): SubagentRun {
  const id = SessionId(randomUUID())
  const controller = new AbortController()
  const signal = AbortSignal.any([request.signal, controller.signal])
  const result = client.sendMessage(messageRequest(parts), { signal })
    .then(a2aResult)
    .catch((): SubagentResult => {
      if (signal.aborted) return { output: [], stopReason: 'aborted' }
      return a2aTransportFailure()
    })
  let disposed: Promise<void> | undefined
  return {
    id,
    result,
    dispose: () => {
      disposed ??= (async () => {
        controller.abort()
        await result
      })()
      return disposed
    },
  }
}

class A2ASubagentProvider implements SubagentProvider {
  readonly capabilities = NO_START_CAPABILITIES
  readonly inheritsParentContext = false

  constructor(
    readonly name: string,
    private readonly agentUrl: string,
    private readonly agentCardPath: string,
    private readonly headers: Readonly<Record<string, string>>,
    private readonly allowedOrigins: ReadonlySet<string>,
  ) {}

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    request.signal.throwIfAborted()
    const parts = promptParts(request.prompt)
    const fetchImpl = authenticatedFetch(this.headers, this.allowedOrigins, request.signal)
    const factory = new ClientFactory({
      transports: [
        new JsonRpcTransportFactory({ fetchImpl }),
        new RestTransportFactory({ fetchImpl }),
      ],
      cardResolver: new DefaultAgentCardResolver({ fetchImpl }),
    })
    let client: Awaited<ReturnType<ClientFactory['createFromUrl']>>
    try {
      client = await factory.createFromUrl(this.agentUrl, this.agentCardPath)
    } catch (cause) {
      request.signal.throwIfAborted()
      if (cause instanceof A2AError) throw cause
      throw new A2AError('A2A subagent discovery failed. Check the Agent Card endpoint and credentials.', 'A2A_DISCOVERY_FAILED', { cause })
    }
    request.signal.throwIfAborted()
    return startRun(request, parts, client)
  }
}

/**
 * Register one remote A2A agent as a one-shot subagent provider.
 * @param ctx - plugin context owning the registration.
 * @param config - validated connection settings for the remote agent.
 * @throws An A2AError with code `A2A_INVALID_CONFIG` for an invalid base URL, interface origin or Agent Card path.
 */
export function apply(ctx: Context, config: Config): void {
  const agentUrl = assertAgentUrl(config.agentUrl)
  assertAgentCardPath(config.agentCardPath)
  const allowedOrigins = new Set([agentUrl.origin, ...config.allowedOrigins.map(assertOrigin)])
  ctx.subagents.registerProvider(new A2ASubagentProvider(
    config.providerName,
    agentUrl.href,
    config.agentCardPath,
    Object.freeze({ ...config.headers }),
    allowedOrigins,
  ))
}
