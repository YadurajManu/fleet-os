/**
 * The App Store catalog.
 *
 * Every entry was deployed through Fleet and used before it was listed. Two
 * rules keep it that way: versions are pinned, so an app that worked when it
 * was checked is the one people get, and nothing is listed that would put an
 * unauthenticated control panel on a public URL.
 *
 * Images must publish linux/amd64 and linux/arm64, run with their default
 * command, and keep all their state under one directory.
 */

export const CATEGORIES = [
  'Websites',
  'Automation',
  'Monitoring',
  'Analytics',
  'Productivity',
  'Developer tools',
  'Data',
  'Security',
] as const

/** What an app's configuration can refer to once its name is known. */
export type InstallValues = {
  url: string
  host: string
  email: string
  /** A generated value, by the key it was declared under. */
  secret: (key: string) => string
  /** A connection detail of the app's own database. */
  db: (field: 'host' | 'port' | 'name' | 'user' | 'password') => string
}

/** How somebody gets into the app the first time. */
export type FirstLogin =
  /** Fleet generates the password and shows it once. */
  | { kind: 'generated'; username: string; secret: string }
  /** The first person to open it creates the administrator. */
  | { kind: 'first-visit' }
  /** The image ships with a fixed login that has to be changed. */
  | { kind: 'default'; username: string; password: string }
  | { kind: 'none' }

export type StoreApp = {
  slug: string
  name: string
  tagline: string
  description: string
  category: (typeof CATEGORIES)[number]
  website: string
  image: string
  port: number
  health: string
  ramMb: number
  /** Where the app keeps its data. Absent when it keeps none. */
  data?: string
  database?: { engine: string; ramMb: number }
  /** Generated once per install and stored in the fleet's secret store. */
  secrets?: string[]
  env?: (v: InstallValues) => Record<string, string>
  login: FirstLogin
  /** What to do once it is running. */
  next: string
}

