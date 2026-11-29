import crypto from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { accountName, hasAccessToken } from '../../shared/account'
import { type KeyBindings, type KeyDevices, type MasterKeyPreview, type SubscriptionLimits, type SubscriptionView, type Tunnel, outOfGrace } from '../../shared/types'
import { logMessage } from '../../shared/errorCatalog'
import {
  type SenAddr,
  addrString,
  decodeSenLink,
  generateAuthKey,
  generateWgKeyPair,
  privateKeyFromSeed
} from '../config/senLink'
import { AppError } from '../appError'
import { VpnLinkError } from '../config/vpnLink'
import { listTunnels, loadSecrets, removeSecrets, removeTunnel, saveSecrets, saveTunnel, updateTunnel } from '../store'
import { type SenResponse, type SenServer, type SenRequest, SenError } from './client'
import { configToParsed, parseSenConfig } from './config'
import {
  type SenConfig,
  type SenLimits,
  type SenServerConfig,
  type Subscription,
  authKeyId,
  deleteSubscription,
  getSubscription,
  listAccounts,
  listSubscriptions,
  newSubscriptionId,
  saveAccounts,
  saveSubscription
} from './store'

/** How often every master key is asked for its settings, besides at start, before each connect and on a trigger. */
export const POLL_MS = 15 * 60_000
const FIRST_POLL_MS = 5_000
/** The timer's gap wanders by this much each turn: computers started together do not ask in one second. */
const POLL_JITTER = 0.1
/** A wake, a focus and the timer may follow one another: a key's server is asked no more often than this. */
const POLL_MIN_GAP_MS = 60_000
/** A pasted link is peeked at while the person watches: better no number than a long wait for one. */
const PEEK_MS = 4_000
/** Before a connect the answer is worth having, but not worth keeping the person waiting for. */
const BEFORE_CONNECT_MS = 5_000
/**
 * A refresh already on its way is worth waiting for — it is the answer this connect needs, and a `rekey` in it
 * must land before the tunnel comes up. Past this the connect goes ahead on the saved settings, as it always did.
 */
const BEFORE_CONNECT_BUDGET_MS = 15_000
/** A dead tunnel is fixed by fetching the settings, but not by hammering the server. */
const STALE_RETRY_MS = 2 * 60_000
/**
 * A key's server asked a moment ago has nothing newer to say: a connect within this of the last check spends no
 * request of its own on it (as the Android client does with its master key).
 */
const BEFORE_CONNECT_FRESH_MS = 60_000

/** What the manager needs from the rest of the app; everything else it reaches through the stores. */
export interface SenHost {
  request: (server: SenServer, req: SenRequest) => Promise<SenResponse>
  now: () => number
  version: string
  platform: 'macos' | 'windows' | 'linux'
  deviceId: (signPub: Buffer) => Promise<string>
  deviceName: () => string | Promise<string>
  /** Linux with the keys in the service: it signs, the auth key never comes back to the app. */
  serviceSign?: (id: string, message: string) => Promise<Buffer>
  tunnels: {
    isActive: (id: string) => boolean
    connect: (id: string) => Promise<void>
    disconnect: (id: string) => Promise<void>
    reconnect: () => Promise<void>
    forget: (id: string) => void
    /**
     * A new rev is waiting for a live tunnel: let the tunnel manager decide whether it may be brought up again
     * now (it knows about a running operation, the throttle and the limit of attempts) and do it.
     */
    reconnectForSettings: (id: string, reason: string, delayMs?: number) => boolean
  }
  log: { info: (m: string) => void; warn: (m: string) => void }
  /** The list or a status changed: push the state to the window. */
  changed: () => void
}

/** A master key the server revoked for good, and when this computer heard of it: for a notice on the main screen. */
export interface RevokedKey {
  id: string
  name: string
  at: number
}

/** `rekeyed`: applied, and the device key was replaced too — a running tunnel of it cannot go on. */
type Outcome = 'same' | 'pending' | 'applied' | 'rekeyed'

const sha = (data: string | Buffer): string => crypto.createHash('sha256').update(data).digest('hex')
const b64 = (b: Buffer): string => b.toString('base64')
/** A lone server is called by its own name; among several, each is marked with the key's name too. */
const tunnelName = (keyName: string, servers: SenServerConfig[], s: SenServerConfig): string =>
  servers.length > 1 ? `${keyName} · ${s.name}` : s.name

/** The stored limits for the window: seconds become ms there, the rest goes through as the server sent it. */
const viewLimits = (l: SenLimits): SubscriptionLimits => ({
  expiresAt: l.expiresAt === null ? null : l.expiresAt * 1000,
  limitBytes: l.limitBytes,
  usedBytes: l.usedBytes,
  blocked: l.blocked
})

