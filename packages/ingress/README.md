# @tsugimori/ingress

`@tsugimori/ingress` publishes loopback services on public hostnames through an ingress provider and enforces who may reach them. This page describes the provider-neutral model: endpoints, audiences, allow lists, listeners, the webhook probe, previews, and the chat commands that inspect them. For provider setup, see [Cloudflare ingress](../../plugins/tunnel-cloudflare/README.md).

## Where it fits

The gateway in [`@tsugimori/core`](../core/README.md) owns one `Publications` instance. Core builds the provider context from `tsugimori.json`, starts the shared webhook listener, and runs the public webhook probe. Ingress providers are plugins that register `ingressProviders` through [`@tsugimori/plugin-sdk`](../plugin-sdk/README.md). [`tunnel-cloudflare`](../../plugins/tunnel-cloudflare/README.md) is the only provider today.

These parts of the system publish through ingress:

| Publisher                                                  | Endpoint                             |
| ---------------------------------------------------------- | ------------------------------------ |
| Core webhook listener                                      | `webhooks`                           |
| [Admin web UI](../../plugins/web/README.md)                | `web`                                |
| Core previews                                              | `preview` (one publication per open) |
| [Selkies handoff](../../plugins/handoff-selkies/README.md) | `handoff.control`, `handoff.viewer`  |

The package depends on `@tsugimori/config` and `@tsugimori/plugin-sdk`.

## Public API

| Export         | Purpose                                                                                                                                                                                                                   |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Publications` | Implements the plugin SDK `Ingress` interface. `publish()` opens a publication, `status()` lists endpoint states, `configure()` applies a new provider and config, `check()` retries, and `stop()` stops serving locally. |

`stop()` keeps remote publications in place, so a gateway restart or update does not tear them down; the gateway stops ingress before the admin web UI and previews close their publications. Closing a publication, or removing its endpoint or provider from the configuration, still removes it remotely.

The types it implements (`Ingress`, `IngressProvider`, `PublicationRequest`, `Publication`, `PublicationStatus`, `Audience`) live in `@tsugimori/plugin-sdk`.

## Endpoints and audiences

Each endpoint has a name, an audience, and settings under `ingress.endpoints.<name>`.

| Endpoint          | Audience               | Service                             |
| ----------------- | ---------------------- | ----------------------------------- |
| `webhooks`        | `public`               | Shared platform webhook listener    |
| `web`             | `restricted`           | Admin console                       |
| `preview`         | `link` or `restricted` | Temporary previews of chat services |
| `handoff.control` | `restricted`           | Control the browser's display       |
| `handoff.viewer`  | `restricted`           | View the browser's display          |

- **Public** accepts connections without an ingress login. Platforms verify their own requests; for example, LINE verifies webhook request signatures at its own route.
- **Link** redeems a one-time URL token for a host-only `Secure; HttpOnly; SameSite=Lax` cookie that lasts until the publication expires. Only a `GET` can redeem the token, and the redirect removes it from the address bar.
- **Restricted** asks the provider to verify the visitor's identity, then checks it against the endpoint's `allow` list. The router signs the allowed identity in a header for the consuming service, which applies its own permissions.

A public or restricted endpoint needs an explicit `hostname`. Cloudflare named previews take their hostname pattern from `ingress.cloudflare.previewDomain` instead.

## Owner and allow lists

Set the workspace owner's identity under `ingress.owner`. Any configured identifier can match.

| Key                          | Value                                                         |
| ---------------------------- | ------------------------------------------------------------- |
| `ingress.owner.email`        | Email address, compared without case                          |
| `ingress.owner.sub`          | Identity provider subject, 1–255 characters                   |
| `ingress.owner.serviceToken` | Cloudflare Access service token client ID (`<32 hex>.access`) |

Each endpoint's `allow` list defaults to `["owner"]` and accepts up to 32 entries:

- `owner` matches any identifier under `ingress.owner`.
- An email address matches that verified email.
- A Cloudflare client ID (32 lowercase hexadecimal characters followed by `.access`) matches that service token.

Hostnames and allow-list entries are lowercased when the configuration loads.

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
      }
    }
  },
  "preview": {}
}
```

