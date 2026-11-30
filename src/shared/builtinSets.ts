import { ROUTING_DEFAULTS, sanitizeRouting, type RoutingSettings } from './routingRules'

/** A set that ships with the application: a name and the routing it stands for. */
export interface BuiltinSet {
  name: string
  routing: RoutingSettings
}

/**
 * Russian sites that answer badly from a datacenter: government services that check the region, banks that
 * pin a session to one address, and shops that refuse foreign payment pages. Kept as suffixes — the routing
 * matches `example.ru` and everything under it — and alphabetical inside each group, so a diff says what moved.
 */
export const RUSSIA_SITES: readonly string[] = [
  // Government, taxes, city services
  'edu.gov.ru',
  'fssp.gov.ru',
  'gibdd.ru',
  'gosuslugi.ru',
  'mos.ru',
  'mosreg.ru',
  'nalog.gov.ru',
  'nalog.ru',
  'school.mos.ru',
  'sfr.gov.ru',

  // Banks and payments
  'alfabank.ru',
  'gazprombank.ru',
  'mkb.ru',
  'mtsbank.ru',
  'pochtabank.ru',
  'psbank.ru',
  'rosbank.ru',
  'sberbank.ru',
  'sovcombank.ru',
  'tbank.ru',
  'tinkoff.ru',
  'vtb.ru',
  'yoomoney.ru',

  // Shops and marketplaces
  'apteka.ru',
  'avito.ru',
  'citilink.ru',
  'detmir.ru',
  'dns-shop.ru',
  'eldorado.ru',
  'goldapple.ru',
  'lamoda.ru',
  'leroymerlin.ru',
  'magnit.ru',
  'metro-cc.ru',
  'mvideo.ru',
  'ozon.ru',
  'perekrestok.ru',
  'pyaterochka.ru',
  'samokat.ru',
  'vkusvill.ru',
  'vseinstrumenti.ru',
  'wildberries.ru',
  'youla.ru',

  // Media, cinema, music
  '1tv.ru',
  'afisha.ru',
  'ivi.ru',
  'kinopoisk.ru',
  'kp.ru',
  'lenta.ru',
  'matchtv.ru',
  'more.tv',
  'music.yandex.ru',
  'ntv.ru',
  'okko.tv',
  'rutube.ru',
  'smotrim.ru',
  'start.ru',
  'wink.ru',
  'yandex.ru',
  'yastatic.net',
  'zaochnik.com',

  // Social and mail
  'dzen.ru',
  'habr.com',
  'mail.ru',
  'ok.ru',
  'vk.com',
  'vk.ru',
  'vkvideo.ru',

  // News
  'championat.com',
  'forbes.ru',
  'iz.ru',
  'kommersant.ru',
  'rbc.ru',
  'rg.ru',
  'ria.ru',
  'sports.ru',
  'tass.ru',
  'vedomosti.ru',

  // Telecom and internet
  'beeline.ru',
  'dom.ru',
  'megafon.ru',
  'mts.ru',
  'rt.ru',
  't2.ru',
  'yota.ru',

  // Travel and delivery
  '2gis.ru',
  'aeroflot.ru',
  'delivery-club.ru',
  'ostrovok.ru',
  'rzd.ru',
  's7.ru',
  'tutu.ru',

  // Work and real estate
  'cian.ru',
  'domclick.ru',
  'hh.ru',
  'rabota.ru',
  'superjob.ru'
]


/**
 * Sets that come with the application. «Россия» sends Russian sites straight out and the rest of the world
 * through the tunnel — the usual arrangement for this service, and a starting point a person can edit.
 */
export function builtinSets(): BuiltinSet[] {
  const routing = sanitizeRouting({
    ...ROUTING_DEFAULTS,
    name: 'Россия',
    mode: 'lists',
    bypass: { sites: [...RUSSIA_SITES], apps: [] },
    final: 'proxy'
  })
  return routing ? [{ name: 'Россия', routing }] : []
}