function parseHostPort(text: string): SenAddr | null {
  const i = text.lastIndexOf(':')
  const port = Number(text.slice(i + 1))
  const host = text.slice(0, i).replace(/^\[|\]$/g, '')
  return i > 0 && host && Number.isInteger(port) && port > 0 && port < 65536 ? { host, port } : null
}

/** The journal's words for a key past the grace, after its name. */
const offGrace = 'нет связи с сервером ключа больше 3 дней — его серверы не работают, пока он не ответит'

const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | undefined> =>
  Promise.race([p, sleep(ms, undefined, { ref: false })])

export class SenManager {
  /** Master keys whose server has newer settings than a running tunnel uses, and the rev of those settings. */
  private readonly pending = new Map<string, string>()
  /** The rev an automatic reconnect was already tried for: one attempt per revision, not one per poll. */
  private readonly autoRev = new Map<string, string>()
  /** One exchange with a given master key at a time: a refresh must not interleave with a rekey. */
  private readonly locks = new Map<string, Promise<unknown>>()
  /** This key's settings exchange that is running right now, if any: a poll must not add another. */
  private readonly inFlight = new Map<string, Promise<Outcome | 'failed'>>()
  /** When the server was last asked for this key by a poll, whatever the answer. */
  private readonly lastPoll = new Map<string, number>()
  private readonly lastStaleTry = new Map<string, number>()
  /** Keys taken off this computer after a 410, since the start: the record itself is gone with them. */
  private readonly revokedKeys: RevokedKey[] = []
  private timers: NodeJS.Timeout[] = []
  private pollTimer: NodeJS.Timeout | null = null

  constructor(private readonly host: SenHost) {}

  // ── For the window ──────────────────────────────────────────────────────