| Key                                 | Default          | Description                                                                                                 |
| ----------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------- |
| `ingress.provider`                  | none             | Ingress provider. `cloudflare` is the only value. Without a provider, nothing is published.                 |
| `ingress.listen`                    | `127.0.0.1:8788` | Loopback origin router that the provider forwards to. Use `127.0.0.1` or `[::1]` and a port.                |
| `ingress.webhookListen`             | `127.0.0.1:8789` | Shared webhook listener. Use `127.0.0.1` or `[::1]` and a port.                                             |
| `ingress.owner`                     | none             | Owner identity. See [Owner and allow lists](#owner-and-allow-lists).                                        |
| `ingress.endpoints.<name>.hostname` | none             | Public hostname for the endpoint.                                                                           |
| `ingress.endpoints.<name>.allow`    | `["owner"]`      | Identities allowed on a restricted endpoint, up to 32.                                                      |
| `ingress.cloudflare`                | none             | Provider settings. See [Cloudflare configuration](../../plugins/tunnel-cloudflare/README.md#configuration). |
| `preview`                           | omitted          | Omit to disable previews. `{}` enables them.                                                                |
| `preview.maxTtlMinutes`             | `60`             | Longest preview lifetime in minutes, 1–1,440.                                                               |

Give the admin web listener (`web.listen`), the ingress router, and the webhook listener distinct addresses. `doctor` reports conflicts and the gateway rejects conflicting configuration.

## Set up ingress

Only the owner configures ingress, in an owner chat. The `setup` system grant does not cover these commands.

| Command                     | Effect                                                                            |
| --------------------------- | --------------------------------------------------------------------------------- |
| `/setup add ingress`        | Lists the available providers.                                                    |
| `/setup add ingress <kind>` | Sets `ingress.provider` and runs that provider's setup, for example `cloudflare`. |
| `/setup login ingress`      | Replaces the configured provider's credentials.                                   |

After the provider steps, setup verifies every endpoint that has a hostname and runs the public webhook probe when `webhooks` has a hostname. If verification fails, setup restores the previous credentials and configuration, re-ensures the previous publications, and reports whether that restore succeeded.

Adding a LINE platform with `/setup add platform line` prompts for the webhook hostname when ingress has a provider but `webhooks` has no hostname, and requires a successful probe before it continues.

## Check status

| Command          | Who                                                   | Effect                                                                                                                                           |
| ---------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| `/ingress`       | Owner, or an operator with the `ingress` system grant | Lists each endpoint with its audience, allow list, URL, state, reason, and next retry, followed by failed provider checks and the webhook probe. |
| `/ingress check` | Same                                                  | Re-ensures every publication immediately, reruns the provider checks and the public probe, then shows the status.                                |

`/status`, `doctor`, and the admin overview also show ingress health. Grants are described in [Operators and grants](../../docs/chat-commands.md#operators-and-grants).

Each endpoint is in one of these states:

| State          | Meaning                                                            |
| -------------- | ------------------------------------------------------------------ |
| `unconfigured` | No provider, or the endpoint has no hostname.                      |
| `ready`        | Configured and waiting for its service to publish.                 |
| `published`    | The provider published the endpoint and the router is serving it.  |
| `failed`       | Publication was refused or failed. The status includes the reason. |

A failed publication retries after 30 seconds, doubling up to 30 minutes, and waits longer when the provider reports a rate limit. `/ingress check` retries at once and shows the next retry time if publication still fails.

## Webhook listener and probe

Platform plugins register webhook paths on the shared listener at `ingress.webhookListen`. The listener runs while `webhooks` has a hostname or a path is registered, and core publishes it as the `webhooks` endpoint.

The probe requests `https://<webhooks hostname>/.well-known/tsugimori/probe/<nonce>` and expects the listener to echo the nonce. The probe path returns 404 outside an active challenge, and a challenge expires after 60 seconds. The gateway probes 5 seconds after startup, every 30 minutes, after configuration changes, and on `/ingress check`. Each probe times out after 10 seconds.

## Previews

A preview publishes a service that the agent started in the chat sandbox with `exec.run` and `backgroundPort`. Previews need a `preview` section in `tsugimori.json`, an ingress provider, and a running sandbox service on the port. See the [local sandbox](../../plugins/exec-local-sandbox/README.md#tools-and-limits) and [Podman sandbox](../../plugins/exec-podman/README.md) for starting services.

| Agent tool      | Arguments                   | Behavior                                                                                                |
| --------------- | --------------------------- | ------------------------------------------------------------------------------------------------------- |
| `preview.open`  | `port`, `ttl` (1–1,440 min) | Publishes the port and returns the URL, ID, and expiry. The TTL is capped at `preview.maxTtlMinutes`.   |
| `preview.close` | `id`                        | Closes a preview in this chat. The requester can close their own previews, and the owner can close any. |

A preview the owner opens uses the `restricted` audience when the provider supports named previews (Cloudflare with `previewDomain`). It then uses the `preview` endpoint's `allow` list. Other previews use the `link` audience. Each chat can have eight open previews.

A preview closes when its TTL ends, its sandbox service stops, the provider stops it, or someone closes it. Preview records left open by a previous run are closed at startup.

| Command               | Who                                              | Effect                                          |
| --------------------- | ------------------------------------------------ | ----------------------------------------------- |
| `/previews`           | Owner, or an operator with the `/previews` grant | Lists open previews with URL, port, and expiry. |
| `/preview close <id>` | Owner, or an operator with the `/preview` grant  | Closes a preview.                               |

The owner sees and closes previews across the platform instance. An operator works only on the current chat. `corepack pnpm exec tsugimori previews [dir]` prints unexpired preview records as JSON lines.

## Router behavior

The origin router at `ingress.listen` routes by `Host` and forwards HTTP and WebSocket traffic to the loopback service.

- It removes the identity header, `cf-*` headers, and client `X-Forwarded-*` and `Forwarded` headers from requests, then sets its own `X-Forwarded-For`, `-Host`, `-Proto: https`, and `-Port: 443`.
- It removes reserved cookies (the preview session cookie and `cf_*` cookies) from requests.
- For previews it also drops the incoming `Authorization` header, removes reserved cookies and `Domain` attributes from response cookies, and sends `Referrer-Policy: no-referrer`.
- A path-scoped publication answers 404 outside its path. An expired or closed publication answers 404, and an unauthorized visitor gets 403.
- An idle HTTP upstream request times out after 60 seconds.

## Troubleshooting

The status reason names the problem. Common reasons:

| Reason                                                            | Fix                                                                                          |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Endpoint allow list is empty.                                     | Add at least one entry, or remove `allow` to use `["owner"]`.                                |
| Configure an ingress owner identity for restricted endpoints.     | Set `ingress.owner`.                                                                         |
| The provider cannot enforce the `<audience>` audience.            | Complete the provider settings. Cloudflare needs `accessTeam` for restricted endpoints.      |
| Another endpoint uses this hostname.                              | Give each endpoint its own hostname.                                                         |
| The webhook listener is already in use.                           | Free `ingress.webhookListen` or change it, then run `/ingress check` in the running gateway. |
| Could not start the ingress provider or bind the loopback router. | Free `ingress.listen` or change it, then run `/ingress check`.                               |
