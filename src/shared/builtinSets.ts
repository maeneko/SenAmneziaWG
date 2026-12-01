import { ROUTING_DEFAULTS, sanitizeRouting, type RoutingSettings } from './routingRules'
import { ROSSIYA_APPS, ROSSIYA_SITES } from './rossiyaSet'

/** A set that ships with the application: a name and the routing it stands for. */
export interface BuiltinSet {
  name: string
  routing: RoutingSettings
}

/**
 * Sets that come with the application. «Россия» sends Russian sites straight out and the rest of the world
 * through the tunnel — the usual arrangement for this service, and a starting point a person can edit. Its
 * list is the one the mobile application ships (`rossiyaSet.ts`), so both screens count the same rules.
 */
export function builtinSets(): BuiltinSet[] {
  const routing = sanitizeRouting({
    ...ROUTING_DEFAULTS,
    name: 'Россия',
    mode: 'lists',
    bypass: { sites: [...ROSSIYA_SITES], apps: [...ROSSIYA_APPS] },
    final: 'proxy'
  })
  return routing ? [{ name: 'Россия', routing }] : []
}
