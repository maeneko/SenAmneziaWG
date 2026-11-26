import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Tunnel } from '../src/shared/types'
import type { SenRequest, SenServer } from '../src/main/sen/client'
import { parseSenConfig } from '../src/main/sen/config'
import type { SenServerConfig } from '../src/main/sen/store'

const mem = vi.hoisted(() => ({
  tunnels: [] as Tunnel[],
  secrets: new Map<string, unknown>(),
  data: new Map<string, unknown>()
}))

vi.mock('../src/main/store', () => ({
  listTunnels: () => structuredClone(mem.tunnels),
  loadSecrets: (id: string) => structuredClone(mem.secrets.get(id) ?? null),
  saveSecrets: async (id: string, s: unknown) => {
    mem.secrets.set(id, structuredClone(s))
    return 'keyring'
  },
  removeSecrets: async (id: string) => void mem.secrets.delete(id),
  saveTunnel: async ({ tunnel, secrets }: { tunnel: Tunnel; secrets: unknown }) => {
    mem.tunnels.push(structuredClone(tunnel))
    mem.secrets.set(tunnel.id, structuredClone(secrets))
    return 'keyring'
  },
  updateTunnel: async (tunnel: Tunnel, secrets?: unknown) => {
    mem.tunnels = mem.tunnels.map((t) => (t.id === tunnel.id ? structuredClone(tunnel) : t))
    if (secrets) mem.secrets.set(tunnel.id, structuredClone(secrets))
  },
  removeTunnel: async (id: string) => {
    mem.tunnels = mem.tunnels.filter((t) => t.id !== id)
    mem.secrets.delete(id)
  },
  readData: (name: string, fallback: unknown) => structuredClone(mem.data.get(name) ?? fallback),
  writeData: (name: string, data: unknown) => void mem.data.set(name, structuredClone(data))
}))

const { SenManager } = await import('../src/main/sen/manager')
const { listSubscriptions } = await import('../src/main/sen/store')

// The link is the one tests/senLink.test.ts decodes: 203.0.113.7:40123, no TLS, named «Семья».
const LINK = 'sen://AQABBMsAcQecuwcHBwcHBwcHBwcHBwcHBwf9FyQ4WqDHW2T7eM1gL6HZkf3r92sTxY7XAurINen2GArQodC10LzRjNGPMVDMpw'

const key = (n: number): string => Buffer.alloc(32, n).toString('base64')

const server = (over: Partial<SenServerConfig> = {}): SenServerConfig => ({
  id: 0,
  name: 'VPN',
  endpoint: '203.0.113.7:47619',
  server_pub: key(2),
  psk: key(3),
  address: '10.9.0.5/32',
  dns: ['1.1.1.1'],
  keepalive: '25',
  gen: '2',
  awg: { Jc: '4', Jmin: '10', Jmax: '50', S1: '60', S2: '100', H1: '1', H2: '2', H3: '3', H4: '4' },
  ...over
})

/** A config answer, with whatever extra top-level fields the case puts on it (the plan's four). */
const raw = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  rev: 'r1',
  servers: [server()],
  ...over
})

describe('parseSenConfig and the plan', () => {
  it('reads all four fields of a limited key, keeping expires_at in seconds', () => {
    const cfg = parseSenConfig(raw({ expires_at: 1_800_000_000, limit_bytes: 100_000, used_bytes: 512, blocked: 'traffic' }))
    expect(cfg.limits).toEqual({ expiresAt: 1_800_000_000, limitBytes: 100_000, usedBytes: 512, blocked: 'traffic' })
    expect(cfg.rev).toBe('r1')
    expect(cfg.servers).toHaveLength(1)
  })

  it('gives a plain key no limits at all, and a lone used_bytes is not a plan', () => {
    const cfg = parseSenConfig(raw())
    expect(cfg).not.toHaveProperty('limits')
    expect(cfg).toEqual({ rev: 'r1', rekey: false, endpoints: [], servers: [server()] })
    // The server names only the traffic: nothing about a limit, so the config stays what it was.
    expect(parseSenConfig(raw({ used_bytes: 512 }))).not.toHaveProperty('limits')
    expect(parseSenConfig(raw({ expires_at: null, limit_bytes: null, blocked: null, used_bytes: 512 }))).not.toHaveProperty('limits')
  })

  it('ignores a limit of the wrong shape rather than failing the whole config', () => {
    // Nothing usable is not a plan either.
    expect(parseSenConfig(raw({ expires_at: '1800000000', limit_bytes: -1, used_bytes: 1.5 }))).not.toHaveProperty('limits')
    // The usable half still comes through; the broken fields are simply not said.
    const cfg = parseSenConfig(
      raw({ expires_at: 1_800_000_000, limit_bytes: Number.NaN, used_bytes: Number.POSITIVE_INFINITY, blocked: 'expired' })
    )
    expect(cfg.limits).toEqual({ expiresAt: 1_800_000_000, limitBytes: null, usedBytes: null, blocked: 'expired' })
    expect(parseSenConfig(raw({ limit_bytes: 10, expires_at: { at: 1 } })).limits?.limitBytes).toBe(10)
  })

  it('keeps blocked only when it is one of the four names', () => {
    expect(parseSenConfig(raw({ limit_bytes: 10, blocked: 'banned' })).limits).toEqual({
      expiresAt: null,
      limitBytes: 10,
      usedBytes: null,
      blocked: null
    })
    expect(parseSenConfig(raw({ limit_bytes: 10, blocked: 7 })).limits?.blocked).toBeNull()
    expect(parseSenConfig(raw({ limit_bytes: 10, blocked: 'api' })).limits?.blocked).toBe('api')
  })

  it('reads expires_at: 0 as no date, not as the start of 1970', () => {
    const cfg = parseSenConfig(raw({ expires_at: 0, limit_bytes: 10_000, used_bytes: 512, blocked: 'traffic' }))
    expect(cfg.limits).toEqual({ expiresAt: null, limitBytes: 10_000, usedBytes: 512, blocked: 'traffic' })
    // A zero on its own is still nothing usable: no plan, as with a missing date.
    expect(parseSenConfig(raw({ expires_at: 0 }))).not.toHaveProperty('limits')
  })
})

