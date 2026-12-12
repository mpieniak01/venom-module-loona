from hashlib import sha256
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from venom_module_loona import battery, discovery


def test_discovery_checks_only_the_saved_address_when_it_matches(monkeypatch):
    context = MagicMock()
    monkeypatch.setattr(discovery.ssl, "create_default_context", lambda **_: context)
    matches = MagicMock(return_value=True)
    monkeypatch.setattr(discovery, "matches_device", matches)

    assert discovery.resolve_device_address("192.168.1.244", "pin", Path("ca.pem")) == "192.168.1.244"
    matches.assert_called_once_with("192.168.1.244", "pin", context)


def test_discovery_falls_back_to_matching_device_within_local_network(monkeypatch):
    monkeypatch.setattr(discovery.ssl, "create_default_context", lambda **_: MagicMock())
    checked = []

    def matches(address, pin, _context):
        checked.append((address, pin))
        return address == "192.168.1.246" and pin == "saved-pin"

    monkeypatch.setattr(discovery, "matches_device", matches)
    assert discovery.resolve_device_address("192.168.1.244", "saved-pin", Path("ca.pem")) == "192.168.1.246"
    assert checked[0] == ("192.168.1.244", "saved-pin")
    assert all(address.startswith("192.168.1.") for address, _ in checked)


def test_discovery_cannot_select_an_unmatched_device(monkeypatch):
    monkeypatch.setattr(discovery.ssl, "create_default_context", lambda **_: MagicMock())
    monkeypatch.setattr(discovery, "matches_device", lambda *_: False)

    with pytest.raises(ConnectionError, match=r"192\.168\.1\.0/24"):
        discovery.resolve_device_address("192.168.1.244", "pin", Path("ca.pem"))


def test_probe_rejects_a_different_certificate(monkeypatch):
    connection = MagicMock()
    monkeypatch.setattr(discovery.socket, "create_connection", lambda *_, **__: connection)
    context = MagicMock()
    stream = context.wrap_socket.return_value.__enter__.return_value
    stream.getpeercert.return_value = b"other-device"

    assert not discovery.matches_device("192.168.1.246", sha256(b"my-device").hexdigest(), context)
    assert discovery.matches_device("192.168.1.246", sha256(b"other-device").hexdigest(), context)

def test_program_pilot_uses_the_discovered_address_for_the_next_session(monkeypatch):
    resolver = MagicMock(return_value="192.168.1.246")
    monkeypatch.setattr(battery, "resolve_device_address", resolver)
    controller = battery.ProgramController.__new__(battery.ProgramController)
    controller.tls = {"ca": Path("ca.pem")}
    pilot = controller.make_pilot("192.168.1.244", "pin", {})

    assert pilot.reader_factory(pilot.host).host == "192.168.1.246"
    resolver.assert_called_once_with("192.168.1.244", "pin", Path("ca.pem"))
    assert pilot.reader_factory(pilot.host).host == "192.168.1.246"
    resolver.assert_called_with("192.168.1.246", "pin", Path("ca.pem"))
