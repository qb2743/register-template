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


## Mail Hub / tempmail Provider

本仓库已将 `D:\tempmail` 的 Mail Hub 项目源码复制到 `integrations/mail-hub/`，并在 Python 侧新增 `mail_hub` 邮箱 provider。

启动 Mail Hub：

```powershell
cd integrations\mail-hub
copy .env.example .env
# 编辑 .env，设置 API_SECRET
npm install
npm run build
npm start
```

或开发模式：

```powershell
cd integrations\mail-hub
npm install
npm run dev
```

Python 项目配置：

```json
{
  "email": {
    "provider": "mail_hub",
    "base_url": "http://127.0.0.1:3100",
    "api_key_env": "EMAIL_API_KEY",
    "delete_on_release": true
  }
}
```

`EMAIL_API_KEY` 应等于 Mail Hub 的 `API_SECRET` 或后台创建的 API Key。

映射关系：

| 本项目调用 | Mail Hub API |
| --- | --- |
| `ctx.email.acquire(service=...)` | `POST /api/inbox`，请求体 `{"for": service}` |
| `ctx.email.wait(inbox, timeout=...)` | `GET /api/inbox/:id/code?wait=true&timeout=...` |
| `ctx.email.release(inbox, success=True/False)` | `POST /api/inbox/:id/report` 后默认 `DELETE /api/inbox/:id` |

可选字段：

- `mail_provider` / `provider_name`：指定 Mail Hub 内部渠道，例如 `mailtm`、`imap`、`outlook`、`yyds`。
- `domain`、`subdomain`、`duration`、`need_polling`：透传给 `POST /api/inbox`。
- `code_type`：传给 `/code` 的 `type` 查询参数，可为 `numeric`、`alphanumeric`、`link`。
- `delete_on_release`：默认 `true`，释放时关闭 Mail Hub inbox。

完整 Mail Hub API 文档位于 `integrations/mail-hub/docs/API.md`。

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

