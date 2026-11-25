import type { RoutingSettings } from './routingRules'

/**
 * Ready-made routing for the help window and docs/routing.md. A test parses every line, so an example cannot
 * go stale when the syntax changes.
 */
export interface RoutingExample {
  title: string
  note?: string
  routing: Pick<RoutingSettings, 'final' | 'through' | 'bypass' | 'block'>
}

export const ROUTING_EXAMPLES: readonly RoutingExample[] = [
  {
    title: 'Через VPN только нужные сайты',
    note: 'Всё остальное идёт напрямую. Поддомены входят сами.',
    routing: {
      final: 'direct',
      through: { sites: ['suffix:youtube.com', 'suffix:googlevideo.com', 'suffix:ifconfig.me'], apps: [] },
      bypass: { sites: [], apps: [] },
      block: { sites: [] }
    }
  },
  {
    title: 'Всё через VPN, кроме российских сайтов',
    note: 'Домены .ru, .su и .рф идут напрямую.',
    routing: {
      final: 'proxy',
      through: { sites: [], apps: [] },
      bypass: { sites: ['regex:\\.(ru|su|xn--p1ai)$'], apps: [] },
      block: { sites: [] }
    }
  },
  {
    title: 'Ozon напрямую',
    note: 'У магазина служебные домены отдельно: картинки и скрипты лежат на ozone.ru, с адреса VPN они не отдаются.',
    routing: {
      final: 'proxy',
      through: { sites: [], apps: [] },
      bypass: { sites: ['suffix:ozon.ru', 'suffix:ozone.ru'], apps: [] },
      block: { sites: [] }
    }
  },
  {
    title: 'Блокировка рекламы и слежки',
    routing: {
      final: 'proxy',
      through: { sites: [], apps: [] },
      bypass: { sites: [], apps: [] },
      block: { sites: ['suffix:doubleclick.net', 'keyword:adservice', 'suffix:ads.example.com'] }
    }
  },
  {
    title: 'Приложения через VPN (Linux)',
    note: 'Только Linux. Остальное идёт напрямую.',
    routing: {
      final: 'direct',
      through: { sites: ['domain:nura.eco'], apps: ['spotify', 'Telegram'] },
      bypass: { sites: [], apps: [] },
      block: { sites: [] }
    }
  },
  {
    title: 'Сети по адресам',
    routing: {
      final: 'proxy',
      through: { sites: [], apps: [] },
      bypass: { sites: ['ip:192.168.0.0/16', 'ip:10.0.0.0/8'], apps: [] },
      block: { sites: ['ip:203.0.113.0/24'] }
    }
  }
]
