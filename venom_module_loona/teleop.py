"""One operator, one camera, one short-lived permit. No network activity on import."""

from __future__ import annotations

from dataclasses import dataclass
from time import monotonic
from typing import Literal
from uuid import uuid4

from loona_robot.controller import Pilot
from pydantic import BaseModel, ConfigDict, Field

MIN_BATTERY = 20
LEASE = 0.350
MAX_RUN = 2.0
DIRECTIONS = {
    "forward": ("forward-stop", 270),
    "backward": ("backward-stop", 90),
    "left": ("opposite-turn-stop", 174),
    "right": ("turn-stop", 14),
}


class ControlSample(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    media: str = Field(pattern=r"^[a-f0-9-]{36}$")
    token: str = Field(pattern=r"^([a-f0-9-]{36})?$")
    operator_ready: bool
    intent: Literal["neutral", "hold", "move"]
    direction: Literal["forward", "backward", "left", "right"] | None = None
    speed: int = Field(default=0, ge=0, le=40)
    # Signed horizontal offset of the left stick in percent, right positive.
    steer: int = Field(default=0, ge=-100, le=100)
    head: int | None = Field(default=None, ge=300, le=550)
    frame: int = Field(gt=0)


@dataclass
class Control:
    media: str
    generation: int
    session: str
    issued: float
    frame: int
    changed: float
    token: str = ""
    until: float = 0
    operation: str | None = None
    direction: str | None = None
    speed: int = 0
    angle: int = 0
    steps: object = None
    limit: float = 0


class TeleopPilot(Pilot):
    """Reuse the active SDK session, command queue, transport and STOP thread."""

    control: Control | None = None

    def _stop_pulse(self, robot, pulse):
        if self.control and self.control.operation == pulse.operation["id"]:
            self.control = None
        return super()._stop_pulse(robot, pulse)

    def submit_interrupt(self, action):
        if self.control and self.control.operation:
            self._movement_until = 0
        self.control = None
        return super().submit_interrupt(action)

    def status(self, *, touch=True):
        with self.lock:
            status = super().status(touch=touch)
            if self.control and monotonic() < self.control.until:
                status.update(busy=True, movement_token=None)
            return status

    def submit(self, action, message):
        if action == "teleop":
            return self.control_sample(**message)
        with self.lock:
            if self.control and action not in {"stop", "close", "note"}:
                if action == "media-close":
                    self.submit_interrupt("stop")
                elif self.control.operation or monotonic() < self.control.until:
                    raise ValueError("TELEOP_BUSY")
                else:
                    self.control = None
            return super().submit(action, message)

    def _healthy(self, media, now):
        sample = self.readings or {}
        battery_at = sample.get("battery_sample_at")
        return (
            self.phase == "active"
            and self.mode == 1000
            and self.posture == 50000
            and self.session_operation
            and not self.session_expiring
            and not self.closing_operation
            and not self._drive_failed
            and not self.blockly_running
            and self.media
            and self.media.client_id == media
            and self.media.phase == "connected"
            and not self.media_request
            and not self.media_stopping
            and (sample.get("battery") or 0) >= MIN_BATTERY
            and battery_at is not None
            and 0 <= now - battery_at <= 30
        )

    def control_sample(self, sample: ControlSample, generation: int):
        with self.lock:
            try:
                return self._accept(sample, generation, monotonic())
            except (ValueError, RuntimeError):
                if self.control:
                    self.submit_interrupt("stop")
                raise

    def _accept(self, sample, generation, now):
        charge = (self.readings or {}).get("battery")
        if charge is not None and charge < MIN_BATTERY:
            raise ValueError("TELEOP_LOW_BATTERY")
        if sample.steer and (sample.intent != "move" or sample.direction not in ("forward", "backward")):
            raise ValueError("TELEOP_DIRECTION")
        if not sample.operator_ready or not self._healthy(sample.media, now):
            raise ValueError("TELEOP_NOT_READY")
        c = self.control
        if not sample.token:
            if (
                sample.intent != "neutral"
                or sample.head is not None
                or self.moving
                or self.pending
                or self.drive_state != "stop_sent"
                or (c and now < c.until)
            ):
                raise ValueError("TELEOP_NEUTRAL")
            c = Control(
                sample.media, generation, self.session_operation, now, sample.frame, now
            )
            self.control = c
        if (
            not c
            or c.token != sample.token
            or c.generation != generation
            or c.media != sample.media
            or c.session != self.session_operation
            or (sample.token and now >= c.until)
            or sample.frame < c.frame
            or now - c.changed >= 0.300
        ):
            raise ValueError("TELEOP_EXPIRED")
        if sample.frame > c.frame:
            c.changed, c.frame = now, sample.frame
        head_pending = False
        if sample.intent == "move":
            if not sample.direction or sample.speed < 1 or sample.head is not None:
                raise ValueError("TELEOP_DIRECTION")
            self._drive(c, sample, now)
            state = "moving"
        else:
            if (
                sample.direction
                or sample.speed
                or c.operation
                or self.moving
                or self.drive_state != "stop_sent"
            ):
                raise ValueError("TELEOP_RELEASE")
            if sample.head is not None:
                if sample.intent != "neutral":
                    raise ValueError("TELEOP_HEAD")
                if self.pending:
                    head_pending = True
                elif self.pose["left_waist"] != sample.head:
                    super().submit(
                        "pose",
                        {
                            "axis": "head",
                            "position": sample.head,
                            "observed_ready": True,
                        },
                    )
            c.until = now + LEASE
            state = "ready" if sample.intent == "neutral" else "held"
        c.token, c.issued = str(uuid4()), now
        reply = {"token": c.token, "state": state}
        if head_pending:
            return {**reply, "head_pending": True}
        return reply

    def _drive(self, c, sample, now):
        action, angle = DIRECTIONS[sample.direction]
        # Stay inside the selected forward/reverse sector, with a 45 degree arc.
        offset = round(45 * sample.steer / 100)
        angle += offset if sample.direction == "forward" else -offset
        deadline = min(c.issued + LEASE, c.changed + 0.300)
        if deadline <= now:
            raise ValueError("TELEOP_EXPIRED")
        if not c.operation:
            if self.drive_state != "stop_sent" or self.pending or self.moving:
                raise ValueError("TELEOP_BUSY")
            token = self._movement_token(now)
            if not token:
                raise ValueError("TELEOP_LOCKED")
            op = super().submit(
                action, {"observed_ready": True, "movement_token": token}
            )
            c.operation, c.direction, c.limit = (
                op["id"],
                sample.direction,
                now + MAX_RUN,
            )
            self._movement_until = min(self._movement_until, deadline)
        elif (
            sample.direction != c.direction
            or now >= c.limit
            or not self._pulse
            or self._pulse.operation["id"] != c.operation
            or self._pulse.stopped
            or self._pulse.interrupt.is_set()
            or self.pending
            or not self.moving
        ):
            raise ValueError("TELEOP_RELEASE")
        elif c.steps is None:
            raise ValueError("TELEOP_BUSY")
        elif not c.steps:
            # One pending sample at most. Only the SDK session loop writes steering frames.
            c.steps.append((now, sample.speed, angle))
        c.speed, c.angle = sample.speed, angle
        c.until = min(c.limit, deadline)

    def _start_pulse(self, robot, command, turn_steps):
        with self.lock:
            c = self.control
            if not c or command["id"] != c.operation:
                return super()._start_pulse(robot, command, turn_steps)
            now = monotonic()
            if now >= c.until or not self._healthy(c.media, now):
                self._movement_until = 0
            deadline = super()._start_pulse(robot, command, turn_steps)
            if not deadline:
                self.control = None
                return 0.0
            # The SDK prepared its discrete profile. Replace it before the first send.
            turn_steps.clear()
            turn_steps.append((now, c.speed, c.angle))
            c.steps = turn_steps
            self.log(
                f"Teleop · {c.direction} · limit {MAX_RUN:g} s · nadzór {LEASE:g} s"
            )
            return c.limit

    def _watch_pulse(self, robot, pulse):
        with self.lock:
            c = self.control
            streamed = c and pulse.operation["id"] == c.operation
        if not streamed:
            return super()._watch_pulse(robot, pulse)
        while True:
            with self.lock:
                if self._pulse is not pulse or pulse.stopped:
                    return
                now = monotonic()
                remaining = c.until - now
                if (
                    self.control is not c
                    or pulse.interrupt.is_set()
                    or remaining <= 0
                    or not self._healthy(c.media, now)
                    or c.session != self.session_operation
                ):
                    self.control = None
                    self._stop_pulse(robot, pulse)
                    return
            pulse.interrupt.wait(min(remaining, 0.025))