export const APPS: StoreApp[] = [
  {
    slug: 'wordpress',
    name: 'WordPress',
    tagline: 'Build a website, blog or shop',
    description: 'The most widely used website builder, with themes and plugins for almost anything. Comes with its own MariaDB database.',
    category: 'Websites',
    website: 'https://wordpress.org',
    image: 'wordpress:7.2-apache',
    port: 80,
    health: '/',
    ramMb: 512,
    data: '/var/www/html',
    database: { engine: 'mariadb@11', ramMb: 384 },
    env: (v) => ({
      WORDPRESS_DB_HOST: `${v.db('host')}:${v.db('port')}`,
      WORDPRESS_DB_NAME: v.db('name'),
      WORDPRESS_DB_USER: v.db('user'),
      WORDPRESS_DB_PASSWORD: v.db('password'),
    }),
    login: { kind: 'first-visit' },
    next: 'Open it, choose a language, then name your site and create your administrator.',
  },
  {
    slug: 'ghost',
    name: 'Ghost',
    tagline: 'Publish a blog or newsletter',
    description: 'A fast, focused publishing platform with a clean editor and memberships. Comes with its own MySQL database.',
    category: 'Websites',
    website: 'https://ghost.org',
    image: 'ghost:6.85.2-alpine',
    port: 2368,
    health: '/',
    ramMb: 512,
    data: '/var/lib/ghost/content',
    database: { engine: 'mysql@8', ramMb: 768 },
    env: (v) => ({
      url: v.url,
      database__client: 'mysql',
      database__connection__host: v.db('host'),
      database__connection__port: v.db('port'),
      database__connection__user: v.db('user'),
      database__connection__password: v.db('password'),
      database__connection__database: v.db('name'),
      // Ghost emails a code to every new device. Without a mail server that
      // code never arrives, and the owner is locked out of their own site.
      security__staffDeviceVerification: 'false',
    }),
    login: { kind: 'first-visit' },
    next: 'Open it and add /ghost to the address to create your administrator.',
  },
  {
    slug: 'n8n',
    name: 'n8n',
    tagline: 'Automate work between your apps',
    description: 'Connect hundreds of services with visual workflows, schedules and webhooks, and add code where you need it.',
    category: 'Automation',
    website: 'https://n8n.io',
    image: 'n8nio/n8n:3.8.5',
    port: 5678,
    health: '/healthz',
    ramMb: 1024,
    data: '/home/node/.n8n',
    env: (v) => ({
      N8N_HOST: v.host,
      N8N_PROTOCOL: 'https',
      N8N_EDITOR_BASE_URL: v.url,
      WEBHOOK_URL: `${v.url}/`,
      N8N_PROXY_HOPS: '1',
    }),
    login: { kind: 'first-visit' },
    next: 'Open it and create the owner account.',
  },
  {
    slug: 'uptime-kuma',
    name: 'Uptime Kuma',
    tagline: 'Know when your sites go down',
    description: 'Watch websites, ports and servers, get alerts in the apps you already use, and share a status page.',
    category: 'Monitoring',
    website: 'https://uptime.kuma.pet',
    image: 'louislam/uptime-kuma:2.5.14',
    port: 3001,
    health: '/',
    ramMb: 384,
    data: '/app/data',
    env: () => ({ UPTIME_KUMA_DB_TYPE: 'sqlite' }),
    login: { kind: 'first-visit' },
    next: 'Open it, create your administrator, then add your first monitor.',
  },
  {
    slug: 'grafana',
    name: 'Grafana',
    tagline: 'Dashboards for your metrics',
    description: 'Turn metrics and logs from Prometheus, PostgreSQL and many other sources into live dashboards and alerts.',
    category: 'Monitoring',
    website: 'https://grafana.com',
    image: 'grafana/grafana:13.4.1',
    port: 3000,
    health: '/api/health',
    ramMb: 512,
    data: '/var/lib/grafana',
    secrets: ['ADMIN_PASSWORD'],
    env: (v) => ({
      GF_SERVER_ROOT_URL: v.url,
      GF_SECURITY_ADMIN_USER: 'admin',
      GF_SECURITY_ADMIN_PASSWORD: v.secret('ADMIN_PASSWORD'),
    }),
    login: { kind: 'generated', username: 'admin', secret: 'ADMIN_PASSWORD' },
    next: 'Sign in and add a data source.',
  },
  {
    slug: 'gotify',
    name: 'Gotify',
    tagline: 'Push notifications you own',
    description: 'Send messages to your phone or browser from any script with one web request.',
    category: 'Monitoring',
    website: 'https://gotify.net',
    image: 'gotify/server:3.2.0',
    port: 80,
    health: '/health',
    ramMb: 128,
    data: '/app/data',
    secrets: ['ADMIN_PASSWORD'],
    env: (v) => ({
      GOTIFY_DEFAULTUSER_NAME: 'admin',
      GOTIFY_DEFAULTUSER_PASS: v.secret('ADMIN_PASSWORD'),
    }),
    login: { kind: 'generated', username: 'admin', secret: 'ADMIN_PASSWORD' },
    next: 'Sign in, create an application, and use its token to send messages.',
  },
  {
    slug: 'umami',
    name: 'Umami',
    tagline: 'Website analytics without cookies',
    description: 'See visitors, pages and referrers in one simple view while respecting privacy. Comes with its own PostgreSQL database.',
    category: 'Analytics',
    website: 'https://umami.is',
    image: 'ghcr.io/umami-software/umami:3.5.1',
    port: 3000,
    health: '/api/heartbeat',
    ramMb: 512,
    database: { engine: 'postgres@16-alpine', ramMb: 256 },
    secrets: ['APP_SECRET'],
    // DATABASE_URL arrives from the database itself.
    env: (v) => ({ APP_SECRET: v.secret('APP_SECRET') }),
    login: { kind: 'default', username: 'admin', password: 'umami' },
    next: 'Sign in, change the password straight away, then add your website.',
  },
  {
    slug: 'memos',
    name: 'Memos',
    tagline: 'Quick notes, kept private',
    description: 'A lightweight place to jot things down in Markdown, tag them and find them again.',
    category: 'Productivity',
    website: 'https://usememos.com',
    image: 'neosmemo/memos:26.11.3',
    port: 5230,
    health: '/healthz',
    ramMb: 128,
    data: '/var/opt/memos',
    env: (v) => ({ MEMOS_INSTANCE_URL: v.url }),
    login: { kind: 'first-visit' },
    next: 'Open it and sign up. The first account is the administrator.',
  },
  {
    slug: 'actual-budget',
    name: 'Actual Budget',
    tagline: 'Plan and track your money',
    description: 'Envelope budgeting that works offline and syncs between your devices through your own server.',
    category: 'Productivity',
    website: 'https://actualbudget.org',
    image: 'actualbudget/actual-server:26.12.0',
    port: 5006,
    health: '/',
    ramMb: 256,
    data: '/data',
    login: { kind: 'first-visit' },
    next: 'Open it and choose the server password.',
  },
  {
    slug: 'linkding',
    name: 'Linkding',
    tagline: 'Save and search your bookmarks',
    description: 'A fast bookmark manager with tags, full search and browser extensions.',
    category: 'Productivity',
    website: 'https://linkding.link',
    image: 'sissbruecker/linkding:1.47.0',
    port: 9090,
    health: '/health',
    ramMb: 256,
    data: '/etc/linkding/data',
    secrets: ['ADMIN_PASSWORD'],
    env: (v) => ({
      LD_SUPERUSER_NAME: 'admin',
      LD_SUPERUSER_PASSWORD: v.secret('ADMIN_PASSWORD'),
      LD_CSRF_TRUSTED_ORIGINS: v.url,
    }),
    login: { kind: 'generated', username: 'admin', secret: 'ADMIN_PASSWORD' },
    next: 'Sign in and add your first bookmark.',
  },
  {
    slug: 'freshrss',
    name: 'FreshRSS',
    tagline: 'Follow every site in one place',
    description: 'A feed reader for blogs, news and channels that works in the browser and with mobile apps.',
    category: 'Productivity',
    website: 'https://freshrss.org',
    image: 'freshrss/freshrss:1.31.1',
    port: 80,
    health: '/',
    ramMb: 256,
    data: '/var/www/FreshRSS/data',
    env: () => ({ CRON_MIN: '13,43' }),
    login: { kind: 'first-visit' },
    next: 'Open it and follow the setup. Choose SQLite when it asks for a database.',
  },
  {
    slug: 'excalidraw',
    name: 'Excalidraw',
    tagline: 'Sketch diagrams by hand',
    description: 'A whiteboard for quick, hand-drawn style diagrams. Drawings stay in your browser.',
    category: 'Productivity',
    website: 'https://excalidraw.com',
    // The project publishes no version tags. Fleet pins the digest on deploy.
    image: 'excalidraw/excalidraw:latest',
    port: 80,
    health: '/',
    ramMb: 64,
    login: { kind: 'none' },
    next: 'Open it and start drawing.',
  },
  {
    slug: 'gitea',
    name: 'Gitea',
    tagline: 'Host your own Git repositories',
    description: 'Code hosting with pull requests, issues and a package registry, light enough for a small server. Uses HTTPS for Git.',
    category: 'Developer tools',
    website: 'https://about.gitea.com',
    image: 'gitea/gitea:29.0.0',
    port: 3000,
    health: '/api/healthz',
    ramMb: 512,
    data: '/data',
    env: (v) => ({
      GITEA__server__ROOT_URL: `${v.url}/`,
      GITEA__server__DOMAIN: v.host,
      // Fleet publishes one HTTP port, so an SSH address would never connect.
      GITEA__server__DISABLE_SSH: 'true',
      GITEA__database__DB_TYPE: 'sqlite3',
      GITEA__security__INSTALL_LOCK: 'true',
    }),
    login: { kind: 'first-visit' },
    next: 'Open it and register. The first account is the administrator.',
  },
  {
    slug: 'code-server',
    name: 'code-server',
    tagline: 'VS Code in your browser',
    description: 'A full editor and terminal running on your own machine, reachable from anywhere.',
    category: 'Developer tools',
    website: 'https://coder.com/docs/code-server',
    image: 'codercom/code-server:4.151.0',
    port: 8080,
    health: '/healthz',
    ramMb: 1024,
    data: '/home/coder',
    secrets: ['PASSWORD'],
    env: (v) => ({ PASSWORD: v.secret('PASSWORD') }),
    login: { kind: 'generated', username: '', secret: 'PASSWORD' },
    next: 'Sign in with the password and open a folder in /home/coder.',
  },
  {
    slug: 'it-tools',
    name: 'IT-Tools',
    tagline: 'Everyday tools for developers',
    description: 'Converters, encoders, generators and formatters in one page. Everything runs in your browser.',
    category: 'Developer tools',
    website: 'https://it-tools.tech',
    image: 'corentinth/it-tools:2024.10.22-7ca5933',
    port: 80,
    health: '/',
    ramMb: 64,
    login: { kind: 'none' },
    next: 'Open it and pick a tool.',
  },
  {
    slug: 'nocodb',
    name: 'NocoDB',
    tagline: 'Spreadsheets backed by a database',
    description: 'Build tables, forms, boards and APIs without code, as an open alternative to Airtable.',
    category: 'Data',
    website: 'https://nocodb.com',
    image: 'nocodb/nocodb:2026.12.2',
    port: 8080,
    health: '/api/v1/health',
    ramMb: 1024,
    data: '/usr/app/data',
    secrets: ['ADMIN_PASSWORD', 'JWT_SECRET'],
    env: (v) => ({
      // Node gives itself half the container's memory, and NocoDB needs more
      // than that just to start.
      NODE_OPTIONS: '--max-old-space-size=768',
      NC_PUBLIC_URL: v.url,
      NC_ADMIN_EMAIL: v.email,
      NC_ADMIN_PASSWORD: v.secret('ADMIN_PASSWORD'),
      NC_AUTH_JWT_SECRET: v.secret('JWT_SECRET'),
    }),
    login: { kind: 'generated', username: '{email}', secret: 'ADMIN_PASSWORD' },
    next: 'Sign in and create a base.',
  },
  {
    slug: 'meilisearch',
    name: 'Meilisearch',
    tagline: 'Instant search for your app',
    description: 'A search engine with typo tolerance and filters, used through a simple API. It has no web page of its own.',
    category: 'Data',
    website: 'https://www.meilisearch.com',
    image: 'getmeili/meilisearch:v1.60.2',
    port: 7700,
    health: '/health',
    ramMb: 512,
    data: '/meili_data',
    secrets: ['MASTER_KEY'],
    env: (v) => ({
      MEILI_ENV: 'production',
      MEILI_NO_ANALYTICS: 'true',
      MEILI_MASTER_KEY: v.secret('MASTER_KEY'),
    }),
    login: { kind: 'generated', username: '', secret: 'MASTER_KEY' },
    next: 'Send the key as "Authorization: Bearer <key>" with each API request.',
  },
  {
    slug: 'adminer',
    name: 'Adminer',
    tagline: 'Browse and edit your databases',
    description: 'One small page for PostgreSQL, MySQL and MariaDB. Install it on the same machine as the database you want to open.',
    category: 'Data',
    website: 'https://www.adminer.org',
    image: 'adminer:6.3.4',
    port: 8080,
    health: '/',
    ramMb: 128,
    login: { kind: 'none' },
    next: 'Enter the database service name as the server, with that database’s own username and password.',
  },
  {
    slug: 'vaultwarden',
    name: 'Vaultwarden',
    tagline: 'Your own password manager',
    description: 'A lightweight server for the Bitwarden apps and browser extensions.',
    category: 'Security',
    website: 'https://github.com/dani-garcia/vaultwarden',
    image: 'vaultwarden/server:1.38.0',
    port: 80,
    health: '/alive',
    ramMb: 128,
    data: '/data',
    secrets: ['ADMIN_TOKEN'],
    env: (v) => ({ DOMAIN: v.url, ADMIN_TOKEN: v.secret('ADMIN_TOKEN') }),
    login: { kind: 'generated', username: '', secret: 'ADMIN_TOKEN' },
    next: 'Create your account, then open /admin with the token above and turn off new sign-ups.',
  },
]

