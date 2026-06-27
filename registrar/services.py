from __future__ import annotations

import os
import random
import re
import time
import logging
import unicodedata
import urllib.parse
from dataclasses import dataclass
from typing import Any

import httpx

SENSITIVE_KEYS = ("authorization", "api_key", "token", "password", "cookie", "secret")
CLASH_GROUP_TYPES = {"Selector", "URLTest", "Fallback", "LoadBalance", "Relay"}


@dataclass
class Inbox:
    email: str
    token: str = ""
    meta: dict[str, Any] | None = None


class EmailService:
    def __init__(self, settings: dict[str, Any], logger: logging.Logger):
        self.settings = settings
        self.logger = logger

    def acquire(self, service: str = "default", **opts: Any) -> Inbox:
        provider = self.settings.get("provider", "mock")
        self.logger.info("email.acquire provider=%s service=%s", provider, service)
        if provider == "mock":
            domain = self.settings.get("domain", "example.test")
            name = opts.get("name") or f"user-{int(time.time() * 1000)}"
            inbox = Inbox(email=f"{name}@{domain}")
            self.logger.info("email.acquire ok email=%s", inbox.email)
            return inbox
        if provider == "http_api":
            data = self._post("acquire", {"service": service, **opts})
            email = str(data.get("email") or "")
            if not email:
                raise ValueError("email api response missing email")
            inbox = Inbox(email=email, token=str(data.get("token") or ""), meta=data)
            self.logger.info("email.acquire ok email=%s", inbox.email)
            return inbox
        if provider == "mail_hub":
            data = self._mail_hub_post("/api/inbox", {
                "for": service,
                "provider": opts.get("mail_provider") or opts.get("provider_name") or self.settings.get("mail_provider") or self.settings.get("provider_name"),
                "domain": opts.get("domain") or self.settings.get("domain"),
                "subdomain": opts.get("subdomain") or self.settings.get("subdomain"),
                "username": opts.get("username") or opts.get("name"),
                "duration": opts.get("duration") or self.settings.get("duration"),
                "needPolling": opts.get("need_polling", self.settings.get("need_polling", True)),
            })
            email = str(data.get("address") or data.get("email") or "")
            inbox_id = str(data.get("id") or data.get("token") or "")
            if not email or not inbox_id:
                raise ValueError("mail_hub create inbox response missing address/id")
            inbox = Inbox(email=email, token=inbox_id, meta=data)
            self.logger.info("email.acquire ok email=%s provider=mail_hub inbox_id=%s", inbox.email, inbox.token)
            return inbox
        raise ValueError(f"unsupported email provider: {provider}")

    def wait(self, inbox: Inbox, kind: str = "code", timeout: int = 180, pattern: str | None = None) -> str:
        started = time.perf_counter()
        self.logger.info("email.wait start email=%s kind=%s timeout=%s", inbox.email, kind, timeout)
        provider = self.settings.get("provider", "mock")
        if provider == "mock":
            self.logger.info("email.wait ok email=%s elapsed_ms=0", inbox.email)
            return "000000"
        if provider == "mail_hub":
            type_filter = self.settings.get("code_type") or ("link" if kind == "link" else None)
            query: dict[str, Any] = {"wait": "true", "timeout": timeout}
            if type_filter:
                query["type"] = type_filter
            since = inbox.meta.get("last_received_at") if isinstance(inbox.meta, dict) else None
            if since and self.settings.get("use_since", False):
                query["since"] = since
            data = self._mail_hub_get(f"/api/inbox/{inbox.token}/code", query)
            codes = data.get("codes")
            if isinstance(codes, list) and codes:
                first = codes[0]
                text = str(first.get("value") or first.get("code") or "") if isinstance(first, dict) else str(first)
            else:
                text = str(data.get("value") or data.get("text") or "")
            if isinstance(inbox.meta, dict) and data.get("receivedAt"):
                inbox.meta["last_received_at"] = data.get("receivedAt")
        else:
            data = self._post("wait", {"email": inbox.email, "token": inbox.token, "kind": kind, "timeout": timeout})
            text = str(data.get("value") or data.get("text") or "")
        if pattern:
            match = re.search(pattern, text)
            if not match:
                raise RuntimeError("email pattern not found")
            text = match.group(1) if match.groups() else match.group(0)
        if not text:
            raise RuntimeError("email wait returned empty value")
        elapsed_ms = int((time.perf_counter() - started) * 1000)
        self.logger.info("email.wait ok email=%s elapsed_ms=%s", inbox.email, elapsed_ms)
        return text

    def release(self, inbox: Inbox, success: bool) -> None:
        self.logger.info("email.release email=%s success=%s", inbox.email, success)
        provider = self.settings.get("provider", "mock")
        if provider == "mock":
            return
        if provider == "mail_hub":
            service = ""
            if isinstance(inbox.meta, dict):
                service = str(inbox.meta.get("target_service") or inbox.meta.get("for") or "")
            report = {"success": success}
            if service:
                report["service"] = service
            self._mail_hub_post(f"/api/inbox/{inbox.token}/report", report)
            if self.settings.get("delete_on_release", True):
                self._mail_hub_delete(f"/api/inbox/{inbox.token}")
            return
        self._post("release", {"email": inbox.email, "token": inbox.token, "success": success})

    def _post(self, action: str, payload: dict[str, Any]) -> dict[str, Any]:
        url = str(self.settings.get("api_url") or "").rstrip("/")
        if not url:
            raise ValueError("email.api_url is required for http_api")
        return self._json_response(httpx.post(f"{url}/{action}", json=payload, headers=_auth_headers(self.settings), timeout=60))

    def _mail_hub_base_url(self) -> str:
        url = str(self.settings.get("api_url") or self.settings.get("base_url") or "").rstrip("/")
        if not url:
            raise ValueError("email.api_url or email.base_url is required for mail_hub")
        return url

    def _mail_hub_post(self, path: str, payload: dict[str, Any]) -> dict[str, Any]:
        clean_payload = {k: v for k, v in payload.items() if v is not None and v != ""}
        return self._json_response(httpx.post(f"{self._mail_hub_base_url()}{path}", json=clean_payload, headers=_auth_headers(self.settings), timeout=60))

    def _mail_hub_get(self, path: str, params: dict[str, Any]) -> dict[str, Any]:
        return self._json_response(httpx.get(f"{self._mail_hub_base_url()}{path}", params=params, headers=_auth_headers(self.settings), timeout=max(60, int(params.get("timeout", 60)) + 15)))

    def _mail_hub_delete(self, path: str) -> dict[str, Any]:
        return self._json_response(httpx.delete(f"{self._mail_hub_base_url()}{path}", headers=_auth_headers(self.settings), timeout=60))

    @staticmethod
    def _json_response(response: httpx.Response) -> dict[str, Any]:
        response.raise_for_status()
        data = response.json()
        if not isinstance(data, dict):
            raise ValueError("email api response must be object")
        return data


