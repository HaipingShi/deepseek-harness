/** Text-only subagent results and bounded diagnostics for A2A responses. */
import {
  type Artifact,
  type Message,
  type Part,
  Role,
  type SendMessageResult,
  type Task,
  TaskState,
} from '@a2a-js/sdk'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { SubagentResult } from '@deepseek-ai/dsh-subagent'

/** A stable, model-safe failure category for a published A2A run. */
type FailureCategory = 'transport' | 'remote-state' | 'unsupported-output'

function diagnostic(category: FailureCategory, state?: string): string {
  const stateField = state === undefined ? '' : `; state: ${state}`
  return `Subagent failure (provider: A2A; category: ${category}${stateField})`
}

/**
 * Keep transport details private when the SDK fails after publication.
 * @returns an empty error result with a fixed diagnostic.
 */
export function a2aTransportFailure(): SubagentResult {
  return { output: [], stopReason: 'error', diagnostic: diagnostic('transport') }
}

function textOutput(parts: readonly Part[]): ContentBlock[] | undefined {
  const output: ContentBlock[] = []
  for (const part of parts) {
    if (part.content?.$case !== 'text') return undefined
    output.push({ type: 'text', text: part.content.value })
  }
  return output
}

function messageOutput(message: Message | undefined): ContentBlock[] | undefined {
  if (message === undefined || message.role !== Role.ROLE_AGENT) return undefined
  return textOutput(message.parts)
}

function artifactOutput(artifacts: readonly Artifact[]): ContentBlock[] | undefined {
  const output: ContentBlock[] = []
  for (const artifact of artifacts) {
    const blocks = textOutput(artifact.parts)
    if (blocks === undefined) return undefined
    output.push(...blocks)
  }
  return output
}

function taskOutput(task: Task): ContentBlock[] | undefined {
  if (task.artifacts.length > 0) return artifactOutput(task.artifacts)
  const status = messageOutput(task.status?.message)
  if (status !== undefined) return status
  for (let index = task.history.length - 1; index >= 0; index -= 1) {
    const output = messageOutput(task.history[index])
    if (output !== undefined) return output
  }
  return []
}

/**
 * Convert one official-SDK response into the Harness terminal vocabulary.
 * @param response - validated A2A message or task returned by the SDK.
 * @returns a non-rejecting subagent result.
 */
export function a2aResult(response: SendMessageResult): SubagentResult {
  if ('messageId' in response) {
    const output = messageOutput(response)
    return output === undefined
      ? { output: [], stopReason: 'error', diagnostic: diagnostic('unsupported-output') }
      : { output, stopReason: 'completed' }
  }

  const output = taskOutput(response)
  if (output === undefined) {
    return { output: [], stopReason: 'error', diagnostic: diagnostic('unsupported-output') }
  }
  switch (response.status?.state) {
    case TaskState.TASK_STATE_COMPLETED:
      return { output, stopReason: 'completed' }
    case TaskState.TASK_STATE_CANCELED:
      return { output, stopReason: 'aborted' }
    case TaskState.TASK_STATE_REJECTED:
      return { output, stopReason: 'refusal', diagnostic: diagnostic('remote-state', 'rejected') }
    case TaskState.TASK_STATE_FAILED:
      return { output, stopReason: 'error', diagnostic: diagnostic('remote-state', 'failed') }
    case TaskState.TASK_STATE_INPUT_REQUIRED:
      return { output, stopReason: 'error', diagnostic: diagnostic('remote-state', 'input-required') }
    case TaskState.TASK_STATE_AUTH_REQUIRED:
      return { output, stopReason: 'error', diagnostic: diagnostic('remote-state', 'auth-required') }
    case TaskState.TASK_STATE_UNSPECIFIED:
    case TaskState.TASK_STATE_SUBMITTED:
    case TaskState.TASK_STATE_WORKING:
    case TaskState.UNRECOGNIZED:
    case undefined:
      return { output, stopReason: 'error', diagnostic: diagnostic('remote-state', 'non-terminal') }
  }
}
