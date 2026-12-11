# Cloudflare ingress

This plugin is the `cloudflare` ingress provider. It publishes workspace endpoints through a remotely managed Cloudflare Tunnel, protects restricted endpoints with Cloudflare Access, and opens link previews on Cloudflare Quick Tunnels. The provider-neutral concepts (endpoints, audiences, allow lists, listeners, previews) are described in [`@tsugimori/ingress`](../../packages/ingress/README.md).

## Requirements

- A Cloudflare zone for the endpoint hostnames.
- A healthy, remotely managed Cloudflare Tunnel whose connector (`cloudflared`) runs on the gateway host, so it can reach the loopback ingress router.
- A Cloudflare API token with the permissions below.
- A Cloudflare Access team domain in `ingress.cloudflare.accessTeam` for restricted endpoints such as `web`.
- `cloudflared` on the gateway's `PATH` for Quick Tunnel previews, an optional [host program](../../docs/operations.md#host-programs) installed from Cloudflare's package repository. The provider's own `cloudflared` check reports it.

The API token needs these permissions.

| Scope   | Permission                     | When                                                                    |
| ------- | ------------------------------ | ----------------------------------------------------------------------- |
| Account | Cloudflare Tunnel Edit         | Always                                                                  |
| Account | Access: Apps and Policies Edit | Always                                                                  |
| Zone    | DNS Edit                       | Always                                                                  |
| Zone    | Zone Read                      | Always                                                                  |
| Account | Access: Service Tokens Read    | When an allow list or `ingress.owner.serviceToken` uses a service token |

For the owner, use an Access user email in `ingress.owner.email`. Alternatively, set the owner's Access subject in `ingress.owner.sub` and give the token read access to Access users so the provider can resolve that user to an email.

## Setup

Run this in an owner chat:

```text
/setup add ingress cloudflare
```

`/setup add ingress` without a kind lists the providers; choose **Cloudflare Tunnel**. Enter the API token when prompted privately.

When the account, zone, and tunnel IDs are already configured, setup asks only for the token and checks its permissions on those resources. `/setup login ingress` runs the same token step to replace the token.

On first-time setup:

1. Setup verifies the token.
2. It finds the zone and account from the configured endpoint hostnames, starting with `webhooks`. If no endpoint has a hostname, it asks for the domain the endpoints live under.
3. It checks the token's permissions on that zone and account.
4. It selects the tunnel automatically when exactly one healthy remotely managed tunnel exists. With several, it asks you to choose one.
5. It saves `accountId`, `zoneId`, and `tunnelId` under `ingress.cloudflare`.

Setup then verifies that every endpoint with a hostname is published and, when `webhooks` has a hostname, that the public probe reaches the gateway. Each configured endpoint needs a running service to pass. If verification fails, setup restores the previous token and configuration, re-ensures retained hostnames in place, and reports the restore result.

Setup probes each permission and names the ones it could not verify. A tunnel that uses a local configuration file is rejected; migrate it to remote management in the Cloudflare dashboard (**Networks** → **Tunnels** → select the tunnel → **Migrate**).

The saved token lives in `data/ingress/cloudflare/home/credentials.json` and takes precedence over the process environment. Its credential name is `CLOUDFLARE_API_TOKEN` unless `ingress.cloudflare.tokenEnv` sets another name.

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

| Key                                | Default                | Description                                                                                      |
| ---------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------ |
| `ingress.cloudflare.accountId`     | set by setup           | Cloudflare account ID, 32 hexadecimal characters.                                                |
| `ingress.cloudflare.zoneId`        | set by setup           | Zone ID, 32 hexadecimal characters. With only a zone ID, the account is looked up from the zone. |
| `ingress.cloudflare.tunnelId`      | set by setup           | Tunnel UUID.                                                                                     |
| `ingress.cloudflare.accessTeam`    | none                   | Access team name or `<team>.cloudflareaccess.com`. Required for the `restricted` audience.       |
| `ingress.cloudflare.previewDomain` | none                   | Domain for owner previews at `pv-<id>.<previewDomain>`, up to 220 characters.                    |
| `ingress.cloudflare.tokenEnv`      | `CLOUDFLARE_API_TOKEN` | Credential name for the API token.                                                               |

