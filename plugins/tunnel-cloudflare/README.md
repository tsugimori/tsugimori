# Cloudflare ingress

Run `/setup add ingress cloudflare` in an owner chat and enter the API token when prompted
privately. If the account, zone, and tunnel IDs are already configured, setup
asks only for the token and probes permissions on those resources. On
first-time setup, choose **Cloudflare Tunnel** and configure hostnames in
`ingress.endpoints`. Setup discovers their zone and account, starting with the
webhooks hostname. If no endpoint has a hostname, setup asks for the domain
the endpoints live under. With one healthy remotely managed tunnel it selects
it automatically. With several, it asks you to choose one.

The tunnel connector must run on the gateway host so it can reach the
loopback ingress router. Setup verifies that every configured endpoint is
published and that the public probe reaches the gateway when webhooks has a
hostname. Each configured endpoint needs a running service to pass
verification. Setup re-ensures retained hostnames in place and reports the
restore result if verification fails.

The API token requires these account and zone permissions.

| Scope   | Permission                     |
| ------- | ------------------------------ |
| Account | Cloudflare Tunnel Edit         |
| Account | Access: Apps and Policies Edit |
| Zone    | DNS Edit                       |
| Zone    | Zone Read                      |

Include **Access: Service Tokens Read** when an allow list uses a
service token. Use an Access user email directly, or configure the
owner's Access subject and grant the token read access to resolve
that user to an email. Setup probes the permissions and names the
ones it could not verify. Saved credentials live in
`data/ingress/cloudflare/home/credentials.json` and take precedence
over the process environment. The credential name defaults to
`CLOUDFLARE_API_TOKEN` and can be set with `ingress.cloudflare.tokenEnv`.

## Configuration

```json
{
  "ingress": {
    "provider": "cloudflare",
    "owner": { "email": "owner@example.com" },
    "endpoints": {
      "webhooks": { "hostname": "hooks.example.com" },
      "web": {
        "hostname": "console.example.com",
        "allow": ["owner", "viewer@example.com"]
      },
      "preview": { "allow": ["owner"] }
    },
    "cloudflare": {
      "accountId": "11111111111111111111111111111111",
      "zoneId": "22222222222222222222222222222222",
      "tunnelId": "33333333-3333-3333-3333-333333333333",
      "accessTeam": "example-team.cloudflareaccess.com",
      "previewDomain": "preview.example.com"
    }
  },
  "preview": { "maxTtlMinutes": 60 }
}
```

Run `/ingress check` to re-ensure tunnel rules and DNS for active
publications and verify that the public webhook URL reaches the gateway.
Failed publications retry with backoff and a Cloudflare rate limit can
extend the delay. The check shows the next retry time after a failed attempt.
Keep the webhook hostname reachable without a Cloudflare Access login.

For restricted endpoints the provider manages a self-hosted Access
application. Email identities use an Allow policy and service tokens
use a Service Auth policy resolved from the configured client IDs.
The router also verifies the application's signed Access JWT and applies
the endpoint allow list on each connection. An overlapping unmanaged
Access application or a conflicting DNS record or tunnel rule blocks
publication. The gateway records IDs for managed objects and marks
Access applications with a reserved name and DNS with a comment.
Closing a publication removes its managed tunnel rule and DNS record.
The Access application is retained until its endpoint hostname is
removed from configuration.

## Previews

Install `cloudflared` for Quick Tunnels and enable the workspace
`preview` section. A Quick Tunnel uses a temporary hostname and
the gateway's one-time link session. Cloudflare API credentials are
only needed for publications on a remotely managed tunnel.

With `previewDomain` set, owner previews use
`pv-<id>.<previewDomain>` with one shared Access application for the
preview wildcard and the `preview` endpoint's allow list. The domain
needs TLS coverage for those names. The gateway expires previews
at the requested TTL within the workspace cap, limits each chat to
eight open previews, and reconciles orphaned preview records after
restart.

[Cloudflare Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/)
