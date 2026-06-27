from __future__ import annotations

import json
import logging
import subprocess
import sys
from pathlib import Path
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from registrar.services import EmailService, ProxyService, _clash_candidate_nodes, _resolve_clash_group_name


def test_dry_run_smoke() -> None:
    out = ROOT / "tmp" / "smoke-output"
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "run.py"),
            "--channel",
            "example",
            "--config",
            str(ROOT / "config.example.json"),
            "--count",
            "2",
            "--output-dir",
            str(out),
        ],
        check=True,
        cwd=ROOT,
    )
    records = json.loads((out / "results.json").read_text(encoding="utf-8"))
    assert len(records) == 2
    assert all(record["ok"] for record in records)
    assert (out / "accounts_for_import.jsonl").read_text(encoding="utf-8").count("\n") == 2
    assert (out / "run.log").exists()


def test_fake_protocol_smoke() -> None:
    out = ROOT / "tmp" / "fake-protocol-output"
    subprocess.run(
        [
            sys.executable,
            str(ROOT / "run.py"),
            "--channel",
            "fake_protocol",
            "--config",
            str(ROOT / "config.example.json"),
            "--count",
            "1",
            "--output-dir",
            str(out),
        ],
        check=True,
        cwd=ROOT,
    )
    records = json.loads((out / "results.json").read_text(encoding="utf-8"))
    assert records[0]["ok"] is True
    assert records[0]["artifacts"]["api_key"].startswith("sk-fake-")
    line = (out / "accounts_for_import.jsonl").read_text(encoding="utf-8")
    assert "access_token" in line
    log = (out / "run.log").read_text(encoding="utf-8")
    assert "start signup: ok" in log


def test_mail_hub_email_provider_maps_lifecycle() -> None:
    settings = {
        "provider": "mail_hub",
        "base_url": "http://mailhub.local",
        "api_key": "secret",
        "delete_on_release": True,
    }
    service = EmailService(settings, logging.getLogger("test"))

    def response(payload):
        r = Mock()
        r.raise_for_status.return_value = None
        r.json.return_value = payload
        return r

    with patch("registrar.services.httpx.post") as post, \
         patch("registrar.services.httpx.get") as get, \
         patch("registrar.services.httpx.delete") as delete:
        post.side_effect = [
            response({"id": "inbox-1", "address": "u@example.com", "target_service": "target.test"}),
            response({"ok": True}),
        ]
        get.return_value = response({"codes": [{"type": "numeric", "value": "123456"}], "receivedAt": "2026-01-01T00:00:00Z"})
        delete.return_value = response({"ok": True})

        inbox = service.acquire(service="target.test")
        code = service.wait(inbox, pattern=r"\d{6}")
        service.release(inbox, success=True)

    assert inbox.email == "u@example.com"
    assert inbox.token == "inbox-1"
    assert code == "123456"
    post.assert_any_call(
        "http://mailhub.local/api/inbox",
        json={"for": "target.test", "needPolling": True},
        headers={"Authorization": "Bearer secret"},
        timeout=60,
    )
    get.assert_called_once()
    delete.assert_called_once_with("http://mailhub.local/api/inbox/inbox-1", headers={"Authorization": "Bearer secret"}, timeout=60)


def test_clash_shared_proxy_provider_uses_local_proxy_and_selection() -> None:
    settings = {
        "provider": "clash_shared",
        "local_url": "http://127.0.0.1:7890",
        "clash": {
            "controller_url": "http://127.0.0.1:9090",
            "group_name": "Proxy",
        },
    }
    selection = {"group_name": "Proxy", "node_name": "node-a", "latency_ms": 123}

    with patch("registrar.services._switch_clash_node", return_value=selection) as switch:
        route = ProxyService(settings, logging.getLogger("test")).acquire(target="fake", account="a@example.test")

    switch.assert_called_once()
    assert route["proxy_url"] == "http://127.0.0.1:7890"
    assert route["source"] == "clash_shared"
    assert route["label"] == "Proxy -> node-a"
    assert route["clash"] == selection


def test_clash_helpers_resolve_and_filter_nodes() -> None:
    proxies = {
        "节点选择": {"type": "Selector", "all": ["fr-1", "us-1", "DIRECT", "reject-me"]},
        "fr-1": {"type": "Shadowsocks"},
        "us-1": {"type": "Trojan"},
        "DIRECT": {"type": "Direct"},
        "reject-me": {"type": "Reject"},
    }

    group = _resolve_clash_group_name(proxies, "节点")

    assert group == "节点选择"
    assert _clash_candidate_nodes(proxies, group, ["us"]) == ["fr-1"]


if __name__ == "__main__":
    test_dry_run_smoke()
    test_fake_protocol_smoke()
    test_mail_hub_email_provider_maps_lifecycle()
    test_clash_shared_proxy_provider_uses_local_proxy_and_selection()
    test_clash_helpers_resolve_and_filter_nodes()
