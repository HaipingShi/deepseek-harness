/** Verify MCP discovery, calls and persisted history through two headless processes. */
import { readdir, readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import { runLoaderSmoke } from '@deepseek-ai/dsh-loader-smoke'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { scanZstdFrames } from '@deepseek-ai/dsh-session-persistence-jsonl/src/zstd.js'

const PROCESS_TIMEOUT_MS = 90_000
const TEST_TIMEOUT_MS = PROCESS_TIMEOUT_MS + 30_000

const repoRoot = fileURLToPath(new URL('../../../../../..', import.meta.url))
const driverScript = fileURLToPath(new URL('../../../../../../packages/test-support/loader-smoke/tests/fixtures/headless-driver.ts', import.meta.url))
const tsconfigPath = join(repoRoot, 'tsconfig.json')
const fixturesDir = fileURLToPath(new URL('./fixtures', import.meta.url))
const patch = join(fixturesDir, 'mcp-resume.patch.yml')
const fixtureServer = join(repoRoot, 'packages/mcp/mcp-client/tests/fixture-server.ts')

interface ParsedRun {
  readonly stderr: string
  readonly events: SessionEvent[]
}

function matchesMcpStartupDiagnostic(stderr: string): boolean {
  return stderr.includes('mcp-client(fixture): initial connection or tool synchronization failed')
}

async function runProcess(
  label: string,
  sharedRoot: string,
  phase: 'a' | 'b',
  server: string,
): Promise<ParsedRun> {
  const task = phase === 'a' ? 'greet through the fixture tool' : 'greet again through the fixture tool'
  const result = await runLoaderSmoke({
    label,
    tempDirPrefix: `${label}-`,
    binScript: driverScript,
    libBinScript: driverScript,
    configPath: patch,
    binArgs: [patch, task],
    tsconfigPath,
    processTimeoutMs: PROCESS_TIMEOUT_MS,
    env: {
      MCP_RESUME_ROOT: sharedRoot,
      MCP_FIXTURE_SERVER: server,
      MCP_PHASE: phase,
      DSH_LOADER_SMOKE_REQUIRED_ENTRY_ID: 'mcp-resume-mock-llm',
    },
  })
  const events = result.stdout.trimEnd().split('\n').filter(line => line.trim() !== '')
    .map(line => JSON.parse(line) as { type: string; event?: SessionEvent })
    .filter(line => line.type === 'session_event' && line.event !== undefined)
    .map(line => line.event as SessionEvent)
  return { stderr: result.stderr, events }
}

/** Decode the shared session log for one session id from the shared root. */
async function sharedSessionRecords(sharedRoot: string): Promise<Record<string, unknown>[]> {
  const files = await readdir(join(sharedRoot, 'sessions'), { recursive: true })
  // The current Session format generation names its log session.vN.jsonl.zstd,
  // so match the compressed suffix rather than one generation's basename.
  const logs = files.filter(file => file.endsWith('.jsonl.zstd'))
  expect(logs).toHaveLength(1)
  const compressed = await readFile(join(sharedRoot, 'sessions', logs[0]!))
  const { frames } = scanZstdFrames(compressed)
  return frames.flatMap(({ start, end }) =>
    zstdDecompressSync(compressed.subarray(start, end)).toString().trim().split('\n'))
    .map(line => JSON.parse(line) as Record<string, unknown>)
}

function requestedTools(events: readonly SessionEvent[]): string[] {
  const header = events.find(event => event.type === 'request/header')
  if (header === undefined) throw new Error('No request header was emitted for this turn')
  return header.data.header.tools?.map(tool => tool.name) ?? []
}

async function sessionRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'mcp-process-resume-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  return root
}

describe('mcp-client: bridged tools across two real dsh processes', () => {
  it('process A discovers and calls the fixture tool; process B resumes and calls it again', async () => {
    const sharedRoot = await sessionRoot()
    const runA = await runProcess('mcp-resume-process-a', sharedRoot, 'a', fixtureServer)
    expect(runA.stderr).toBe('')
    expect(requestedTools(runA.events)).toContain('mcp__fixture__greet')
    const greetA = runA.events.find(event => event.type === 'tool/result')
    expect(JSON.stringify(greetA)).toContain('Hello, first-process!')

    const runB = await runProcess('mcp-resume-process-b', sharedRoot, 'b', fixtureServer)
    expect(runB.stderr).toBe('')
    expect(requestedTools(runB.events)).toContain('mcp__fixture__greet')
    const greetB = runB.events.find(event => event.type === 'tool/result')
    expect(JSON.stringify(greetB)).toContain('Hello, second-process!')

    // The shared log proves the cross-process story: one session, a resume
    // seed boundary, and both phases' tool calls persisted durably.
    const records = await sharedSessionRecords(sharedRoot)
    expect(records[0]).toMatchObject({ type: 'session', id: 'mcp-resume-process-a' })
    const calls = records.filter(record => record.type === 'tool/call').map(record => (record.data as { name: string }).name)
    expect(calls.filter(name => name === 'mcp__fixture__greet')).toHaveLength(2)
    expect(records.some(record => record.type === 'session/end-seed')).toBe(true)
  }, TEST_TIMEOUT_MS)

  it('omits the MCP tool and reports a failed call when the bridge is disabled', async () => {
    const run = await runProcess('mcp-resume-no-mcp', await sessionRoot(), 'a', '')
    expect(run.stderr).toBe('')
    expect(requestedTools(run.events).filter(name => name.startsWith('mcp__'))).toEqual([])
    expect(run.events.find(event => event.type === 'tool/call')?.data)
      .toMatchObject({ name: 'mcp__fixture__greet', callId: 'mcp-resume-a' })
    expect(run.events.find(event => event.type === 'tool/result')?.data.message)
      .toMatchObject({ role: 'tool', isError: true, source: { callId: 'mcp-resume-a' } })
  }, TEST_TIMEOUT_MS)

  it('deactivates an unreachable server with its own diagnostic and runs the turn', async () => {
    const root = await sessionRoot()
    const run = await runProcess('mcp-resume-startup-fail', root, 'a', join(root, 'definitely-not-an-mcp-server.js'))
    expect(matchesMcpStartupDiagnostic(run.stderr)).toBe(true)
    expect(requestedTools(run.events)).not.toContain('mcp__fixture__greet')
    expect(run.events.find(event => event.type === 'tool/result')?.data.message)
      .toMatchObject({ isError: true, source: { callId: 'mcp-resume-a' } })
  }, TEST_TIMEOUT_MS)
})

describe('startup-failure diagnostic matcher (narrowness controls)', () => {
  const prefix = 'dsh: plugin tree failed to load: '
  const real = `${prefix}failed to apply loader entry mcp-fixture (@deepseek-ai/dsh-mcp-client): `
    + 'mcp-client(fixture): initial connection or tool synchronization failed'

  it('matches the owning plugin diagnostic', () => {
    expect(matchesMcpStartupDiagnostic(real)).toBe(true)
  })

  it('does not match unrelated boot errors, the run label alone, or a timeout report', () => {
    expect(matchesMcpStartupDiagnostic('Error: cannot find package \'@deepseek-ai/dsh-mcp-client\'')).toBe(false)
    expect(matchesMcpStartupDiagnostic('failed to apply loader entry config-syntax (@deepseek-ai/dsh-x): bad indentation of a mapping at line 4')).toBe(false)
    expect(matchesMcpStartupDiagnostic('mcp-resume-startup-fail did not exit within 90s. stdout:\nstderr:\n')).toBe(false)
    expect(matchesMcpStartupDiagnostic('mcp-resume-startup-fail')).toBe(false)
  })
})
