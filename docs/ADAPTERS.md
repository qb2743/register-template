# Adapter API Contracts

The template intentionally avoids vendor SDKs. Use `http_api` and adapt your own platform to these small HTTP contracts.

All auth is optional. If `api_key` or `api_key_env` is configured, requests send:

```http
Authorization: Bearer <key>
```

## Email Provider

Config:

```json
{
  "email": {
    "provider": "http_api",
    "api_url": "http://127.0.0.1:8001/email",
    "api_key_env": "EMAIL_API_KEY"
  }
}
```

### `POST /acquire`

Request:

```json
{
  "service": "target_site"
}
```

Response:

```json
{
  "email": "user@example.com",
  "token": "optional-provider-token"
}
```

Required: `email`.

### `POST /wait`

Request:

```json
{
  "email": "user@example.com",
  "token": "optional-provider-token",
  "kind": "code",
  "timeout": 180
}
```

Response:

```json
{
  "value": "123456"
}
```

The template also accepts `text`. If channel code passes a regex pattern, the first match is returned.

### `POST /release`

Request:

```json
{
  "email": "user@example.com",
  "token": "optional-provider-token",
  "success": true
}
```

Response can be any JSON object.

## Captcha Provider

Config:

```json
{
  "captcha": {
    "provider": "http_api",
    "api_url": "http://127.0.0.1:8002/solve",
    "api_key_env": "CAPTCHA_API_KEY"
  }
}
```

### `POST <api_url>`

Request:

```json
{
  "kind": "turnstile",
  "url": "https://target.example/register",
  "sitekey": "site-key"
}
```

Response:

```json
{
  "token": "captcha-solution-token"
}
```

The template also accepts `result`. Empty token is treated as failure.

## Proxy Provider

Config:

```json
{
  "proxy": {
    "provider": "http_api",
    "api_url": "http://127.0.0.1:8003/proxy",
    "api_key_env": "PROXY_API_KEY"
  }
}
```

Supported providers:

- `none`: direct connection, returns an empty `proxy_url`.
- `static`: returns `static_url` for every account.
- `http_api`: asks your own proxy service for a lease.
- `clash_shared`: switches a Clash/Mihomo selector group, then returns the local Clash proxy entry.

### `POST /acquire`

Request:

```json
{
  "target": "my_site",
  "account": "user@example.com",
  "sticky": true
}
```

Response:

```json
{
  "proxy_url": "socks5://127.0.0.1:7890"
}
```

The template also accepts `proxy`.

### `POST /success`

Request:

```json
{
  "proxy_url": "socks5://127.0.0.1:7890"
}
```

### `POST /failure`

Request:

```json
{
  "proxy_url": "socks5://127.0.0.1:7890",
  "reason": "blocked"
}
```

## Clash / Mihomo Shared Proxy

Use `clash_shared` when one local Clash/Mihomo HTTP proxy entry should be reused while the selected upstream node changes before each account flow.

Config:

```json
{
  "proxy": {
    "provider": "clash_shared",
    "local_url": "http://127.0.0.1:7890",
    "clash": {
      "controller_url": "http://127.0.0.1:9090",
      "secret": "optional-controller-secret",
      "group_name": "Proxy",
      "strategy": "random",
      "test_url": "https://www.cloudflare.com/cdn-cgi/trace",
      "blacklist": ["direct", "expire"]
    }
  }
}
```

Fields:

- `local_url`: the local HTTP proxy entry used by `ctx.http.client(proxy_url=...)`.
- `clash.controller_url`: Clash/Mihomo external controller base URL.
- `clash.secret`: optional controller bearer token.
- `clash.group_name`: selector group name. Exact, normalized, and partial normalized matches are supported.
- `clash.strategy`: `random` or `fastest`. `fastest` calls the controller delay endpoint for each candidate and falls back to random if none respond.
- `clash.test_url`: URL passed to the delay endpoint in `fastest` mode.
- `clash.blacklist`: node-name keywords to exclude before selection.

Returned route example:

```json
{
  "proxy_url": "http://127.0.0.1:7890",
  "source": "clash_shared",
  "label": "Proxy -> hk-01",
  "clash": {
    "group_name": "Proxy",
    "node_name": "hk-01",
    "latency_ms": 123
  }
}
```

