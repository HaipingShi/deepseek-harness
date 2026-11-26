/**
 * Community MCP examples stay default-off and dependency-free. This suite
 * validates their fixed upstream contract, substitutes package-owned MCP
 * fixtures, and proves the real Loader discovers tools through each overlay.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { boot, loadOverlayPatches } from '@deepseek-ai/dsh-app-boot'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import * as McpClient from '@deepseek-ai/dsh-mcp-client/src/index.ts'
import { startHttpMcpFixture, type HttpMcpFixture } from '../../../packages/mcp/mcp-client/tests/http-fixture.ts'

interface InsertedRow {
  id?: string
  name?: string
  config?: Record<string, unknown>
}

const root = resolve(import.meta.dirname, '../../..')
const toolHiveOverlay = resolve(root, 'apps/cli/config/examples/mcp-runtime/toolhive.cordis.yml')
const playwrightOverlay = resolve(root, 'apps/cli/config/examples/mcp-browser/playwright.cordis.yml')
const microsandboxOverlay = resolve(root, 'apps/cli/config/examples/mcp-sandbox/microsandbox.cordis.yml')
const baseConfig = resolve(import.meta.dirname, 'fixtures/community-mcp-base.cordis.yml')
const fixtureServer = resolve(root, 'packages/mcp/mcp-client/tests/fixture-server.ts')
const liveContexts = new Set<Context>()
const fixtures = new Set<HttpMcpFixture>()
const originalToolHiveUrl = process.env.DSH_TOOLHIVE_MCP_URL
const originalPlaywrightAllowedOrigins = process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS
const originalMicrosandboxHostPaths = process.env.DSH_MICROSANDBOX_HOST_PATHS

afterEach(async () => {
  await Promise.all([...liveContexts].map(async ctx => ctx.fiber.dispose()))
  await Promise.all([...fixtures].map(async fixture => fixture.close()))
  liveContexts.clear()
  fixtures.clear()
  if (originalToolHiveUrl === undefined) delete process.env.DSH_TOOLHIVE_MCP_URL
  else process.env.DSH_TOOLHIVE_MCP_URL = originalToolHiveUrl
  if (originalPlaywrightAllowedOrigins === undefined) delete process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS
  else process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS = originalPlaywrightAllowedOrigins
  if (originalMicrosandboxHostPaths === undefined) delete process.env.DSH_MICROSANDBOX_HOST_PATHS
  else process.env.DSH_MICROSANDBOX_HOST_PATHS = originalMicrosandboxHostPaths
})

function insertedRow(patches: PatchOptions[]): InsertedRow {
  expect(patches).toHaveLength(1)
  const insert = patches[0]?.insert
  expect(insert).toHaveLength(1)
  return insert?.[0] as InsertedRow
}

async function waitForTool(ctx: Context, name: string): Promise<void> {
  const deadline = Date.now() + 10_000
  while (!ctx.tools.schemas().some(schema => schema.name === name)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${name}`)
    await new Promise(resolveWait => setTimeout(resolveWait, 25))
  }
}

async function bootOverlay(file: string, override?: Record<string, unknown>): Promise<Context> {
  const patches = loadOverlayPatches('community-mcp-config-test', file)
  const row = insertedRow(patches)
  row.name = 'cordis:community-mcp-test-client'
  if (override) {
    if (!row.id) throw new Error(`overlay ${file} inserted a row without an id`)
    patches.push({
      id: row.id,
      config: override,
    })
  }
  const ctx = await boot(
    'community-mcp-config-test',
    baseConfig,
    patches,
    (ctx) => {
      liveContexts.add(ctx)
      ctx.loader.builtins['community-mcp-test-session-projection'] = SessionProjectionRegistry
      ctx.loader.builtins['community-mcp-test-system-prompt'] = SystemPrompt
      ctx.loader.builtins['community-mcp-test-tools'] = ToolRuntime
      ctx.loader.builtins['community-mcp-test-client'] = McpClient
    },
  )
  return ctx
}

/** Boot one overlay, capture stderr startup diagnostics, and dispose the tree.
 * @param file - overlay path handed to {@link bootOverlay}.
 * @returns every stderr chunk written while the composition started.
 */
async function bootOverlayDiagnostic(file: string): Promise<string> {
  const chunks: string[] = []
  const originalWrite = process.stderr.write.bind(process.stderr)
  process.stderr.write = (chunk: Uint8Array | string): boolean => {
    chunks.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))
    return originalWrite(chunk)
  }
  try {
    const ctx = await bootOverlay(file)
    await ctx.fiber.dispose()
  } finally {
    process.stderr.write = originalWrite
  }
  return chunks.join('')
}

describe('ToolHive MCP example overlay', () => {
  it('pins the reviewed ToolHive contract and fails loud at startup', () => {
    process.env.DSH_TOOLHIVE_MCP_URL = 'http://127.0.0.1:43123/mcp'
    const source = readFileSync(toolHiveOverlay, 'utf8')
    const row = insertedRow(loadOverlayPatches('community-mcp-config-test', toolHiveOverlay))

    expect(source.split('\n', 1)[0]).toContain('v0.46.0')
    expect(row.id).toBe('mcp-toolhive')
    expect(row.name).toBe('@deepseek-ai/dsh-mcp-client')
    expect(row.config).toMatchObject({
      serverName: 'toolhive',
      transport: 'streamable-http',
      headers: {},
      failOnStartupError: true,
    })
    expect(source).toContain('url: !!js process.env.DSH_TOOLHIVE_MCP_URL')
    expect(source).not.toMatch(/(?:api[_-]?key|password|secret|bearer)\s*[:=]\s*[^\s$]/i)
  })

  it('reports an unset ToolHive endpoint as an inactive entry without connecting', async () => {
    delete process.env.DSH_TOOLHIVE_MCP_URL
    const diagnostic = await bootOverlayDiagnostic(toolHiveOverlay)
    expect(diagnostic).toContain('mcp-toolhive')
    expect(diagnostic).toContain('did not activate')
  })

  it('loads through the real Loader and discovers a keyless HTTP fixture tool', async () => {
    const fixture = await startHttpMcpFixture()
    fixtures.add(fixture)
    process.env.DSH_TOOLHIVE_MCP_URL = fixture.url

    const ctx = await bootOverlay(toolHiveOverlay)
    await waitForTool(ctx, 'mcp__toolhive__ping')
  }, 15_000)
})