Keys outside `ingress.cloudflare` are described in the [ingress configuration](../../packages/ingress/README.md#configuration).

## How publication works

For each endpoint with a hostname, the provider adds a tunnel ingress rule that points the hostname at the loopback ingress router and creates a proxied CNAME to `<tunnelId>.cfargotunnel.com`. It publishes only while the tunnel is healthy.

For restricted endpoints the provider manages a self-hosted Access application per hostname. Email identities use an Allow policy, and service tokens use a Service Auth policy resolved from the configured client IDs. The router also verifies the application's signed Access JWT and applies the endpoint allow list on each connection.

Keep the `webhooks` hostname reachable without an Access login. An Access application that covers a public hostname blocks its publication.

### Which objects belong to the gateway

The provider derives ownership from the configuration and a marker, not from a list of objects it created. On first start it stores a random marker in `data/ingress/cloudflare/home/objects.json`, together with the IDs of its Access applications.

- **Tunnel rule:** a rule on `ingress.cloudflare.tunnelId` belongs to the gateway when its hostname is one the configuration publishes and its `service` is `http://<ingress.listen>`, the loopback ingress router.
- **DNS record:** a record belongs to the gateway when its comment is `tsugimori ingress <marker>` and it points at `<tunnelId>.cfargotunnel.com`.
- **Access application:** an application belongs to the gateway when its name is `tsugimori ingress <marker> <hash>` and, once recorded, its ID matches the one in `objects.json`.

On start and on every ensure, the provider reads the current rules and records and claims the ones that belong to it. A rule of its own without a DNS record gets the record added. A rule whose `service` points elsewhere, a DNS record with another comment, and a DNS record that points at another tunnel are conflicts: publication fails with `rule_conflict` or `dns_conflict`, the provider writes nothing, and it never touches those objects. An overlapping Access application it did not create blocks publication the same way.

A write whose outcome is unknown, such as an API call that timed out after 8 seconds or could not reach Cloudflare, is not undone. The next retry reads the rules and records again and continues from what Cloudflare actually applied, so a timed-out rule update recovers on its own. A failed DNS write likewise leaves the rule in place for the next retry.

If `objects.json` is lost, the provider creates a new marker. Rules that point at `ingress.listen` are still claimed, but DNS records and Access applications under the old marker count as conflicts. Delete those records and applications in the Cloudflare dashboard, and the next retry recreates them. Changing `ingress.listen` likewise turns the earlier rules into conflicts.

### Stopping, closing, and removing

Stopping or updating the gateway only stops serving locally. Tunnel rules, DNS records, and Access applications stay in Cloudflare, so while the gateway is down its hostnames answer with a Cloudflare 502 error, still behind Access for restricted endpoints, and after the restart the same objects are claimed again without changes.

If a restricted endpoint's Access application disappears and the provider cannot recreate it, the provider removes that hostname's own tunnel rule and DNS record so the hostname never reaches the tunnel without Access; the next retry rebuilds Access, then the rule, then the DNS record. When an Access application still covers the hostname, for example when only updating its policies failed or a create timed out after Cloudflare applied it, the rule and DNS record stay.

Closing a publication, such as ending a handoff or closing a preview, removes its tunnel rule and DNS record. The Access application stays until its endpoint hostname is removed from configuration. At startup the provider removes its own rules, DNS records, and Access applications for hostnames that are no longer configured; this also removes named preview hostnames left from before a restart, and a preview opened again is published again.

## Check and retry

`/ingress check` re-ensures tunnel rules and DNS for active publications and verifies that the public webhook URL reaches the gateway. The provider checks in `/ingress`, `/status`, and `doctor` cover `cloudflared` availability, token permissions, and, for each endpoint, whether the tunnel rule and DNS record match the publication and whether an unmanaged Access application covers the hostname.

Failed publications retry with backoff. A Cloudflare rate limit (HTTP 429 with `Retry-After`) can extend the delay. The check shows the next retry time after a failed attempt. Each Cloudflare API call times out after 8 seconds.

## Previews

Enable the workspace `preview` section to let agents publish sandbox services. See [Previews](../../packages/ingress/README.md#previews) for the tools, limits, and commands.

- **Quick Tunnel previews** use the `link` audience. The provider starts `cloudflared tunnel --url` for each preview and returns its temporary `trycloudflare.com` hostname with the gateway's one-time link. Quick Tunnels need `cloudflared` but no API credentials; credentials are needed only for publications on the remotely managed tunnel. A Quick Tunnel must start within 30 seconds.
- **Named previews** apply to previews the owner opens when `previewDomain` is set. They use `pv-<id>.<previewDomain>`, one shared Access application for the `pv-*.<previewDomain>` pattern, and the `preview` endpoint's allow list. The domain needs TLS coverage for those names.

Changing or removing `previewDomain` removes the managed preview objects for the old domain.

## Troubleshooting

| Message                                                 | Fix                                                                       |
| ------------------------------------------------------- | ------------------------------------------------------------------------- |
| The API token is invalid or revoked.                    | Run `/setup login ingress` with a new token.                              |
| Could not verify Cloudflare permission ….               | Add the named permission to the token, then rerun setup.                  |
| This tunnel uses a local configuration file.            | Migrate the tunnel to remote management.                                  |
| The Cloudflare Tunnel is not healthy.                   | Start the tunnel connector on the gateway host.                           |
| Configure the Cloudflare Access team domain.            | Set `ingress.cloudflare.accessTeam`.                                      |
| An unmanaged tunnel rule / DNS record already uses ….   | Remove the conflicting rule or record, or choose another hostname.        |
| An unmanaged Cloudflare Access application covers ….    | Remove or narrow the Access application, or choose another hostname.      |
| Cloudflare Access could not resolve the owner subject.  | Use `ingress.owner.email`, or give the token read access to Access users. |
| cloudflared is unavailable. Quick previews cannot open. | Install `cloudflared` on the gateway host.                                |

See [Cloudflare Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/common-policies/) for policy details.
