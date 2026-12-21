"""Offline pilot deadlines for a stalled camera and a live operator."""

from collections import deque
from threading import Event
from types import SimpleNamespace

import pytest
from loona_robot import controller as sdk
from pydantic import ValidationError

from venom_module_loona import teleop


@pytest.fixture
def rig(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("No network or real robot in a pilot test")

    robot = SimpleNamespace(now=0.0, mode=sdk.PILOT_MODE, posture=50000)
    monkeypatch.setattr(sdk, "connect_device", forbidden)
    monkeypatch.setattr(sdk, "time", SimpleNamespace(monotonic=lambda: robot.now))
    monkeypatch.setattr(teleop, "monotonic", lambda: robot.now)
    pilot = teleop.TeleopPilot("offline.invalid", reader_factory=forbidden)
    pilot.phase, pilot.session_operation = "active", "offline"
    pilot.mode, pilot.posture = robot.mode, robot.posture
    pilot.media = SimpleNamespace(client_id="a"*36, phase="connected")
    pilot.readings = {"battery": 80, "battery_sample_at": 0}
    pilot.readings_at = 0
    pilot.drive_state = "stop_sent"
    return pilot, robot


@pytest.fixture
def stream(rig):
    pilot, _ = rig

    def send(token="", frame=1, intent="neutral", **kwargs):
        sample = teleop.ControlSample(
            media=pilot.media.client_id, token=token, operator_ready=True,
            intent=intent, frame=frame, **kwargs,
        )
        return pilot.control_sample(sample, 3, allow_direct=True)

    return send


def test_direct_observation_does_not_extend_operator_deadline(rig, stream):
    pilot, robot = rig
    stopped = Event()
    robot.steer = lambda angle=None, **kw: stopped.set() if angle is None else pytest.fail("unexpected write")
    token = stream(observation="direct")["token"]

    def move(speed):
        return stream(token, 1, "move", observation="direct", direction="forward", speed=speed)["token"]

    token = move(8)
    command, pilot.pending, pilot.moving = pilot.pending, None, True
    steps = deque()
    assert pilot._start_pulse(robot, command, steps) == .35
    for i in range(1, 11):
        robot.now = i / 10
        token = move(i)
        assert steps.popleft() == (robot.now, i, 270)
        assert not stopped.is_set()
    assert pilot.control.until == pytest.approx(1.25)
    robot.now = 1.26
    assert stopped.wait(.5)
    assert pilot.control is None and pilot.drive_state == "stop_sent"


@pytest.mark.parametrize("start,end", [("camera", "direct"), ("direct", "camera")])
def test_observation_bound_to_session(rig, stream, start, end):
    pilot, _ = rig
    with pytest.raises(ValidationError):
        stream(observation="invalid")
    token = stream(observation=start)["token"]
    with pytest.raises(ValueError, match="TELEOP_EXPIRED"):
        stream(token, observation=end)
    assert pilot.pending["action"] == "stop"


def test_direct_requires_server_permission_on_each_sample(rig, stream):
    pilot, _ = rig
    sample = teleop.ControlSample(
        media=pilot.media.client_id, operator_ready=True, intent="neutral",
        frame=1, token="", observation="direct",
    )
    with pytest.raises(ValueError, match="TELEOP_DIRECT_DENIED"):
        pilot.control_sample(sample, 3)
    assert pilot.control is None
    token = stream(observation="direct")["token"]
    with pytest.raises(ValueError, match="TELEOP_DIRECT_DENIED"):
        pilot.control_sample(sample.model_copy(update={"token": token}), 3)
    assert pilot.control is None
