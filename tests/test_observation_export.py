"""Exercise the actual SDK buffer, with no transport, control or camera."""

from hashlib import sha256
from threading import Lock
from types import SimpleNamespace

import pytest
from loona_robot import controller as sdk
from loona_robot import media

from venom_module_loona import mobile_observations, observations

# JPEG envelopes are opaque to the bridge. Pixel decoding is a separate step.
FIRST = b"\xff\xd8first\xff\xd9"
SECOND = b"\xff\xd8second\xff\xd9"


@pytest.fixture
def rig(monkeypatch):
    def forbidden(*args, **kwargs):
        pytest.fail("Passive reads must not request status, tokens or a connection")

    state = SimpleNamespace(now=12.0, reader=observations.LoonaObservationReader())
    clock = SimpleNamespace(monotonic=lambda: state.now, time=lambda: 0)
    monkeypatch.setattr(media, "time", clock)
    monkeypatch.setattr(observations, "time", clock)
    monkeypatch.setattr(sdk, "connect_device", forbidden)
    pilot = sdk.Pilot("offline.invalid", reader_factory=forbidden)
    pilot.phase = "active"
    pilot.session_operation = "private-session"
    pilot.media = sdk.PilotMedia(None)
    pilot.media.phase = "connected"
    monkeypatch.setattr(pilot, "status", forbidden)
    monkeypatch.setattr(pilot, "submit", forbidden)
    monkeypatch.setattr(pilot.media.video, "status", forbidden)
    state.pilot = pilot
    state.controller = SimpleNamespace(lock=Lock(), pilot=pilot)
    state.video = pilot.media.video
    state.read = lambda: state.reader.read(state.controller, episode_id="ep")
    return state


def test_publication_is_an_age_floor_and_never_a_capture(rig):
    seen = rig.pilot.last_seen
    rig.video.publish(FIRST)
    rig.now += 0.75
    sample = rig.read()
    assert sample.jpeg is FIRST
    session = sha256(b"private-session").hexdigest()
    epoch = sha256(rig.pilot.media.client_id.encode()).hexdigest()
    assert sample.metadata == {
        "version": 1,
        "source": "loona",
        "episode_id": "ep",
        "session_id": session,
        "epoch": epoch,
        "sequence": 1,
        "pipeline_revision": "loona-webrtc-jpeg-v1",
        "frame_id": sha256(f"{session}:{epoch}:1".encode()).hexdigest(),
        "origin_id": sha256(FIRST).hexdigest(),
        "clock": "host_monotonic",
        "time_kind": "publication",
        "source_ms": 12000.0,
        "received_ms": 12750.0,
        "age_floor_ms": 750.0,
        "exposure": None,
        "quality": "unknown",
        "model_version": None,
        "profile": None,
        "calibration_id": None,
        "track_id": None,
        "zone": None,
        "features": {},
    }
    assert not rig.pilot._tokens and rig.pilot.last_seen == seen
    evidence = mobile_observations.normalize_observation(sample, record_ref="ep/1")
    assert evidence["evidence_sha256"] == sample.metadata["origin_id"]
    assert evidence["image_sha256"] == sample.metadata["origin_id"]
    assert evidence["publication_age_ms"] == 750.0
    assert evidence["captured_ms"] is None
    assert evidence["local_pose"] is None


def test_frozen_frame_replay_and_counter_rollback(rig):
    rig.video.publish(FIRST)
    assert rig.read()
    assert rig.read() is None
    rig.video.publish(FIRST)
    assert rig.read() is None
    rig.video.publish(SECOND)
    assert rig.read().metadata["sequence"] == 3
    rig.video.publish(FIRST)
    assert rig.read() is None
    rig.video.frames = 0
    rig.video.publish(b"\xff\xd8old\xff\xd9")
    assert rig.read() is None


def test_reopening_media_allows_counter_restart_under_a_new_epoch(rig):
    rig.video.publish(FIRST)
    first = rig.read().metadata
    rig.pilot.media = sdk.PilotMedia(None)
    rig.pilot.media.phase = "connected"
    rig.pilot.media.video.publish(SECOND)
    second = rig.read().metadata
    assert first["session_id"] == second["session_id"]
    assert first["sequence"] == second["sequence"] == 1
    assert first["epoch"] != second["epoch"]
    assert first["frame_id"] != second["frame_id"]


@pytest.mark.parametrize(
    "change", ["counter", "buffer", "disconnect", "peer", "session"]
)
def test_changes_during_hash_drop_the_sample(rig, monkeypatch, change):
    rig.video.publish(FIRST)

    def interrupted(data):
        if change == "counter":
            rig.video.publish(SECOND)
        elif change == "buffer":
            replacement = media.Video()
            replacement.publish(FIRST)
            rig.pilot.media.video = replacement
        elif change == "disconnect":
            rig.pilot.media = None
        elif change == "peer":
            rig.pilot.media.client_id = "replacement"
        else:
            rig.pilot.session_operation = "replacement"
        return sha256(data)

    monkeypatch.setattr(observations, "sha256", interrupted)
    assert rig.read() is None


@pytest.mark.parametrize("elapsed", [-1.0, float("nan"), media.FRESH_SECONDS])
def test_unusable_publication_age(rig, elapsed):
    rig.video.publish(FIRST)
    rig.now += elapsed
    assert rig.read() is None


def test_absent_closing_or_unavailable_session(rig):
    with pytest.raises(ValueError, match="invalid_episode_id"):
        rig.reader.read(rig.controller, episode_id="  ")
    assert rig.reader.read(None, episode_id="ep") is None
    assert rig.read() is None
    rig.video.publish(FIRST)
    rig.pilot.media_request = {"action": "media-close"}
    assert rig.read() is None
    rig.pilot.media_request = None
    rig.video.close()
    assert rig.read() is None
    rig.controller.pilot = None
    assert rig.read() is None


@pytest.mark.parametrize(
    "payload",
    [b"invalid", b"\xff\xd8" + bytes(524288) + b"\xff\xd9"],
    ids=("invalid", "oversized"),
)
def test_bad_or_oversized_envelope(rig, payload):
    rig.video.publish(payload)
    assert rig.read() is None


def test_inconsistent_sdk_result(rig, monkeypatch):
    rig.video.publish(FIRST)
    monkeypatch.setattr(rig.video, "get_frame", lambda **kw: (FIRST, 2, 1))
    assert rig.read() is None


def test_contended_locks_are_a_miss(rig, monkeypatch):
    rig.video.publish(FIRST)
    with rig.controller.lock:
        assert rig.read() is None
    with rig.reader._lock:
        assert rig.read() is None
    with monkeypatch.context() as patch:
        patch.setattr(rig.pilot, "lock", Lock())
        with rig.pilot.lock:
            assert rig.read() is None
    with monkeypatch.context() as patch:
        patch.setattr(rig.video, "condition", Lock())
        with rig.video.condition:
            assert rig.read() is None
    assert rig.read()


def test_delayed_upload_does_not_establish_capture_time(rig):
    image = FIRST
    rig.now += 3  # Time spent before the browser upload reaches the SDK.
    rig.video.publish(image)
    metadata = rig.read().metadata
    assert metadata["source_ms"] == metadata["received_ms"] == 15000.0
    assert metadata["age_floor_ms"] == 0
    assert metadata["time_kind"] == "publication"
    assert metadata["exposure"] is None
