# Automatic custom domains with Cloudflare

Fleet OS can keep using manual TXT and CNAME/A records. When a hostname is served by Cloudflare, an administrator can also connect Cloudflare and let Fleet write those records.

The permanent Fleet URL stays live throughout. Custom domains still attach to the service, so moving or restarting the container does not require a DNS change.

## What the administrator must configure

Cloudflare OAuth clients are created in the Cloudflare dashboard under **Manage Account → OAuth clients**. Fleet cannot create that client for you.

1. Create a confidential server-side client:
   - Response type: `code`
   - Grant type: `authorization_code` and `refresh_token`
   - Token authentication: `client_secret_basic`
   - Redirect URI: `https://<dashboard-host>/api/integrations/cloudflare/callback`
2. Select only these scopes, and register them on the client:
   - `zone.read`
   - `dns.write`
   Cloudflare adds `offline_access` automatically when Refresh Token is enabled. That scope does not appear in the permission picker.
3. Leave the client private while you test. A public client needs a logo, client URL, and domain verification, and making it public cannot be undone.
4. Put the client values on the control plane:

```env
CLOUDFLARE_OAUTH_CLIENT_ID=
CLOUDFLARE_OAUTH_CLIENT_SECRET=
CLOUDFLARE_OAUTH_REDIRECT_URI=https://fleetapp.example.com/api/integrations/cloudflare/callback
DNS_CREDENTIAL_ENCRYPTION_KEY=
CLOUDFLARE_OAUTH_SCOPES=zone.read dns.write offline_access
```

`DNS_CREDENTIAL_ENCRYPTION_KEY` is optional. When it is empty, Fleet encrypts Cloudflare tokens with `SECRETS_MASTER_KEY`.

Official endpoints, confirmed from Cloudflare OpenID discovery:

- Authorization: `https://dash.cloudflare.com/oauth2/auth`
- Token: `https://dash.cloudflare.com/oauth2/token`
- Revoke: `https://dash.cloudflare.com/oauth2/revoke`

## Using it

1. Open a service and add the custom domain.
2. If Fleet detects Cloudflare, choose **Connect with Cloudflare**.
3. Authorize in the Cloudflare popup. Fleet never asks for a Cloudflare password.
4. Review the DNS preview. Conflicting A, AAAA, or CNAME records are replaced only after confirmation.
5. Fleet writes DNS-only records, checks the ownership TXT against authoritative and public resolvers, waits for routing, then lets Caddy issue HTTPS.

Domain verification does not use the control-plane container's operating-system DNS cache. Fleet queries Cloudflare (`1.1.1.1`, `1.0.0.1`) and Google (`8.8.8.8`, `8.8.4.4`) plus the zone's authoritative nameservers, follows the CNAME chain, and treats a stale recursive NXDOMAIN as lag rather than proof that the records are missing. Use **Retry Now** on the domain card if a job is waiting.

If the popup is blocked, Fleet falls back to a full-page redirect.

Users who cannot use OAuth can paste a restricted Cloudflare API token in **Settings → DNS**. The token needs Zone Read and DNS Edit. Do not use a Global API Key.

## Domain Connect

Cloudflare supports Domain Connect only after a service template is published and onboarded by email to Cloudflare. Fleet detects Domain Connect advertisements, but it does not claim that path is operational until that onboarding is finished. Cloudflare OAuth is the automatic path.

## Manual fallback

If the provider is unknown, OAuth is not configured, or authorization is denied, the existing TXT and CNAME/A instructions remain on the domain card.

## Rolling out stricter verification

Stage the dashboard and control plane together. The control plane runs additive migration 0055 on startup. Verify the redirect and certificate expiry columns before exercising the new controls. Confirm outbound UDP and TCP port 53 reach public IPv4 nameservers and outbound TCP port 443 reaches the ingress. Use a disposable subdomain with a new challenge. Confirm authoritative TXT, CNAME and address responses, then verify the served certificate independently. A recursive TXT hit alone cannot activate a domain. Private ingress and IPv6-only nameservers are unsupported by these probes.

Clients replacing conflicting records must send the latest preview's `revision` alongside `confirmReplace` and `zoneId`. Old clients must refresh before replacing records. Change a test record after preview and confirm the old request is refused. A resumed worker must return to confirmation on conflict. Only records with matching Fleet creation history qualify for removal.

Before rollout, export the zone and record the deployed image digests. Suspend automated writes if verification or provider requests regress. Restore the previous dashboard and control-plane images together and recheck existing routes. Application rollback cannot reverse DNS changes. Compare the DNS audit with the provider's current records and restore only missing entries from the export after reviewing intervening edits. Cloudflare replacements now use a [single batch](https://developers.cloudflare.com/dns/manage-dns-records/how-to/batch-record-changes/). Propagation can still be uneven. After an ambiguous timeout, refresh the preview and check the provider before retrying.

## Domain operations

Use the same fleet and project for both services. The following examples assume both names already point to Fleet and pass verification.

```sh
fleet domains cert web example.com --json
fleet domains retry web www.example.com
fleet domains primary web example.com
fleet domains redirect web www.example.com 307
fleet domains redirect web www.example.com off
fleet domains transfer web www.example.com frontend
```

A redirect follows the current primary address and preserves the path and query. Choose 302 or 307 for temporary redirects and 301 or 308 for permanent redirects. 307 and 308 preserve the method. To reverse an apex and www redirect, make the other hostname primary first. Permanent redirects can persist in clients. A transfer takes only a verified non-primary manual alias with no redirect and a running public destination in the same fleet. The destination does not inherit primary status. Move back using the same command with the service names exchanged.

The dashboard's HTTP traffic section shows hourly counts for completed routed HTTP requests, response status, mean duration, bytes written including headers, and ingress failures. WebSocket traffic, requests without a matching route and incomplete streams are excluded. Data expires after 25 hours. Missing buckets can also mean a monitoring interruption. The certificate expiration is the last observed leaf certificate date. Check a domain again after renewal. TLS issuance and renewal remain with Caddy.

For rollback use the saved upgrade script and retain the two nullable columns. Recheck service routes, including primary aliases. Restore the application before deciding whether a database restore is needed. No multi-ingress certificate sharing, wildcard DNS-01 or Cloudflare orange-cloud validation is enabled by this release.
