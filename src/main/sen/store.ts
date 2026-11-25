import { randomUUID } from 'node:crypto'
import type { SenAddr } from '../config/senLink'
import type { SubscriptionBlock, SubscriptionStatus } from '../../shared/types'
import { readData, writeData } from '../store'

const FILE = 'subscriptions.json'

/** One server of a master key, as the subscription endpoint describes it. */
export interface SenServerConfig {
  id: number
  name: string
  endpoint: string
  server_pub: string
  psk: string
  /** «10.9.0.5/32» */
  address: string
  dns: string[]
  /** «25» or, for 3.1, a range like «25-35». */
  keepalive: string
  mtu?: number
  gen: string
  /** Obfuscation parameters under their .conf names; no empty values. */
  awg: Record<string, string>
}

/**
 * The plan's end and traffic, only for a key the server limits. `expiresAt` is unix **seconds**, exactly as the
 * server sent `expires_at`: kept in the wire's unit rather than converted on the way in, so the record says what
 * the server said and nothing has to decide about the local clock; `views()` is the one place that turns it into ms.
 * `null` is «the server did not say», the same as an absent field on the wire.
 */
export interface SenLimits {
  expiresAt: number | null
  limitBytes: number | null
  usedBytes: number | null
  blocked: SubscriptionBlock | null
}

/** The answer of GET /sub/v1/config (and of register and rekey), after its signature has been checked. */
export interface SenConfig {
  rev: string
  rekey: boolean
  endpoints: string[]
  servers: SenServerConfig[]
  /** Absent while the server limits nothing — a plain key's config carries none of these fields at all. */
  limits?: SenLimits
}

/**
 * A master key on this device. Public facts only: the auth key is in the secret store under `authKeyId`,
 * each tunnel's WireGuard keys under the tunnel's id, and the preshared keys with them — none of that is
 * here, which is also why the last config is not kept (it carries the preshared keys).
 */
export interface Subscription {
  id: string
  /** sha256(signPub ‖ secret), hex: recognises the same link pasted twice without keeping the secret. */
  linkId: string
  name: string
  /** Where the link pointed: the fallback when `endpoints` (from the last config) are all unreachable. */
  addrs: SenAddr[]
  tls: boolean
  /** base64 */
  tlsPin?: string
  /** base64 */
  signPub: string
  /** The server's number for this device (X-Sen-Device). */
  device: number
  /** Last `ts` sent; the next one is above it, so a retried request never repeats a signature. */
  lastTs: number
  /** The rev the tunnels were built from. A different one from the server means the settings changed. */
  appliedRev: string
  /** «host:port» from the last config, tried before the link's own addresses. */
  endpoints: string[]
  status: SubscriptionStatus
  checkedAt: number
  /**
   * server id → the tunnel that shows it. `pskHash` (sha256, hex) stands in for the preshared key when the
   * Linux service holds the keys and the app cannot read the old one back to see that it changed.
   */
  tunnels: Record<number, { tunnelId: string; pskHash: string }>
  /** The plan's end and traffic from the last answer that carried them; absent while the server limits nothing. */
  limits?: SenLimits
  /** The MA7 account from the link (`sen://…#ma7_…`), for «Профиль». */
  login?: string
}

/** Where the auth key is kept: the same secret store as the tunnel keys, and the ids the service accepts. */
export const authKeyId = (subId: string): string => `sen-${subId}`

export const newSubscriptionId = (): string => randomUUID()

export function listSubscriptions(): Subscription[] {
  return readData<Subscription[]>(FILE, [])
}

export function getSubscription(id: string): Subscription | undefined {
  return listSubscriptions().find((s) => s.id === id)
}

export function saveSubscription(sub: Subscription): void {
  const all = listSubscriptions()
  const i = all.findIndex((s) => s.id === sub.id)
  if (i === -1) all.push(sub)
  else all[i] = sub
  writeData(FILE, all)
}

export function deleteSubscription(id: string): void {
  writeData(FILE, listSubscriptions().filter((s) => s.id !== id))
}

const ACCOUNTS = 'accounts.json'

/**
 * The MA7 accounts on this computer — at most one: a pasted key of another account takes the previous
 * profile's place. A key brings its login, but the account outlives the key: a key the server has revoked
 * leaves, and «Профиль» stays to say why and to pay. Only «Выйти» (or a replacing key) takes it away.
 */
export function listAccounts(): string[] {
  const saved = readData<unknown>(ACCOUNTS, [])
  return Array.isArray(saved) ? saved.filter((l): l is string => typeof l === 'string') : []
}

export function saveAccounts(logins: string[]): void {
  writeData(ACCOUNTS, [...new Set(logins)])
}
