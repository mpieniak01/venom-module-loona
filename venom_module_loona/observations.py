"""Passive, single-frame export from the existing Loona SDK 0.3.0 pilot."""

from __future__ import annotations

import time
from collections import deque
from contextlib import ExitStack
from dataclasses import dataclass
from hashlib import sha256
from math import isfinite
from threading import Lock

from loona_robot import LoonaController
from loona_robot.controller import Pilot, PilotMedia
from loona_robot.media import FRESH_SECONDS, Video

MAX_JPEG_BYTES = 512 * 1024  # SDK POST /media/{peer}/frame


@dataclass(frozen=True)
class LoonaObservation:
    metadata: dict[str, object]
    jpeg: bytes


@dataclass(frozen=True)
class _Snapshot:
    pilot: Pilot
    media: PilotMedia
    video: Video
    session: str
    peer: str
    jpeg: bytes
    sequence: int
    published_ms: float


def _latest(controller: LoonaController) -> _Snapshot | None:
    # Follow the SDK's lock order. Never queue behind a busy pilot or publisher.
    with ExitStack() as locks:
        if not controller.lock.acquire(False):
            return None
        locks.callback(controller.lock.release)
        pilot = controller.pilot
        if pilot is None or not pilot.lock.acquire(False):
            return None
        locks.callback(pilot.lock.release)
        media = pilot.media
        if (
            pilot.phase != "active"
            or not pilot.session_operation
            or pilot.session_expiring
            or pilot.closing_operation
            or pilot.media_request
            or pilot.media_stopping
            or media is None
            or media.phase != "connected"
            or not media.client_id
            or media.stopped
            or media.error
        ):
            return None

        video = media.video
        if not video.condition.acquire(False):
            return None
        locks.callback(video.condition.release)
        # Video.condition uses an RLock. Hold it across get_frame and last_frame.
        # The third return value is always 1 and cannot identify the session.
        jpeg, sequence, _ = video.get_frame(timeout=0)
        if (
            not isinstance(jpeg, bytes)
            or len(jpeg) > MAX_JPEG_BYTES
            or not jpeg.startswith(b"\xff\xd8")
            or not jpeg.endswith(b"\xff\xd9")
            or type(sequence) is not int
            or sequence < 1
            or sequence != video.frames
            or jpeg is not video.frame
        ):
            return None
        return _Snapshot(
            pilot,
            media,
            video,
            pilot.session_operation,
            media.client_id,
            jpeg,
            sequence,
            video.last_frame * 1000,
        )


class LoonaObservationReader:
    """Keep one reader per controller. A miss never waits for the next frame."""

    def __init__(self) -> None:
        self._lock = Lock()
        self._generation: tuple[str, str] | None = None
        self._sequence = 0
        self._origins: deque[str] = deque(maxlen=64)

    def read(
        self, controller: LoonaController | None, *, episode_id: str
    ) -> LoonaObservation | None:
        if not isinstance(episode_id, str) or not episode_id.strip():
            raise ValueError("invalid_episode_id")
        if controller is None or not self._lock.acquire(False):
            return None
        try:
            frame = _latest(controller)
            if frame is None:
                return None
            generation = frame.session, frame.peer
            if generation == self._generation and frame.sequence <= self._sequence:
                return None

            # Hash outside all SDK locks, then reject a change of pilot, media,
            # buffer or publication during the read. No status or token requests.
            origin = sha256(frame.jpeg).hexdigest()
            if _latest(controller) != frame:
                return None
            received_ms = time.monotonic() * 1000
            age_ms = received_ms - frame.published_ms
            if not (
                isfinite(received_ms)
                and frame.published_ms >= 0
                and 0 <= age_ms < FRESH_SECONDS * 1000
            ):
                return None
            self._generation, self._sequence = generation, frame.sequence
            if origin in self._origins:
                return None
            self._origins.append(origin)
            return LoonaObservation(
                _metadata(frame, episode_id, origin, received_ms, age_ms), frame.jpeg
            )
        finally:
            self._lock.release()


def _metadata(
    frame: _Snapshot, episode_id: str, origin: str, received_ms: float, age_ms: float
) -> dict[str, object]:
    # Keep pilot operation and browser signaling identifiers out of exports.
    session = sha256(frame.session.encode()).hexdigest()
    epoch = sha256(frame.peer.encode()).hexdigest()
    frame_id = sha256(f"{session}:{epoch}:{frame.sequence}".encode()).hexdigest()
    return {
        "version": 1,
        "episode_id": episode_id,
        "source": "loona",
        "session_id": session,
        "epoch": epoch,
        "pipeline_revision": "loona-webrtc-jpeg-v1",
        "frame_id": frame_id,
        "origin_id": origin,
        "sequence": frame.sequence,
        "clock": "host_monotonic",
        "time_kind": "publication",
        "source_ms": frame.published_ms,
        "age_floor_ms": age_ms,
        "received_ms": received_ms,
        "exposure": None,
        "quality": "unknown",
        "profile": None,
        "model_version": None,
        "calibration_id": None,
        "track_id": None,
        "zone": None,
        "features": {},
    }
