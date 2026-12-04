# Reverse proxy ingress

Set `ingress.provider` to `reverse-proxy` to use nginx or Caddy on the
gateway host. Configure the public hostname of each endpoint under
`ingress.endpoints` and point the proxy to the origin router at
`127.0.0.1:8788` over HTTP. The proxy serves HTTPS and preserves
`Host` and `Origin` for both HTTP and WebSockets.

A public endpoint such as `webhooks` needs no proxy authentication.
A restricted endpoint requires an authentication service at the proxy.
Configure `ingress["reverse-proxy"].restricted.identityHeader` with
the header the proxy sets to the authenticated user's email. The proxy
must overwrite the header on every request to a restricted endpoint.
Processes on the gateway host are within the proxy trust boundary.
Use a dedicated authenticated header such as `X-Auth-Request-Email`.

```json
{
  "ingress": {
    "provider": "reverse-proxy",
    "owner": { "email": "owner@example.com" },
    "endpoints": {
      "webhooks": { "hostname": "hooks.example.com" },
      "web": {
        "hostname": "console.example.com",
        "allow": ["owner", "viewer@example.com"]
      },
      "preview": { "hostname": "pv-*.preview.example.com" }
    },
    "reverse-proxy": {
      "restricted": { "identityHeader": "X-Auth-Request-Email" }
    }
  }
}
```

The following nginx example assumes certificates for both virtual hosts
and an existing authentication upstream named `auth_backend`. Set the
certificate paths and the authentication subrequest path for your host.

```nginx
# In the http block
map $http_upgrade $tsugimori_connection {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name hooks.example.com;
    ssl_certificate     /etc/nginx/tls/hooks.pem;
    ssl_certificate_key /etc/nginx/tls/hooks.key;

    location / {
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Origin $http_origin;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $tsugimori_connection;
    }
}

server {
    listen 443 ssl;
    server_name console.example.com;
    ssl_certificate     /etc/nginx/tls/console.pem;
    ssl_certificate_key /etc/nginx/tls/console.key;

    location = /_auth {
        internal;
        proxy_pass http://auth_backend/verify;
        proxy_pass_request_body off;
        proxy_set_header Content-Length "";
        proxy_set_header X-Auth-Request-Email "";
    }

    location / {
        auth_request /_auth;
        auth_request_set $verified_email $upstream_http_x_auth_request_email;
        proxy_set_header X-Auth-Request-Email $verified_email;
        proxy_pass http://127.0.0.1:8788;
        proxy_http_version 1.1;
        proxy_set_header Host $http_host;
        proxy_set_header Origin $http_origin;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $tsugimori_connection;
    }
}
```

For link previews, add wildcard DNS and TLS for the preview subdomain
and a matching nginx virtual host forwarding to the router. Individual
hosts use the pattern `pv-*.preview.example.com`, with one generated
name per preview. The router redeems the link token and issues the
session cookie. Run `/ingress check` to verify the webhook route.
