/**
 * Community MCP examples stay default-off and dependency-free. This suite
 * validates their fixed upstream contract, substitutes package-owned MCP
 * fixtures, and proves the real Loader discovers tools through each overlay.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverMcpTools, mcpDiagnostic, mcpEntry, useHttpMcpFixture } from './mcp-overlay.ts'

const root = resolve(import.meta.dirname, '../../..')
const toolHiveOverlay = resolve(root, 'apps/cli/config/examples/mcp-runtime/toolhive.cordis.yml')
const playwrightOverlay = resolve(root, 'apps/cli/config/examples/mcp-browser/playwright.cordis.yml')
const microsandboxOverlay = resolve(root, 'apps/cli/config/examples/mcp-sandbox/microsandbox.cordis.yml')

afterEach(() => { vi.unstubAllEnvs() })

describe('ToolHive MCP example overlay', () => {
  it('pins the reviewed ToolHive contract and fails loud at startup', () => {
    vi.stubEnv('DSH_TOOLHIVE_MCP_URL', 'http://127.0.0.1:43123/mcp')
    const source = readFileSync(toolHiveOverlay, 'utf8')
    const row = mcpEntry(toolHiveOverlay)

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
    vi.stubEnv('DSH_TOOLHIVE_MCP_URL', undefined)
    const diagnostic = await mcpDiagnostic(toolHiveOverlay)
    expect(diagnostic).toContain('mcp-toolhive (cordis:mcp-test-client): ValidationError: invalid config')
  })

  it('loads through the real Loader and discovers a keyless HTTP fixture tool', async () => {
    await useHttpMcpFixture('DSH_TOOLHIVE_MCP_URL')
    await expect(discoverMcpTools(toolHiveOverlay)).resolves.toContain('mcp__toolhive__ping')
  }, 15_000)
})

describe('Playwright MCP browser example overlay', () => {
  it('pins an isolated browser process with an explicit origin allowlist', () => {
    vi.stubEnv('DSH_PLAYWRIGHT_ALLOWED_ORIGINS', 'https://example.com')
    const source = readFileSync(playwrightOverlay, 'utf8')
    const row = mcpEntry(playwrightOverlay)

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
    vi.stubEnv('DSH_PLAYWRIGHT_ALLOWED_ORIGINS', undefined)
    const diagnostic = await mcpDiagnostic(playwrightOverlay)
    expect(diagnostic).toContain('mcp-playwright (cordis:mcp-test-client): ValidationError: invalid config')
  })

  it('loads through the real Loader and discovers a keyless stdio fixture tool', async () => {
    vi.stubEnv('DSH_PLAYWRIGHT_ALLOWED_ORIGINS', 'https://example.com')
    await expect(discoverMcpTools(playwrightOverlay, 'playwright')).resolves.toContain('mcp__playwright__greet')
  }, 15_000)
})

describe('Microsandbox MCP microVM example overlay', () => {
  it('pins a local backend with an explicit host-path allowlist', () => {
    vi.stubEnv('DSH_MICROSANDBOX_HOST_PATHS', root)
    const source = readFileSync(microsandboxOverlay, 'utf8')
    const row = mcpEntry(microsandboxOverlay)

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
    vi.stubEnv('DSH_MICROSANDBOX_HOST_PATHS', undefined)
    const diagnostic = await mcpDiagnostic(microsandboxOverlay)
    expect(diagnostic).toContain('mcp-microsandbox (cordis:mcp-test-client): ValidationError: invalid config')
  })

  it('loads through the real Loader and discovers a keyless stdio fixture tool', async () => {
    vi.stubEnv('DSH_MICROSANDBOX_HOST_PATHS', root)
    await expect(discoverMcpTools(microsandboxOverlay, 'microsandbox')).resolves.toContain('mcp__microsandbox__greet')
  }, 15_000)
})
