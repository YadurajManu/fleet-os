import type { Detection } from './detect.js'

// Only a numeric major.minor may enter FROM. Composer still validates the
// full dependency constraints during the build.
function phpVersion(file: string | null, composer: Record<string, unknown> | null): string {
  const platform = (composer?.config as { platform?: { php?: unknown } } | undefined)?.platform?.php
  const required = (composer?.require as Record<string, unknown> | undefined)?.php
  for (const value of [file, platform, required]) {
    if (typeof value !== 'string') continue
    const match = /^(?:\^|~|>=|=)?\s*(8\.\d+)(?:\.(?:\d+|\*))?$/.exec(value.trim())
    if (match) return match[1]!
  }
  return '8.4'
}

export function phpWebApp(
  publicRoot: boolean,
  composer: Record<string, unknown> | null,
  versionFile: string | null,
  npm?: 'ci' | 'install',
): Detection {
  const requires = new Set(Object.keys(composer?.require ?? {}))
  const laravel = requires.has('laravel/framework')
  const symfony = requires.has('symfony/framework-bundle') || requires.has('symfony/symfony')
  const root = publicRoot ? '/var/www/html/public' : '/var/www/html'
  const version = phpVersion(versionFile, composer)
  const extensions = ['pdo_mysql', 'pdo_pgsql', 'mysqli', 'pgsql', 'intl', 'zip', 'bcmath']
    .filter(ext => requires.has(`ext-${ext}`) || ((laravel || symfony) && ext.startsWith('pdo_')))
  const libs = [
    extensions.some(ext => ext.endsWith('pgsql')) && 'libpq-dev',
    extensions.includes('intl') && 'libicu-dev',
    extensions.includes('zip') && 'libzip-dev',
  ].filter(Boolean)
  const setup = [
    'a2enmod rewrite',
    'cp "$PHP_INI_DIR/php.ini-production" "$PHP_INI_DIR/php.ini"',
    ...(publicRoot ? [`sed -i 's!/var/www/html!${root}!g' /etc/apache2/sites-available/000-default.conf`] : []),
    ...(libs.length ? [`apt-get update && apt-get install -y --no-install-recommends ${libs.join(' ')} && rm -rf /var/lib/apt/lists/*`] : []),
    ...(extensions.length ? [`docker-php-ext-install ${extensions.join(' ')}`] : []),
  ]
  const copy = `COPY --exclude=.git --exclude=.env* --exclude=auth.json --exclude=node_modules${composer ? ' --exclude=vendor' : ''} . .`
  const env = laravel ? 'ENV APP_ENV=production APP_DEBUG=false\n'
    : symfony ? 'ENV APP_ENV=prod APP_DEBUG=0 DEFAULT_URI=http://localhost\n' : ''
  const writable = laravel
    ? 'RUN mkdir -p storage/framework/cache storage/framework/sessions storage/framework/views bootstrap/cache && chown -R www-data:www-data storage bootstrap/cache\n'
    : symfony ? 'RUN mkdir -p var && chown -R www-data:www-data var\n' : ''
  const assets = laravel && npm ? `
FROM node:22-bookworm-slim AS assets
WORKDIR /app
COPY --from=builder /var/www/html/ ./
RUN npm ${npm} && npm run build
` : ''
  const dockerfile = `# syntax=docker/dockerfile:1
FROM php:${version}-apache AS base
WORKDIR /var/www/html
${env}RUN ${setup.join(' && \\\n    ')}
COPY <<'CONF' /etc/apache2/conf-enabled/fleet.conf
<Directory "${root}">
    Options -Indexes
    AllowOverride All
${publicRoot ? '    FallbackResource /index.php\n' : ''}</Directory>
<LocationMatch "(?i)(^|/)(\\.|vendor/|node_modules/|composer\\.(json|lock)$|auth\\.json$|Dockerfile$|fleet\\.ya?ml$)">
    Require all denied
</LocationMatch>
CONF
${composer ? `
FROM base AS builder
COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer
RUN apt-get update && apt-get install -y --no-install-recommends unzip
${copy}
${symfony ? '# Symfony reads runtime settings from the environment and builds its cache on first use.\nRUN touch .env\n' : ''}RUN COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --prefer-dist --no-interaction --optimize-autoloader${symfony ? ' --no-scripts' : ''}
${assets}
FROM base
COPY --from=builder /var/www/html/ /var/www/html/` : copy}
${assets ? 'COPY --from=assets /app/public/build/ ./public/build/\n' : ''}${writable}EXPOSE 80
CMD ["apache2-foreground"]
`
  return {
    framework: 'php',
    label: laravel ? 'PHP (Laravel)' : symfony ? 'PHP (Symfony)' : 'PHP',
    port: 80,
    healthPath: null,
    dockerfile,
    hasDockerfile: false,
  }
}