  views(): SubscriptionView[] {
    return listSubscriptions().map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      pendingRev: this.pending.has(s.id),
      plain: !s.tls,
      checkedAt: s.checkedAt,
      ...(s.login ? { login: s.login } : {}),
      ...(s.limits ? { limits: viewLimits(s.limits) } : {})
    }))
  }

  /** The MA7 accounts for «Профиль»: the ones kept, and any a key names (a key from before they were kept). */
  accounts(): string[] {
    return [...new Set([...listAccounts(), ...listSubscriptions().flatMap((s) => (s.login ? [s.login] : []))])]
  }

  /** The keys revoked since the start, newest last. */
  revoked(): RevokedKey[] {
    return [...this.revokedKeys]
  }

  /** Reads a link and says what is in it; nothing is sent, so no device slot is spent. */
  preview(link: string): MasterKeyPreview {
    const l = decodeSenLink(link)
    return { name: l.name, address: addrString(l.addrs[0]), tls: l.tls }
  }

  // ── Adding and removing ─────────────────────────────────────────────────

  /**
   * How many of the key's slots are taken, asked before anything is registered — for the window that shows a
   * pasted link. Null when the server cannot say (an older one) or does not answer soon: the window then has
   * nothing to show, and the key can still be added.
   */
  async peek(link: string): Promise<KeyBindings | null> {
    const l = decodeSenLink(link)
    try {
      const res = await this.host.request(
        { addrs: l.addrs, tls: l.tls, tlsPin: l.tlsPin, signPub: l.signPub },
        { method: 'POST', path: '/sub/v1/peek', body: { sub: l.secret.toString('base64url') }, version: this.host.version, timeoutMs: PEEK_MS }
      )
      const { devices, device_limit: limit } = res.data
      return Number.isInteger(devices) && Number.isInteger(limit) && (limit as number) > 0
        ? { used: devices as number, limit: limit as number }
        : null
    } catch {
      return null
    }
  }

  /**
   * Registers this computer with the master key: it makes its own WireGuard and auth keys, sends only the
   * public halves, and gets the servers back. Returns the first one.
   */
  async import(link: string): Promise<{ tunnel: Tunnel; bindings?: KeyBindings }> {
    const l = decodeSenLink(link)
    const linkId = sha(Buffer.concat([l.signPub, l.secret]))
    const known = listSubscriptions().find((s) => s.linkId === linkId)
    if (known) {
      // The same link again, now with the account after «#» (or its access token): nothing to register, only
      // the login to take.
      const first = listTunnels().find((t) => t.source?.subId === known.id)
      const login = l.login ? this.resolveLogin(l.login) : undefined
      if (!login || login === known.login || !first) throw new VpnLinkError('KEY-14')
      saveSubscription({ ...known, login })
      this.adoptAccount(login)
      this.host.log.info(`Мастер-ключ «${known.name}»: привязан аккаунт MA7`)
      this.host.changed()
      return { tunnel: first }
    }

    const id = newSubscriptionId()
    const login = l.login ? this.resolveLogin(l.login) : undefined
    const wg = generateWgKeyPair()
    const auth = generateAuthKey()
    // Before anything is sent: no place to keep the key means no point in taking a slot.
    await saveSecrets(authKeyId(id), { privateKey: b64(auth.seed) })

    const server: SenServer = { addrs: l.addrs, tls: l.tls, tlsPin: l.tlsPin, signPub: l.signPub }
    const authKey = privateKeyFromSeed(auth.seed)
    let ts = 0
    let device = -1
    const saved: string[] = []
    try {
      const res = await this.host.request(server, {
        method: 'POST',
        path: '/sub/v1/register',
        body: {
          sub: l.secret.toString('base64url'),
          device_id: await this.host.deviceId(l.signPub),
          device_name: await this.host.deviceName(),
          platform: this.host.platform,
          pub_key: wg.publicKey,
          auth_pub: auth.pub.toString('base64url'),
          version: this.host.version
        },
        sign: async (m) => crypto.sign(null, Buffer.from(m, 'utf8'), authKey),
        nextTs: () => (ts = Math.max(Math.floor(this.host.now() / 1000), ts + 1)),
        version: this.host.version
      })
      if (!Number.isInteger(res.data.device)) throw new VpnLinkError('KEY-03', undefined, 'нет номера устройства')
      device = res.data.device as number
      const cfg = parseSenConfig(res.data.config)
      if (!cfg.servers.length) throw new VpnLinkError('KEY-15')

      const name = l.name || cfg.servers[0].name
      const tunnels: Subscription['tunnels'] = {}
      for (const s of cfg.servers) {
        const parsed = configToParsed(s, wg.privateKey, tunnelName(name, cfg.servers, s))
        parsed.tunnel.source = { kind: 'sen', subId: id, serverId: s.id }
        await saveTunnel(parsed)
        saved.push(parsed.tunnel.id)
        tunnels[s.id] = { tunnelId: parsed.tunnel.id, pskHash: sha(s.psk) }
      }
      saveSubscription({
        id,
        linkId,
        name,
        addrs: l.addrs,
        tls: l.tls,
        tlsPin: l.tlsPin ? b64(l.tlsPin) : undefined,
        signPub: b64(l.signPub),
        device,
        lastTs: ts,
        appliedRev: cfg.rev,
        endpoints: cfg.endpoints,
        status: 'ok',
        checkedAt: this.host.now(),
        tunnels,
        ...(cfg.limits ? { limits: cfg.limits } : {}),
        ...(login ? { login } : {})
      })
      if (login) this.adoptAccount(login)
      this.host.log.info(`Добавлен мастер-ключ «${name}»: серверов ${cfg.servers.length}, устройство ${device}`)
      const tunnel = listTunnels().find((t) => t.id === saved[0]) as Tunnel
      // The register answer says how many slots are taken, for the window to show the one just used. A server
      // that does not say (an older one) is not a failure: the window just has no bar to show.
      const used = res.data.devices
      const limit = res.data.device_limit
      const bindings: KeyBindings | undefined =
        Number.isInteger(used) && Number.isInteger(limit) && (limit as number) > 0
          ? { used: used as number, limit: limit as number }
          : undefined
      return { tunnel, bindings }
    } catch (err) {
      // Whatever was half done comes back out, and the slot the server may have given goes back too.
      for (const t of saved) await removeTunnel(t).catch(() => {})
      await removeSecrets(authKeyId(id)).catch(() => {})
      if (device >= 0) {
        await withTimeout(
          this.host
            .request(server, {
              method: 'DELETE',
              path: '/sub/v1/device',
              device,
              sign: async (m) => crypto.sign(null, Buffer.from(m, 'utf8'), authKey),
              nextTs: () => (ts = Math.max(Math.floor(this.host.now() / 1000), ts + 1)),
              version: this.host.version
            })
            .catch(() => {}),
          BEFORE_CONNECT_MS
        )
      }
      throw err
    }
  }

  /**
   * «Профиль» → «Выйти»: the account leaves this computer, and the keys that name it stop naming it. The keys,
   * their servers and the binding of this device stay; pasting the link with «#login» again brings it back.
   */
  logout(login: string): void {
    const kept = listAccounts()
    if (kept.includes(login)) saveAccounts(kept.filter((l) => l !== login))
    const named = listSubscriptions().filter((s) => s.login === login)
    for (const sub of named) {
      const { login: _gone, ...rest } = sub
      saveSubscription(rest)
      this.host.log.info(`Мастер-ключ «${sub.name}»: аккаунт MA7 отвязан от приложения`)
    }
    this.host.changed()
  }

  /**
   * «Отвязать»: the server forgets this device (best effort), and the servers and keys leave this computer.
   * The account the key named stays in «Профиль».
   */
  async removeSubscription(id: string): Promise<void> {
    const sub = getSubscription(id)
    if (!sub) return
    if (Object.values(sub.tunnels).some((t) => this.host.tunnels.isActive(t.tunnelId))) {
      throw new AppError('TUN-03')
    }
    await this.locked(id, async () => {
      if (sub.status !== 'revoked') {
        const released = await withTimeout(
          this.call(sub, 'DELETE', '/sub/v1/device').then(
            () => true,
            () => false
          ),
          BEFORE_CONNECT_MS
        )
        if (!released) this.host.log.warn(`Сервер не подтвердил отвязку устройства «${sub.name}» — слот можно освободить в панели`)
      }
      await this.takeOff(sub)
      this.host.log.info(`Удалён мастер-ключ «${sub.name}»`)
    })
    this.host.changed()
  }

  /** «Ключ»: who else is bound to this master key. Read-only; a device can only unbind itself. */
  async devices(id: string): Promise<KeyDevices> {
    const sub = getSubscription(id)
    if (!sub) throw new AppError('KEY-16')
    let data: Record<string, unknown>
    try {
      data = (await this.locked(id, () => this.call(sub, 'GET', '/sub/v1/devices'))).data
    } catch (err) {
      if (err instanceof SenError && (err.code === 'unauthorized' || err.code === 'revoked')) await this.failed(sub, err)
      // A server from before the tab has no such route, and says «not found» to it.
      if (err instanceof SenError && err.code === 'not_found') {
        throw new AppError('KEY-17')
      }
      throw err
    }
    if (!Array.isArray(data.devices)) throw new SenError('bad_response', 'devices')
    const num = (v: unknown): number | null => (Number.isFinite(v) ? (v as number) : null)
    const devices = (data.devices as unknown[]).flatMap((d) => {
      const r = d as Record<string, unknown>
      const dev = num(r?.id)
      if (dev === null) return []
      return [{
        id: dev,
        name: typeof r.name === 'string' ? r.name : '',
        platform: typeof r.platform === 'string' ? r.platform : '',
        version: typeof r.version === 'string' ? r.version : '',
        createdAt: num(r.created_at) ?? 0,
        lastSeen: num(r.last_seen),
        // The server says who asked; the device number this computer holds is the same fact, twice told.
        current: r.current === true || dev === sub.device
      }]
    })
    this.host.changed()
    return { limit: num(data.device_limit) ?? devices.length, devices }
  }

  // ── Keeping the settings current ────────────────────────────────────────

  /**
   * Asks the server for the settings and applies what changed. `force`: a connection is about to be made
   * (or remade) anyway, so a running tunnel of this key may be updated too. Never throws: the outcome is
   * the subscription's status.
   */
  async refresh(id: string, opts: { force?: boolean } = {}): Promise<Outcome | 'failed'> {
    const settings = this.locked(id, async (): Promise<Outcome | 'failed'> => {
      const sub = getSubscription(id)
      if (!sub) return 'failed'
      try {
        const res = await this.call(sub, 'GET', '/sub/v1/config')
        const outcome = await this.apply(id, parseSenConfig(res.data.config), opts.force === true)
        this.patch(id, { status: 'ok', checkedAt: this.host.now() })
        return outcome
      } catch (err) {
        await this.failed(sub, err)
        return 'failed'
      }
    })
    // Named in the same tick it starts, and only until the settings are applied: a poll that follows sees this
    // key's one exchange and adds nothing, and a connect waits for it instead of asking behind it. What comes
    // after the lock — a reconnect — is not part of the exchange, so a connect it causes does not wait on itself.
    this.inFlight.set(id, settings)
    let result: Outcome | 'failed' = 'failed'
    try {
      result = await settings
      this.host.changed()
      // Outside the lock: reconnecting comes back here for the settings (beforeConnect). A forced refresh is
      // part of a connect that is being made anyway, and leaves that to its caller. A rekey is already applied,
      // so the connect hook finds this exchange finished and adds no request of its own.
      if (result === 'rekeyed' && !opts.force) await this.host.tunnels.reconnect().catch(() => {})
      if (result === 'failed' && !opts.force) await this.lapse(id)
    } finally {
      if (this.inFlight.get(id) === settings) this.inFlight.delete(id)
    }
    // A pending rev was not applied to the running tunnel, so the reconnect must not start while inFlight still
    // points at this exchange: its connect hook has to make the forced refresh that applies the new rev first.
    if (result === 'pending' && !opts.force) this.autoApplyPending(id)
    return result
  }

  /**
   * A rev the server sent cannot be applied to the live tunnel. Reconnecting is usually what the person would
   * do next, so it is done here: once per rev, and only for a tunnel that is up and idle (the tunnel manager
   * checks that, along with the 60 s throttle and the three-in-a-row limit). A refused or failed attempt leaves
   * the usual path: the notice stays, and the next manual connect applies the settings.
   */
  private autoApplyPending(id: string): void {
    const rev = this.pending.get(id)
    if (rev === undefined || this.autoRev.get(id) === rev) return
    const sub = getSubscription(id)
    if (!sub) return
    const running = Object.values(sub.tunnels).find((t) => this.host.tunnels.isActive(t.tunnelId))
    if (!running) return
    this.autoRev.set(id, rev)
    this.host.tunnels.reconnectForSettings(
      running.tunnelId,
      `мастер-ключ «${sub.name}»: сервер обновил настройки (rev ${rev})`
    )
  }

  /**
   * The poll found the key's server silent past the grace: its running server goes down. On Windows and Linux the
   * tunnel may be what blocks the request, so the server is asked once more without it, and the tunnel comes back
   * up if it answers. A connect under way is refused in beforeConnect instead.
   */
  private async lapse(id: string): Promise<void> {
    const sub = getSubscription(id)
    if (!sub || sub.status === 'revoked' || !outOfGrace(sub.checkedAt, this.host.now())) return
    const running = Object.values(sub.tunnels).find((t) => this.host.tunnels.isActive(t.tunnelId))
    if (!running) return
    await this.host.tunnels.disconnect(running.tunnelId).catch(() => {})
    if (this.host.platform !== 'macos' && (await this.refresh(id, { force: true })) !== 'failed') {
      if (getSubscription(id)) await this.host.tunnels.connect(running.tunnelId).catch(() => {})
      return
    }
    this.patch(id, { status: 'offline' })
    this.host.changed()
    this.host.log.warn(logMessage('KEY-21', `Мастер-ключ «${sub.name}»: ${offGrace}`))
  }

  private async failed(sub: Subscription, err: unknown): Promise<void> {
    const message = err instanceof Error ? err.message : String(err)
    if (err instanceof SenError && err.code === 'revoked') {
      // 410 is final (the device ids are never reused): the peer is off the servers, the key cannot come back.
      // Its servers leave this computer; the account, if the key named one, stays for «Профиль».
      for (const t of Object.values(sub.tunnels)) {
        if (this.host.tunnels.isActive(t.tunnelId)) await this.host.tunnels.disconnect(t.tunnelId).catch(() => {})
      }
      // Still up (a connect is under way and the tunnels cannot be touched): not pulled out from under the person.
      // The key shows as revoked, and «Проверить снова» hears the 410 again and finishes this.
      if (Object.values(sub.tunnels).some((t) => this.host.tunnels.isActive(t.tunnelId))) {
        this.patch(sub.id, { status: 'revoked', checkedAt: this.host.now() })
        this.host.log.warn(`Мастер-ключ «${sub.name}» отозван: сервер удалил это устройство`)
        return
      }
      await this.takeOff(sub)
      this.revokedKeys.push({ id: sub.id, name: sub.name, at: this.host.now() })
      this.host.log.warn(`Мастер-ключ «${sub.name}» отозван: сервер удалил это устройство. Его серверы убраны с компьютера`)
      return
    }
    // Possibly the clock (the signature is out of its window), so the key and its servers stay.
    if (err instanceof SenError && (err.code === 'unauthorized' || err.code === 'not_found')) {
      this.patch(sub.id, { status: 'revoked', checkedAt: this.host.now() })
      this.host.log.warn(
        `Мастер-ключ «${sub.name}»: сервер не узнаёт это устройство (отозвано в панели, а если нет — проверьте время на компьютере)`
      )
      return
    }
    // A tunnel that is up may well be cutting this very request off (Windows blocks all but the tunnel),
    // so a failure then says nothing about the server.
    const running = Object.values(sub.tunnels).some((t) => this.host.tunnels.isActive(t.tunnelId))
    if (!running) this.patch(sub.id, { status: 'offline' })
    this.host.log.warn(`Мастер-ключ «${sub.name}»: не удалось получить настройки — ${message}`)
  }

  /**
   * Brings the tunnels of the key to the config the server just sent. A running tunnel is left alone when
   * the handshake is alive: the person keeps their connection, and the new settings wait for the next one.
   */
  private async apply(id: string, incoming: SenConfig, force: boolean): Promise<Outcome> {
    let cfg = incoming
    const sub = getSubscription(id) as Subscription
    const own = (serverId: number) => sub.tunnels[serverId]
    const running = Object.values(sub.tunnels).some((t) => this.host.tunnels.isActive(t.tunnelId))

    // Kept before the early return on an unchanged rev: `used_bytes` grows while the rev stays, so a refresh must
    // still update it. An answer without the block clears the stored one — the server stopped limiting the key,
    // or is older than the feature.
    this.patch(id, { limits: incoming.limits })

    const known = new Set(cfg.servers.map((s) => s.id))
    const vanished = Object.keys(sub.tunnels).map(Number).filter((n) => !known.has(n))

    if (cfg.rev === sub.appliedRev && !cfg.rekey) {
      await this.sweep(id, vanished)
      this.patch(id, { endpoints: cfg.endpoints })
      this.pending.delete(id)
      return 'same'
    }
    // A rekey cannot wait: the server has asked for a new key, and holding on to the old one helps no one.
    if (running && !force && !cfg.rekey) {
      this.pending.set(id, cfg.rev)
      this.patch(id, { endpoints: cfg.endpoints })
      this.host.log.info(`Мастер-ключ «${sub.name}»: сервер обновил настройки — они применятся при следующем подключении`)
      return 'pending'
    }

    const first = Object.values(sub.tunnels)[0]
    const current = first ? loadSecrets(first.tunnelId) : null
    let privateKey = current && !current.heldByService ? current.privateKey : null
    const pskChanged = cfg.servers.some((s) => !own(s.id) || own(s.id).pskHash !== sha(s.psk))

    let rekeyed = false
    // The keys held by the service never come back, so a preshared key or a new server (both need the
    // private key written alongside) is a reason to make a new pair, as the server's own rekey allows.
    if (cfg.rekey || (pskChanged && privateKey === null)) {
      const pair = generateWgKeyPair()
      const res = await this.call(sub, 'POST', '/sub/v1/rekey', { pub_key: pair.publicKey })
      cfg = parseSenConfig(res.data.config)
      // The rekey answer is the newer word on the plan; the limits of the config that asked for it are not kept.
      this.patch(id, { limits: cfg.limits })
      privateKey = pair.privateKey
      rekeyed = true
    }

    const tunnels: Subscription['tunnels'] = {}
    for (const s of cfg.servers) {
      const existing = own(s.id)
      // With no private key in hand the tunnel is only rebuilt for its parameters; its keys are not touched.
      const parsed = configToParsed(s, privateKey ?? crypto.randomBytes(32).toString('base64'), tunnelName(sub.name, cfg.servers, s))
      parsed.tunnel.source = { kind: 'sen', subId: id, serverId: s.id }
      const pskHash = sha(s.psk)
      if (existing) {
        parsed.tunnel.id = existing.tunnelId
        const keysChanged = rekeyed || existing.pskHash !== pskHash
        await updateTunnel(parsed.tunnel, keysChanged ? parsed.secrets : undefined)
      } else {
        await saveTunnel(parsed)
      }
      tunnels[s.id] = { tunnelId: parsed.tunnel.id, pskHash }
    }
    for (const n of vanished) if (own(n)) tunnels[n] = own(n)
    this.patch(id, { appliedRev: cfg.rev, endpoints: cfg.endpoints, tunnels })
    await this.sweep(id, vanished)
    this.pending.delete(id)
    this.host.log.info(`Мастер-ключ «${sub.name}»: настройки обновлены${rekeyed ? ', ключ устройства заменён' : ''}`)

    return rekeyed && running ? 'rekeyed' : 'applied'
  }

  /** Servers the key no longer has: their cards go, once they are not the running tunnel. */
  private async sweep(id: string, vanished: number[]): Promise<void> {
    const sub = getSubscription(id) as Subscription
    const tunnels = { ...sub.tunnels }
    for (const n of vanished) {
      const t = tunnels[n]
      if (!t || this.host.tunnels.isActive(t.tunnelId)) continue
      await removeTunnel(t.tunnelId).catch(() => {})
      this.host.tunnels.forget(t.tunnelId)
      delete tunnels[n]
    }
    if (Object.keys(tunnels).length !== Object.keys(sub.tunnels).length) this.patch(id, { tunnels })
  }

  // ── Hooks of the tunnel manager ─────────────────────────────────────────

  /**
   * Before a connect: the newest settings, if the server answers quickly; otherwise the ones already saved — unless
   * the server has been silent past the grace, and then the connect is refused (KEY-21).
   */
  async beforeConnect(tunnelId: string): Promise<void> {
    const subId = listTunnels().find((t) => t.id === tunnelId)?.source?.subId
    const sub = subId ? getSubscription(subId) : undefined
    if (!sub || sub.status === 'revoked') return
    // A poll may already have this key's answer on the way: it is the same request, so wait for it rather than
    // put a second one behind it. That is what lets a `rekey` reach this connect before the tunnel comes up
    // with the old key; a server that does not answer in the budget means the connect goes on what is saved.
    const running = this.inFlight.get(sub.id)
    // Nothing on the way, and the server was asked less than a minute ago: that answer is the current settings,
    // so the connect asks nothing more. The grace rule below still has the last word on it.
    const justChecked = !running && this.host.now() - sub.checkedAt < BEFORE_CONNECT_FRESH_MS
    if (running) await withTimeout(running.then(() => undefined, () => undefined), BEFORE_CONNECT_BUDGET_MS)
    else if (!justChecked) await withTimeout(this.refresh(sub.id, { force: true }), BEFORE_CONNECT_MS)
    const now = getSubscription(sub.id)
    if (now && now.status !== 'revoked' && outOfGrace(now.checkedAt, this.host.now())) {
      throw new AppError('KEY-21', undefined, `Мастер-ключ «${now.name}»`)
    }
  }

  /**
   * The handshake of a master key's tunnel is gone (or never came). The usual reason is that the server's
   * settings changed under it, so fetch them. When the tunnel itself is what blocks the request (Windows,
   * Linux), it is taken down for that one exchange.
   */
  async onStale(tunnelId: string): Promise<void> {
    const subId = listTunnels().find((t) => t.id === tunnelId)?.source?.subId
    const sub = subId ? getSubscription(subId) : undefined
    if (!sub || sub.status === 'revoked') return
    const now = this.host.now()
    if (now - (this.lastStaleTry.get(sub.id) ?? 0) < STALE_RETRY_MS) return
    this.lastStaleTry.set(sub.id, now)

    const outcome = await this.refresh(sub.id, { force: true })
    // Revoked for good, and gone along with its tunnels: nothing left to bring back up.
    if (!getSubscription(sub.id)) return
    if (outcome === 'failed' && this.host.platform !== 'macos') {
      // On macOS the route to the server stays outside the tunnel, so a failure there is a real one.
      this.host.log.info(`Мастер-ключ «${sub.name}»: туннель мешает запросу настроек — отключаю его на время запроса`)
      await this.host.tunnels.disconnect(tunnelId)
      await this.refresh(sub.id, { force: true })
      if (getSubscription(sub.id)) await this.host.tunnels.connect(tunnelId).catch(() => {})
    } else if (outcome === 'applied' || outcome === 'rekeyed') {
      await this.host.tunnels.reconnect().catch(() => {})
    }
  }

  // ── Timers ──────────────────────────────────────────────────────────────

  /**
   * Asks every key's server for its settings now: the timer, a window coming forward, the computer waking, the
   * network coming back. A key is asked at most once a minute and never while an exchange with it is under way,
   * so several triggers in a row cost one request. `reason` is the journal's word for what caused it, and only
   * a request actually sent is written there.
   */
  async pollNow(reason: string): Promise<void> {
    const now = this.host.now()
    const asked: string[] = []
    const runs: Promise<Outcome | 'failed'>[] = []
    for (const sub of listSubscriptions()) {
      if (sub.status === 'revoked') continue
      if (this.inFlight.has(sub.id)) continue
      if (now - (this.lastPoll.get(sub.id) ?? 0) < POLL_MIN_GAP_MS) continue
      this.lastPoll.set(sub.id, now)
      asked.push(`«${sub.name}»`)
      runs.push(this.refresh(sub.id))
    }
    if (asked.length) this.host.log.info(`Обновление мастер-ключей (${reason}): ${asked.join(', ')}`)
    await Promise.allSettled(runs)
  }

  start(): void {
    this.timers = [setTimeout(() => this.turn(), FIRST_POLL_MS).unref()]
  }

  /** The timer's own turn, with a fresh gap every time: a fixed `setInterval` would ask at the same second forever. */
  private turn(): void {
    void this.pollNow('плановая проверка')
    const spread = POLL_MS * POLL_JITTER
    this.pollTimer = setTimeout(() => this.turn(), Math.round(POLL_MS - spread + Math.random() * spread * 2))
    this.pollTimer.unref()
  }

  dispose(): void {
    for (const t of this.timers) {
      clearTimeout(t)
      clearInterval(t)
    }
    if (this.pollTimer) clearTimeout(this.pollTimer)
    this.pollTimer = null
    this.timers = []
  }

  // ── Plumbing ────────────────────────────────────────────────────────────

  /** The servers, keys and record of a master key leave this computer; the account it named is kept. */
  private async takeOff(sub: Subscription): Promise<void> {
    for (const t of Object.values(sub.tunnels)) {
      await removeTunnel(t.tunnelId).catch(() => {})
      this.host.tunnels.forget(t.tunnelId)
    }
    await removeSecrets(authKeyId(sub.id)).catch(() => {})
    if (sub.login) this.keepAccount(sub.login)
    deleteSubscription(sub.id)
    this.pending.delete(sub.id)
    this.autoRev.delete(sub.id)
  }

  /** Remembers the account, once: a login with an access token takes the place of the same one without. */
  private keepAccount(login: string): void {
    const kept = listAccounts()
    if (kept.includes(login)) return
    const name = accountName(login)
    if (!hasAccessToken(login) && kept.some((l) => accountName(l) === name)) return
    saveAccounts([...kept.filter((l) => accountName(l) !== name), login])
  }

  /**
   * The login a pasted link brings. An old link without the access token gets the one another key of the same
   * account already has: the token belongs to the account, not to the key.
   */
  private resolveLogin(login: string): string {
    if (hasAccessToken(login)) return login
    const known = [...listAccounts(), ...listSubscriptions().flatMap((s) => (s.login ? [s.login] : []))]
    return known.find((l) => accountName(l) === login && hasAccessToken(l)) ?? login
  }

  /**
   * The account of a pasted link is kept, and other master keys of the same account take its login too — so a
   * newer link (with a token, or a new token) does not leave two «Профиль» sections for one account. This
   * computer holds one profile: a key of another account takes its place, and the previous one leaves («Выйти»
   * without asking) — its keys stop naming it, and its card goes from «Профиль».
   */
  private adoptAccount(login: string): void {
    const name = accountName(login)
    const had = [...new Set([...listAccounts(), ...listSubscriptions().flatMap((s) => (s.login ? [s.login] : []))])]
    for (const left of had.filter((l) => accountName(l) !== name)) {
      for (const s of listSubscriptions()) {
        if (!s.login || accountName(s.login) !== accountName(left)) continue
        const { login: _gone, ...rest } = s
        saveSubscription(rest)
        this.host.log.info(`Мастер-ключ «${s.name}»: аккаунт MA7 отвязан от приложения`)
      }
    }
    for (const s of listSubscriptions()) {
      if (s.login && s.login !== login && accountName(s.login) === name) saveSubscription({ ...s, login })
    }
    saveAccounts([login])
    if (had.some((l) => accountName(l) !== name)) {
      this.host.log.info(`Профиль MA7 заменён: теперь на этом компьютере аккаунт ${name}`)
    }
  }

  private locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(id) ?? Promise.resolve()).then(fn, fn)
    this.locks.set(id, run.catch(() => {}))
    return run
  }

  private patch(id: string, patch: Partial<Subscription>): void {
    const sub = getSubscription(id)
    if (sub) saveSubscription({ ...sub, ...patch })
  }

  /** Signs with the auth key: here, or in the Linux service when it is the one holding it. */
  private async sign(id: string, message: string): Promise<Buffer> {
    const secrets = loadSecrets(authKeyId(id))
    if (!secrets) throw new SenError('unauthorized', 'ключ устройства не найден', 'KEY-18')
    if (secrets.heldByService) {
      if (!this.host.serviceSign) throw new SenError('unauthorized', 'служба SenAWG недоступна', 'SVC-10')
      return this.host.serviceSign(authKeyId(id), message)
    }
    return crypto.sign(null, Buffer.from(message, 'utf8'), privateKeyFromSeed(Buffer.from(secrets.privateKey, 'base64')))
  }

  private call(sub: Subscription, method: SenRequest['method'], path: string, body?: unknown): Promise<SenResponse> {
    const fromConfig = sub.endpoints.map(parseHostPort).filter((a): a is SenAddr => a !== null)
    const seen = new Set<string>()
    const addrs = [...fromConfig, ...sub.addrs].filter((a) => !seen.has(addrString(a)) && !!seen.add(addrString(a)))
    return this.host.request(
      {
        addrs,
        tls: sub.tls,
        tlsPin: sub.tlsPin ? Buffer.from(sub.tlsPin, 'base64') : undefined,
        signPub: Buffer.from(sub.signPub, 'base64')
      },
      {
        method,
        path,
        body,
        device: sub.device,
        version: this.host.version,
        sign: (m) => this.sign(sub.id, m),
        // Saved before it is sent: a request that died halfway may still have reached the server.
        nextTs: () => {
          const cur = getSubscription(sub.id) as Subscription
          const ts = Math.max(Math.floor(this.host.now() / 1000), cur.lastTs + 1)
          saveSubscription({ ...cur, lastTs: ts })
          return ts
        }
      }
    )
  }
}