describe('Playwright MCP browser example overlay', () => {
  it('pins an isolated browser process with an explicit origin allowlist', () => {
    process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS = 'https://example.com'
    const source = readFileSync(playwrightOverlay, 'utf8')
    const row = insertedRow(loadOverlayPatches('community-mcp-config-test', playwrightOverlay))

    expect(source.split('\n', 1)[0]).toContain('@playwright/mcp 0.0.79')
    expect(row.id).toBe('mcp-playwright')
    expect(row.name).toBe('@deepseek-ai/dsh-mcp-client')
    expect(row.config).toMatchObject({
      serverName: 'playwright',
      transport: 'stdio',
      command: 'playwright-mcp',
      env: {},
      failOnStartupError: true,
    })
    expect(row.config?.args).toEqual([
      '--headless',
      '--isolated',
      '--sandbox',
      '--block-service-workers',
      '--allowed-origins',
      { __jsExpr: 'process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS' },
    ])
    expect(source).toContain('- !!js process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS')
    expect(source).not.toMatch(/--(?:extension|no-sandbox|storage-state|user-data-dir)/)
    expect(source).not.toMatch(/(?:api[_-]?key|password|secret|bearer)\s*[:=]\s*[^\s$]/i)
  })

  it('reports an unset browser origin allowlist as an inactive entry without starting Playwright', async () => {
    delete process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS
    const diagnostic = await bootOverlayDiagnostic(playwrightOverlay)
    expect(diagnostic).toContain('mcp-playwright')
    expect(diagnostic).toContain('did not activate')
  })

  it('loads through the real Loader and discovers a keyless stdio fixture tool', async () => {
    process.env.DSH_PLAYWRIGHT_ALLOWED_ORIGINS = 'https://example.com'
    const ctx = await bootOverlay(playwrightOverlay, {
      serverName: 'playwright',
      transport: 'stdio',
      command: process.execPath,
      args: [fixtureServer],
      cwd: root,
      env: {},
      toolCallTimeoutMs: 5_000,
    })
    await waitForTool(ctx, 'mcp__playwright__greet')
  }, 15_000)
})

describe('Microsandbox MCP microVM example overlay', () => {
  it('pins a local backend with an explicit host-path allowlist', () => {
    process.env.DSH_MICROSANDBOX_HOST_PATHS = root
    const source = readFileSync(microsandboxOverlay, 'utf8')
    const row = insertedRow(loadOverlayPatches('community-mcp-config-test', microsandboxOverlay))

    expect(source.split('\n', 1)[0]).toContain('microsandbox-mcp 0.6.16')
    expect(row.id).toBe('mcp-microsandbox')
    expect(row.name).toBe('@deepseek-ai/dsh-mcp-client')
    expect(row.config).toMatchObject({
      serverName: 'microsandbox',
      transport: 'stdio',
      command: 'microsandbox-mcp',
      args: [],
      env: {
        MICROSANDBOX_MCP_HOST_PATHS: { __jsExpr: 'process.env.DSH_MICROSANDBOX_HOST_PATHS' },
        MICROSANDBOX_MCP_HOST_PATH_POLICY: 'allowlist',
        MICROSANDBOX_MCP_ENABLE_DANGEROUS: '0',
        MICROSANDBOX_MCP_MAX_OUTPUT_BYTES: '262144',
        MICROSANDBOX_MCP_DEFAULT_TIMEOUT_MS: '60000',
        MSB_BACKEND: 'local',
      },
      toolCallTimeoutMs: 65_000,
      failOnStartupError: true,
    })
    expect(source).toContain('MICROSANDBOX_MCP_HOST_PATHS: !!js process.env.DSH_MICROSANDBOX_HOST_PATHS')
    expect(source).not.toMatch(/\b(?:npx|pnpm\s+dlx)\b/)
    expect(source).not.toMatch(/MSB_(?:API_KEY|PROFILE)|unrestricted/)
  })

  it('reports an unset host-path allowlist as an inactive entry without starting Microsandbox', async () => {
    delete process.env.DSH_MICROSANDBOX_HOST_PATHS
    const diagnostic = await bootOverlayDiagnostic(microsandboxOverlay)
    expect(diagnostic).toContain('mcp-microsandbox')
    expect(diagnostic).toContain('did not activate')
  })

  it('loads through the real Loader and discovers a keyless stdio fixture tool', async () => {
    process.env.DSH_MICROSANDBOX_HOST_PATHS = root
    const ctx = await bootOverlay(microsandboxOverlay, {
      serverName: 'microsandbox',
      transport: 'stdio',
      command: process.execPath,
      args: [fixtureServer],
      cwd: root,
      env: {},
      toolCallTimeoutMs: 5_000,
    })
    await waitForTool(ctx, 'mcp__microsandbox__greet')
  }, 15_000)
})
