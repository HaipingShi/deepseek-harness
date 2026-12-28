/**
 * The third-party memory examples stay config-only. This suite parses every
 * checked-in overlay, verifies its package pin, transport, and secret handling, then replaces
 * only the upstream endpoint with the package-owned keyless MCP fixture and
 * proves the real Cordis Loader discovers a tool through the generic bridge.
 */

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { discoverMcpTools, mcpDiagnostic, mcpEntry, useHttpMcpFixture } from './mcp-overlay.ts'

interface ExampleContract {
  file: string
  id: string
  serverName: string
  transport: 'stdio' | 'streamable-http'
  pin: string
}

const root = resolve(import.meta.dirname, '../../..')
const exampleDir = resolve(root, 'apps/cli/config/examples/mcp-memory')

const examples: ExampleContract[] = [
  {
    file: 'memorix.cordis.yml',
    id: 'memory-memorix',
    serverName: 'memorix',
    transport: 'stdio',
    pin: '1.3.0',
  },
  {
    file: 'mcp-reference-memory.cordis.yml',
    id: 'memory-mcp-reference',
    serverName: 'reference_memory',
    transport: 'stdio',
    pin: '2026.7.4',
  },
  {
    file: 'engram.cordis.yml',
    id: 'memory-engram',
    serverName: 'engram',
    transport: 'stdio',
    pin: '1.20.0',
  },
  {
    file: 'graphiti.cordis.yml',
    id: 'memory-graphiti',
    serverName: 'graphiti',
    transport: 'streamable-http',
    pin: 'mcp-v1.0.2',
  },
]

afterEach(() => { vi.unstubAllEnvs() })

describe('third-party memory MCP example overlays', () => {
  it('pins the reviewed Graphiti compatibility image inputs', () => {
    const source = readFileSync(resolve(exampleDir, 'graphiti.Dockerfile'), 'utf8')
    const adapter = readFileSync(
      resolve(exampleDir, 'graphiti-zai/zai_graphiti_client.py'),
      'utf8',
    )
    const installer = readFileSync(resolve(exampleDir, 'graphiti-zai/install.py'), 'utf8')

    expect(source).toContain('19e44a97a929ebf121294f97f26966f0379d8e30')
    expect(source).toContain('graphiti-core==0.28.2')
    expect(source).toContain('httpx==0.28.1')
    expect(source).toContain('mcp==1.26.0')
    expect(source).toContain('python:3.11-slim-bookworm@sha256:0bee7276f83efd4a1ee05bbbf4281d95ed28e079220a9457f25a93e3f1e3c31b')
    expect(source).toContain('ghcr.io/astral-sh/uv:0.8.22@sha256:9874eb7afe5ca16c363fe80b294fe700e460df29a55532bbfea234a0f12eddb1')
    const baseImages = source.match(/^FROM .+$/gm)
    expect(baseImages).toHaveLength(2)
    expect(baseImages?.every(line => line.includes('@sha256:'))).toBe(true)
    expect(source).not.toMatch(/FROM\s+\S+:latest(?:\s|$)/)
    expect(source).toContain('COPY --from=graphiti-zai-compat')
    expect(source).toContain("python -m unittest discover -v -s /tmp/graphiti-zai -p 'test_*.py'")
    expect(adapter).toContain('class ZaiGraphitiClient(LLMClient):')
    expect(adapter).toContain('"response_format": {"type": "json_object"}')
    expect(adapter).toContain('"extra_body": {"thinking": {"type": "disabled"}}')
    expect(installer).toContain("case 'zai':")
    expect(installer).toContain('legacy_falkor_driver_path')
    expect(installer).toContain('falkor_search_path')
    expect(installer).toContain("gid.replace('-', r'\\\\-')")
    expect(`${adapter}\n${installer}`).not.toMatch(/\bsk-[A-Za-z0-9_-]{8,}\b/)
  })

  it.each(examples)('parses $file with the documented generic plugin fields', (contract) => {
    if (contract.serverName === 'graphiti') vi.stubEnv('DSH_GRAPHITI_MCP_URL', 'http://127.0.0.1:43123/mcp/')
    const file = resolve(exampleDir, contract.file)
    const source = readFileSync(file, 'utf8')
    const row = mcpEntry(file)

    expect(row.id).toBe(contract.id)
    expect(row.name).toBe('@deepseek-ai/dsh-mcp-client')
    expect(row.config?.serverName).toBe(contract.serverName)
    expect(row.config?.transport).toBe(contract.transport)
    expect(source.split('\n', 1)[0]).toContain(contract.pin)
    expect(source).not.toMatch(/\bsk-[A-Za-z0-9_-]{8,}\b/)
    expect(source).not.toContain('DEEPSEEK_API_KEY')
  })

  it.each(examples)('loads $file and discovers a keyless fixture tool', async (contract) => {
    if (contract.serverName === 'graphiti') vi.stubEnv('DSH_GRAPHITI_MCP_URL', 'http://127.0.0.1:43123/mcp/')
    const names = await discoverMcpTools(resolve(exampleDir, contract.file), contract.serverName)
    expect(names).toContain(`mcp__${contract.serverName}__greet`)
  }, 15_000)

  it('reports an absent or non-loopback Graphiti endpoint as an inactive entry without connecting', async () => {
    const file = resolve(exampleDir, 'graphiti.cordis.yml')
    vi.stubEnv('DSH_GRAPHITI_MCP_URL', undefined)
    await expect(mcpDiagnostic(file)).resolves.toContain('DSH_GRAPHITI_MCP_URL is required')

    vi.stubEnv('DSH_GRAPHITI_MCP_URL', 'https://memory.example.com/mcp/')
    await expect(mcpDiagnostic(file)).resolves.toContain('must use HTTP on a loopback host')
  })

  it('connects the checked-in Graphiti HTTP transport to a keyless fixture', async () => {
    await useHttpMcpFixture('DSH_GRAPHITI_MCP_URL')
    await expect(discoverMcpTools(resolve(exampleDir, 'graphiti.cordis.yml'))).resolves.toContain('mcp__graphiti__ping')
  }, 15_000)
})