class CaptchaService:
    def __init__(self, settings: dict[str, Any], logger: logging.Logger):
        self.settings = settings
        self.logger = logger

    def solve(self, kind: str, *, url: str = "", sitekey: str = "", **opts: Any) -> str:
        provider = self.settings.get("provider", "none")
        self.logger.info("captcha.solve provider=%s kind=%s url=%s", provider, kind, url)
        if provider == "none":
            return ""
        if provider == "http_api":
            api_url = str(self.settings.get("api_url") or "").rstrip("/")
            if not api_url:
                raise ValueError("captcha.api_url is required for http_api")
            payload = {"kind": kind, "url": url, "sitekey": sitekey, **opts}
            response = httpx.post(api_url, json=payload, headers=_auth_headers(self.settings), timeout=180)
            response.raise_for_status()
            data = response.json()
            token = str(data.get("token") or data.get("result") or "")
            if not token:
                raise RuntimeError("captcha api returned empty token")
            self.logger.info("captcha.solve ok kind=%s", kind)
            return token
        raise ValueError(f"unsupported captcha provider: {provider}")


class ProxyService:
    def __init__(self, settings: dict[str, Any], logger: logging.Logger):
        self.settings = settings
        self.logger = logger

    def acquire(self, target: str, account: str = "", sticky: bool = True) -> dict[str, Any]:
        provider = self.settings.get("provider", "none")
        self.logger.info("proxy.acquire provider=%s target=%s account=%s", provider, target, account)
        if provider == "none":
            return {"proxy_url": ""}
        if provider == "static":
            proxy_url = str(self.settings.get("static_url") or "")
            if not proxy_url:
                raise ValueError("proxy.static_url is required for static provider")
            return {"proxy_url": proxy_url}
        if provider == "clash_shared":
            proxy_url = str(
                self.settings.get("local_url")
                or self.settings.get("localUrl")
                or self.settings.get("static_url")
                or ""
            ).strip()
            if not proxy_url:
                raise ValueError("proxy.local_url is required for clash_shared provider")
            selection = _switch_clash_node(self.settings, self.logger)
            self.logger.info(
                "proxy.acquire clash_shared ok group=%s node=%s latency_ms=%s",
                selection.get("group_name"),
                selection.get("node_name"),
                selection.get("latency_ms"),
            )
            return {
                "proxy_url": proxy_url,
                "source": "clash_shared",
                "label": f"{selection['group_name']} -> {selection['node_name']}",
                "clash": selection,
            }
        if provider == "http_api":
            api_url = str(self.settings.get("api_url") or "").rstrip("/")
            if not api_url:
                raise ValueError("proxy.api_url is required for http_api")
            response = httpx.post(
                f"{api_url}/acquire",
                json={"target": target, "account": account, "sticky": sticky},
                headers=_auth_headers(self.settings),
                timeout=30,
            )
            response.raise_for_status()
            data = response.json()
            proxy_url = str(data.get("proxy_url") or data.get("proxy") or "")
            if not proxy_url:
                raise RuntimeError("proxy api response missing proxy_url")
            self.logger.info("proxy.acquire ok target=%s", target)
            return {"proxy_url": proxy_url, "meta": data}
        raise ValueError(f"unsupported proxy provider: {provider}")

    def success(self, route: dict[str, Any]) -> None:
        self.logger.info("proxy.success has_proxy=%s", bool(route.get("proxy_url")))
        self._report("success", route)

    def failure(self, route: dict[str, Any], reason: str = "") -> None:
        self.logger.info("proxy.failure has_proxy=%s reason=%s", bool(route.get("proxy_url")), reason)
        self._report("failure", {**route, "reason": reason})

    def _report(self, action: str, payload: dict[str, Any]) -> None:
        if self.settings.get("provider") != "http_api":
            return
        api_url = str(self.settings.get("api_url") or "").rstrip("/")
        if not api_url:
            return
        httpx.post(f"{api_url}/{action}", json=payload, headers=_auth_headers(self.settings), timeout=15)


