"""Track battery freshness independently of the SDK's shared telemetry clock."""

from functools import partial
from hashlib import sha256
from time import monotonic

from loona_robot import LoonaController, protocol
from loona_robot.transport import Reader

from .discovery import discovery_network, resolve_device_address
from .teleop import TeleopPilot


class BatteryReader(Reader):
    battery_at: float | None = None

    def open_reader(self, stream):
        self.battery_at = None
        super().open_reader(stream)

    def _record_telemetry(self, frame):
        super()._record_telemetry(frame)
        if (
            frame.command == protocol.COMM_BATTERY
            and len(frame.body) >= 2
            and int.from_bytes(frame.body[:2], "little") <= 100
        ):
            self.battery_at = monotonic()


class BatteryPilot(TeleopPilot):
    camera_device_id: str | None = None

    def update_readings(self, robot, *, received=False):
        super().update_readings(robot, received=received)
        if self.readings is not None:
            self.readings = {**self.readings, "battery_sample_at": robot.battery_at}

    def status(self, *, touch=True):
        with self.lock:
            status = super().status(touch=touch)
            status["media_request_pending"] = self.media_request is not None
        if (
            self.camera_device_id
            and status["phase"] == "active"
            and status["media"]
            and status["media"]["phase"] == "connected"
        ):
            status["camera_device_id"] = self.camera_device_id
        readings = status["readings"]
        if readings is not None:
            sample_at = readings.pop("battery_sample_at", None)
            readings["battery_age_seconds"] = (
                max(0.0, monotonic() - sample_at) if sample_at is not None else None
            )
        return status


class ProgramController(LoonaController):
    def make_pilot(self, host, pin, profile):
        cidr = self.config.get("discovery_cidr")
        discovery_network(host, cidr)  # Reject invalid configuration before starting a session.
        reader = partial(BatteryReader, fingerprint=pin, tls=self.tls)

        def connect_reader(current_host, **options):
            address = resolve_device_address(current_host, pin, self.tls["ca"], cidr=cidr)
            if address != current_host:
                with pilot.lock:
                    pilot.host = address
                    pilot.log(f"Znaleziono Loonę pod nowym adresem {address}.")
            return reader(address, **options)

        pilot = BatteryPilot(host, reader_factory=connect_reader, profile=profile)
        pilot.camera_device_id = sha256(
            b"venom-loona-camera\0" + pin.encode("ascii")
        ).hexdigest()
        return pilot
