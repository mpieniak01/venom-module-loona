"""Locate the pinned Loona after a local IPv4 address change."""

import hmac
import ipaddress
import socket
import ssl
from concurrent.futures import ThreadPoolExecutor, as_completed
from hashlib import sha256
from pathlib import Path

from loona_robot.telemetry import PORT

LOCAL_NETWORKS = tuple(
    ipaddress.IPv4Network(network)
    for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)
CONNECT_TIMEOUT = 0.6
HANDSHAKE_TIMEOUT = 0.9
MAX_WORKERS = 32


def matches_device(host: str, pin: str, context: ssl.SSLContext) -> bool:
    try:
        with socket.create_connection((host, PORT), timeout=CONNECT_TIMEOUT) as connection:
            connection.settimeout(HANDSHAKE_TIMEOUT)
            with context.wrap_socket(connection, server_hostname=host) as stream:
                certificate = stream.getpeercert(binary_form=True)
                return bool(certificate and hmac.compare_digest(sha256(certificate).hexdigest(), pin))
    except OSError:
        return False


def resolve_device_address(host: str, pin: str, ca: Path) -> str:
    try:
        address = ipaddress.IPv4Address(host)
    except ipaddress.AddressValueError:
        return host
    if not any(address in network for network in LOCAL_NETWORKS):
        return host

    # Discovery checks the server only. The authorized client credentials
    # are used later by the normal driver, on the matching address.
    context = ssl.create_default_context(cafile=str(ca))
    context.check_hostname = False
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.verify_flags &= ~ssl.VERIFY_X509_STRICT

    if matches_device(host, pin, context):
        return host

    network = ipaddress.IPv4Network((address, 24), strict=False)
    with ThreadPoolExecutor(max_workers=MAX_WORKERS, thread_name_prefix="loona-discovery") as pool:
        probes = {
            pool.submit(matches_device, str(candidate), pin, context): str(candidate)
            for candidate in network.hosts()
            if candidate != address
        }
        try:
            for probe in as_completed(probes):
                if probe.result():
                    return probes[probe]
        finally:
            for probe in probes:
                probe.cancel()
    raise ConnectionError(f"Nie znaleziono znanej Loony po certyfikacie w sieci {network}.")