class HttpService:
    def __init__(self, logger: logging.Logger):
        self.logger = logger

    def client(self, proxy_url: str = "", headers: dict[str, str] | None = None) -> "LoggedHttpClient":
        return LoggedHttpClient(logger=self.logger, proxy_url=proxy_url, headers=headers or {})


class LoggedHttpClient:
    def __init__(self, logger: logging.Logger, proxy_url: str = "", headers: dict[str, str] | None = None):
        self.logger = logger
        self.client = httpx.Client(
            proxy=proxy_url or None,
            headers=headers,
            timeout=60,
            follow_redirects=True,
        )

    def get(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("GET", url, **kwargs)

    def post(self, url: str, **kwargs: Any) -> httpx.Response:
        return self.request("POST", url, **kwargs)

    def request(self, method: str, url: str, **kwargs: Any) -> httpx.Response:
        started = time.perf_counter()
        self.logger.info("http.request method=%s url=%s json=%s data=%s", method, url, _summary(kwargs.get("json")), _summary(kwargs.get("data")))
        try:
            response = self.client.request(method, url, **kwargs)
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            self.logger.info(
                "http.response method=%s url=%s status=%s elapsed_ms=%s body=%s",
                method,
                url,
                response.status_code,
                elapsed_ms,
                _text_summary(response.text),
            )
            response.raise_for_status()
            return response
        except Exception:
            elapsed_ms = int((time.perf_counter() - started) * 1000)
            self.logger.exception("http.failed method=%s url=%s elapsed_ms=%s", method, url, elapsed_ms)
            raise

    def close(self) -> None:
        self.client.close()

    def __enter__(self) -> "LoggedHttpClient":
        return self

    def __exit__(self, *_: Any) -> None:
        self.close()


def build_services(settings: dict[str, Any], logger: logging.Logger) -> dict[str, Any]:
    proxy = ProxyService(settings.get("proxy", {}), logger)
    return {
        "email": EmailService(settings.get("email", {}), logger),
        "captcha": CaptchaService(settings.get("captcha", {}), logger),
        "proxy": proxy,
        "http": HttpService(logger),
    }


def _auth_headers(settings: dict[str, Any]) -> dict[str, str]:
    key = str(settings.get("api_key") or "")
    env_name = str(settings.get("api_key_env") or "")
    if env_name and not key:
        key = str(os.getenv(env_name) or "")
    return {"Authorization": f"Bearer {key}"} if key else {}


def _switch_clash_node(settings: dict[str, Any], logger: logging.Logger) -> dict[str, Any]:
    clash = _clash_settings(settings)
    controller = str(clash.get("controller_url") or "").strip().rstrip("/")
    if not controller:
        raise ValueError("proxy.clash.controller_url is required for clash_shared provider")

    headers = _clash_headers(str(clash.get("secret") or ""))
    with httpx.Client(trust_env=False, timeout=8, follow_redirects=True) as client:
        payload = _clash_request_json(client, "GET", f"{controller}/proxies", headers=headers)
        proxies = payload.get("proxies") if isinstance(payload, dict) else None
        if not isinstance(proxies, dict):
            raise RuntimeError("Clash /proxies response missing proxies object")

        desired_group = str(clash.get("group_name") or "")
        group_name = _resolve_clash_group_name(proxies, desired_group)
        if not group_name:
            raise RuntimeError(f"Clash group not found: {desired_group}")

        blacklist = _normalize_string_list(clash.get("blacklist"))
        candidates = _clash_candidate_nodes(proxies, group_name, blacklist)
        if not candidates:
            raise RuntimeError(f"Clash group has no selectable nodes: {group_name}")

        strategy = str(clash.get("strategy") or "random").strip().lower()
        test_url = str(clash.get("test_url") or "https://www.cloudflare.com/cdn-cgi/trace")
        selected = _select_fastest_clash_node(client, controller, headers, candidates, test_url) if strategy == "fastest" else {"node_name": random.choice(candidates)}

        _clash_request_json(
            client,
            "PUT",
            f"{controller}/proxies/{urllib.parse.quote(group_name, safe='')}",
            headers={**headers, "Content-Type": "application/json"},
            json={"name": selected["node_name"]},
        )
        logger.debug("clash.switch selected=%s group=%s", selected["node_name"], group_name)
        return {"group_name": group_name, **selected}


def _clash_settings(settings: dict[str, Any]) -> dict[str, Any]:
    nested = settings.get("clash")
    if isinstance(nested, dict):
        source = {**settings, **nested}
    else:
        source = dict(settings)
    return {
        "controller_url": source.get("controller_url") or source.get("controllerUrl") or source.get("clash_controller_url"),
        "secret": source.get("secret") or source.get("clash_secret") or "",
        "group_name": source.get("group_name") or source.get("groupName") or source.get("clash_group_name") or "",
        "strategy": source.get("strategy") or source.get("clash_strategy") or "random",
        "test_url": source.get("test_url") or source.get("testUrl") or source.get("clash_test_url") or "",
        "blacklist": source.get("blacklist") or source.get("clash_blacklist") or [],
    }


def _resolve_clash_group_name(proxies: dict[str, Any], desired: str) -> str | None:
    names = [name for name, node in proxies.items() if _is_clash_group_node(node)]
    if not names:
        return None
    wanted = _strip_group_decorations(desired)
    if not wanted:
        return names[0]
    return (
        next((name for name in names if name == desired), None)
        or next((name for name in names if _strip_group_decorations(name) == wanted), None)
        or next((name for name in names if wanted in _strip_group_decorations(name)), None)
    )


def _strip_group_decorations(value: str) -> str:
    normalized = unicodedata.normalize("NFKD", value or "")
    without_marks = "".join(ch for ch in normalized if not unicodedata.combining(ch))
    return re.sub(r"[^a-zA-Z0-9\u4e00-\u9fff]+", "", without_marks).lower()


def _clash_candidate_nodes(proxies: dict[str, Any], group_name: str, blacklist: list[str]) -> list[str]:
    group = proxies.get(group_name)
    names = group.get("all") if isinstance(group, dict) else []
    blocked = [item.lower() for item in blacklist if item]
    candidates: list[str] = []
    for name in names if isinstance(names, list) else []:
        node_name = str(name)
        lowered = node_name.lower()
        if any(keyword in lowered for keyword in blocked):
            continue
        node = proxies.get(node_name)
        node_type = str(node.get("type") or "") if isinstance(node, dict) else ""
        if node_type in {"Direct", "Reject"}:
            continue
        candidates.append(node_name)
    return candidates


def _select_fastest_clash_node(
    client: httpx.Client,
    controller: str,
    headers: dict[str, str],
    candidates: list[str],
    test_url: str,
) -> dict[str, Any]:
    healthy: list[dict[str, Any]] = []
    for node_name in candidates:
        try:
            response = client.get(
                f"{controller}/proxies/{urllib.parse.quote(node_name, safe='')}/delay",
                params={"timeout": "5000", "url": test_url or "https://www.cloudflare.com/cdn-cgi/trace"},
                headers=headers,
            )
            response.raise_for_status()
            delay = response.json().get("delay")
            if isinstance(delay, (int, float)) and delay > 0:
                healthy.append({"node_name": node_name, "latency_ms": delay})
        except Exception:
            continue
    if not healthy:
        return {"node_name": random.choice(candidates)}
    healthy.sort(key=lambda item: item["latency_ms"])
    return healthy[0]


def _is_clash_group_node(node: Any) -> bool:
    if not isinstance(node, dict):
        return False
    return isinstance(node.get("all"), list) or str(node.get("type") or "") in CLASH_GROUP_TYPES


def _clash_headers(secret: str) -> dict[str, str]:
    secret = secret.strip()
    return {"Authorization": f"Bearer {secret}"} if secret else {}


def _clash_request_json(client: httpx.Client, method: str, url: str, **kwargs: Any) -> dict[str, Any]:
    response = client.request(method, url, **kwargs)
    response.raise_for_status()
    if response.status_code == 204 or not response.content:
        return {}
    data = response.json()
    if not isinstance(data, dict):
        raise RuntimeError("Clash response must be a JSON object")
    return data


def _normalize_string_list(value: Any) -> list[str]:
    if isinstance(value, str):
        return [item.strip() for item in re.split(r"[\r\n,]+", value) if item.strip()]
    if isinstance(value, list):
        return [str(item).strip() for item in value if str(item).strip()]
    return []


def _summary(value: Any) -> Any:
    if not isinstance(value, dict):
        return value
    return {key: ("***" if _is_sensitive(key) else value[key]) for key in value}


def _text_summary(text: str, limit: int = 500) -> str:
    if not text:
        return ""
    return text.replace("\r", "\\r").replace("\n", "\\n")[:limit]


def _is_sensitive(key: str) -> bool:
    lowered = key.lower()
    return any(part in lowered for part in SENSITIVE_KEYS)