/** What forgetting's /sub/v1 does here: a config answer, with the plan's fields when the case sets them. */
class FakeServer {
  rev = 'r1'
  extras: Record<string, unknown> = {}
  servers: SenServerConfig[] = [server()]

  config(): Record<string, unknown> {
    return { rev: this.rev, rekey: false, endpoints: ['203.0.113.7:40123'], servers: structuredClone(this.servers), ...this.extras }
  }

  handle = async (_s: SenServer, req: SenRequest): Promise<{ status: number; data: Record<string, unknown> }> => {
    req.nextTs?.()
    await req.sign?.(`${req.method}\n${req.path}\nx`)
    if (req.path === '/sub/v1/register') return { status: 201, data: { device: 7, config: this.config() } }
    return { status: 200, data: { config: this.config() } }
  }
}

let srv: FakeServer
let host: ReturnType<typeof makeHost>

function makeHost() {
  return {
    request: vi.fn(srv.handle),
    now: () => 1_700_000_000_000,
    version: '0.6.5',
    platform: 'macos' as const,
    deviceId: async () => 'dev-1',
    deviceName: () => 'test-mac',
    tunnels: {
      isActive: () => false,
      connect: vi.fn(async () => {}),
      disconnect: vi.fn(async () => {}),
      reconnect: vi.fn(async () => {}),
      forget: vi.fn(),
      reconnectForSettings: vi.fn(() => true)
    },
    log: { info: vi.fn(), warn: vi.fn() },
    changed: vi.fn()
  }
}

async function added(): Promise<{ m: InstanceType<typeof SenManager>; subId: string }> {
  const m = new SenManager(host)
  const { tunnel } = await m.import(LINK)
  return { m, subId: tunnel.source!.subId }
}

const plan = (used: number): Record<string, unknown> => ({
  expires_at: 1_800_000_000,
  limit_bytes: 10_000,
  used_bytes: used,
  blocked: null
})

beforeEach(() => {
  mem.tunnels = []
  mem.secrets.clear()
  mem.data.clear()
  srv = new FakeServer()
  host = makeHost()
})

describe('the plan in the subscription and its view', () => {
  it('keeps the register answer\'s plan, and shows expires_at as milliseconds', async () => {
    srv.extras = plan(200)
    const { m } = await added()

    expect(listSubscriptions()[0].limits).toEqual({ expiresAt: 1_800_000_000, limitBytes: 10_000, usedBytes: 200, blocked: null })
    expect(m.views()[0].limits).toEqual({ expiresAt: 1_800_000_000_000, limitBytes: 10_000, usedBytes: 200, blocked: null })
  })

  it('updates used_bytes on a refresh whose rev has not changed', async () => {
    srv.extras = plan(200)
    const { m, subId } = await added()
    expect(m.views()[0].limits?.usedBytes).toBe(200)

    srv.extras = plan(9_500)
    expect(await m.refresh(subId)).toBe('same')
    expect(m.views()[0].limits).toEqual({ expiresAt: 1_800_000_000_000, limitBytes: 10_000, usedBytes: 9_500, blocked: null })
  })

  it('clears the stored plan when a later answer has none, and the view loses the key', async () => {
    srv.extras = plan(200)
    const { m, subId } = await added()
    expect(m.views()[0]).toHaveProperty('limits')

    srv.extras = {}
    expect(await m.refresh(subId)).toBe('same')
    expect(listSubscriptions()[0].limits).toBeUndefined()
    expect(m.views()[0]).not.toHaveProperty('limits')
  })

  it('gives a key that never had a plan no limits key in its view', async () => {
    const { m } = await added()
    expect(m.views()[0]).not.toHaveProperty('limits')
    expect(listSubscriptions()[0]).not.toHaveProperty('limits')
  })
})
