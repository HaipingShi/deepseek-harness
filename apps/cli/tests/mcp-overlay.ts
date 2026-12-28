/** Source-only Loader composition shared by the MCP example suites. */
import { resolve } from 'node:path'
import { expect, onTestFinished, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import * as McpClient from '@deepseek-ai/dsh-mcp-client/src/index.ts'
import { startHttpMcpFixture } from '../../../packages/mcp/mcp-client/tests/http-fixture.ts'

const root = resolve(import.meta.dirname, '../../..')
const baseConfig = resolve(import.meta.dirname, 'fixtures/mcp-base.cordis.yml')
const binName = 'mcp-overlay-test'

/**
 * Read the single MCP entry inserted by an example.
 * @param file - absolute path to an overlay.
 * @returns the original entry before the fixture substitutes the MCP client.
 */
export function mcpEntry(file: string): { id: string; name: string; config?: Record<string, unknown> } {
  return insertedRow(loadOverlayPatches(binName, file))
}

function insertedRow(patches: PatchOptions[]) {
  expect(patches).toHaveLength(1)
  const rows = patches[0]?.insert
  expect(rows).toHaveLength(1)
  const row = rows?.[0]
  if (!row) throw new Error('MCP overlay did not insert a row')
  expect(row.name).toBe('@deepseek-ai/dsh-mcp-client')
  return row
}

async function bootOverlay(file: string, stdioServer?: string): Promise<Context> {
  const patches = loadOverlayPatches(binName, file)
  const row = insertedRow(patches)
  row.name = 'cordis:mcp-test-client'
  if (stdioServer !== undefined) {
    const config = {
      serverName: stdioServer,
      transport: 'stdio',
      command: process.execPath,
      args: [resolve(root, 'packages/mcp/mcp-client/tests/fixture-server.ts')],
      cwd: root,
      env: {},
      toolCallTimeoutMs: 5_000,
      failOnStartupError: true,
    } satisfies McpClient.ConfigInput
    patches.push({ id: row.id, config })
  }
  const ctx = await boot(binName, baseConfig, patches, (ctx) => {
    ctx.loader.builtins['mcp-test-session-data'] = PersistedSessionDataService
    ctx.loader.builtins['mcp-test-session-projection'] = SessionProjectionRegistry
    ctx.loader.builtins['mcp-test-system-prompt'] = SystemPrompt
    ctx.loader.builtins['mcp-test-tools'] = ToolRuntime
    ctx.loader.builtins['mcp-test-tool-registry'] = {
      name: 'mcp-test-tool-registry', inject: ['tools'],
      apply: (scope: Context) => { scope.tools.setRoot(new NativeToolRegistry()) },
    }
    ctx.loader.builtins['mcp-test-client'] = McpClient
  })
  onTestFinished(() => ctx.fiber.dispose())
  return ctx
}

/**
 * Inspect the tools published during the Loader's startup audit.
 * @param file - absolute path to an overlay.
 * @param stdioServer - replace the transport with the stdio fixture under this name, or keep the HTTP overlay when omitted.
 * @returns names advertised by the settled root registry.
 */
export async function discoverMcpTools(file: string, stdioServer?: string): Promise<string[]> {
  const ctx = await bootOverlay(file, stdioServer)
  return ctx.tools.getAll().map(tool => tool.name)
}

/**
 * Bind the example to a keyless HTTP fixture until the current test finishes.
 * @param variable - endpoint environment variable read by the example.
 * @returns after the local server is listening.
 */
export async function useHttpMcpFixture(variable: string): Promise<void> {
  const fixture = await startHttpMcpFixture()
  onTestFinished(fixture.close)
  vi.stubEnv(variable, fixture.url)
}

/**
 * Capture the activation diagnostic of a misconfigured example.
 * @param file - absolute path to an overlay.
 * @returns the diagnostic for the single inactive entry.
 */
export async function mcpDiagnostic(file: string): Promise<string> {
  const write = vi.spyOn(process.stderr, 'write')
  try {
    await bootOverlay(file)
    const output = write.mock.calls.map(([chunk]) => String(chunk)).join('')
    expect(output).toContain('1 entry did not activate')
    return output
  } finally {
    write.mockRestore()
  }
}
