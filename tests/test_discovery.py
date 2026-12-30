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


@pytest.mark.parametrize("cidr", [None, "192.168.0.0/23"])
def test_program_pilot_uses_the_discovered_address_for_the_next_session(monkeypatch, cidr):
    resolver = MagicMock(return_value="192.168.1.246")
    monkeypatch.setattr(battery, "resolve_device_address", resolver)
    controller = battery.ProgramController.__new__(battery.ProgramController)
    controller.config = {} if cidr is None else {"discovery_cidr": cidr}
    controller.tls = {"ca": Path("ca.pem")}
    pilot = controller.make_pilot("192.168.1.244", "pin", {})

    assert pilot.reader_factory(pilot.host).host == "192.168.1.246"
    resolver.assert_called_once_with("192.168.1.244", "pin", Path("ca.pem"), cidr=cidr)
    assert pilot.reader_factory(pilot.host).host == "192.168.1.246"
    resolver.assert_called_with("192.168.1.246", "pin", Path("ca.pem"), cidr=cidr)


def test_configured_network_survives_dhcp_change_across_24_boundary(monkeypatch, tmp_path):
    pin = "a" * 64
    path = tmp_path / "loona.toml"
    path.write_text(
        'host = "192.168.0.244"\ndiscovery_cidr = "192.168.0.0/23"\n'
        f'certificate_sha256 = "{pin}"\n'
    )
    monkeypatch.setattr(battery.ProgramController, "saved_profile", lambda _: {"test": True})
    monkeypatch.setattr(discovery.ssl, "create_default_context", lambda **_: MagicMock())
    checked = []

    def matches(address, expected_pin, _context):
        checked.append(address)
        return address == "192.168.1.246" and expected_pin == pin

    monkeypatch.setattr(discovery, "matches_device", matches)
    pilot = battery.ProgramController(path).pilot
    assert not checked
    assert pilot.reader_factory(pilot.host).host == "192.168.1.246"
    assert checked[0] == "192.168.0.244"
    assert len(checked) == len(set(checked)) <= 510
    assert all(addr.startswith(("192.168.0.", "192.168.1.")) for addr in checked)


def test_camera_identity_is_connection_bound_and_does_not_expose_pin():
    controller = battery.ProgramController.__new__(battery.ProgramController)
    controller.config = {}
    controller.tls = {"ca": Path("ca.pem")}
    pin = "a" * 64
    pilot = controller.make_pilot("192.168.1.244", pin, {})
    assert pilot.camera_device_id != pin
    assert "camera_device_id" not in pilot.status(touch=False)
    pilot.phase = "active"
    pilot.media = MagicMock()
    pilot.media.status.return_value = {"phase": "connected"}
    assert pilot.status(touch=False)["camera_device_id"] == pilot.camera_device_id
    pilot.media.status.return_value = {"phase": "closed"}
    assert "camera_device_id" not in pilot.status(touch=False)


@pytest.mark.parametrize(
    ("host", "cidr"),
    [
        ("192.168.0.244", "192.168.0.0/22"),
        ("192.168.0.244", "192.168.1.0/24"),
        ("192.168.0.244", "192.168.0.5/23"),
        ("192.168.0.244", "192.168.0.244"),
        ("192.168.0.244", 23),
        ("192.168.0.244", "::1/128"),
        ("loona.local", "192.168.0.0/23"),
        ("127.0.0.1", "127.0.0.0/24"),
        ("8.8.8.8", "8.8.8.0/24"),
    ],
)
def test_invalid_range_fails_before_network_access(monkeypatch, host, cidr):
    matches = MagicMock()
    monkeypatch.setattr(discovery, "matches_device", matches)
    monkeypatch.setattr(discovery.ssl, "create_default_context", MagicMock())
    with pytest.raises(ValueError):
        discovery.resolve_device_address(host, "pin", Path("ca.pem"), cidr=cidr)
    matches.assert_not_called()


@pytest.mark.parametrize("host", ["loona.local", "8.8.8.8"])
def test_without_range_non_local_or_named_host_is_left_to_driver(monkeypatch, host):
    matches = MagicMock()
    monkeypatch.setattr(discovery, "matches_device", matches)
    assert discovery.resolve_device_address(host, "pin", Path("ca.pem")) == host
    matches.assert_not_called()