/** Store installs share one project, so they are grouped on the Services page. */
export const STORE_PROJECT = 'apps'

export const findApp = (slug: string) => APPS.find((app) => app.slug === slug)

export const databaseName = (name: string) => `${name}-db`

/** `my-notes` and `ADMIN_PASSWORD` become `MY_NOTES_ADMIN_PASSWORD`. */
export const secretKey = (name: string, key: string) =>
  `${name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}_${key}`

/** Total memory an install reserves, including its database. */
export const totalRamMb = (app: StoreApp) => app.ramMb + (app.database?.ramMb ?? 0)

/**
 * The fleet.yaml an install applies.
 *
 * An ordinary manifest, so a store app is an ordinary service afterwards: it
 * redeploys, rolls back, backs up and reports crashes like anything else.
 * Written as JSON, which is valid YAML and needs no quoting rules.
 */
export function manifestFor(
  app: StoreApp,
  opts: { fleet: string; name: string; node: string; host: string; email: string }
): string {
  const db = databaseName(opts.name)
  const env = app.env?.({
    url: `https://${opts.host}`,
    host: opts.host,
    email: opts.email,
    secret: (key) => `\${secret:${secretKey(opts.name, key)}}`,
    db: (field) => `\${db:${db}.${field}}`,
  })
  return JSON.stringify({
    fleet: opts.fleet,
    project: STORE_PROJECT,
    ...(app.database
      ? {
          databases: {
            [db]: {
              engine: app.database.engine,
              node: opts.node,
              database: 'app',
              resources: { ram: `${app.database.ramMb}Mi`, cpu: 0.25 },
            },
          },
        }
      : {}),
    services: {
      [opts.name]: {
        image: app.image,
        // Data does not follow a service between machines. An app that keeps
        // none may move if its machine goes away.
        placement: app.data || app.database ? 'pinned' : 'preferred',
        node: opts.node,
        port: app.port,
        resources: { ram: `${app.ramMb}Mi`, cpu: 0.25 },
        health: { path: app.health, interval: '10s' },
        ...(app.data ? { volume: { name: `${STORE_PROJECT}-${opts.name}-data`, path: app.data } } : {}),
        ...(env ? { env } : {}),
        ...(app.database ? { uses: [db] } : {}),
      },
    },
  })
}
