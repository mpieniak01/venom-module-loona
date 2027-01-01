"""Offline Vision evidence from saved Loona JPEGs and passive exports."""

from __future__ import annotations

from datetime import UTC, datetime
from hashlib import sha256
import json
from math import isclose, isfinite
from pathlib import Path
import re
from typing import TypeGuard

from .observations import LoonaObservation, MAX_JPEG_BYTES

_MAX_MANIFEST_BYTES = 4 * 1024 * 1024
_SHA256 = re.compile(r"[0-9a-f]{64}")
_RECORD_REF = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,159}")
_MAX_MILLIS = 2**53 - 1
_DRIVE_STATES = {"moving", "stop_sent", "unknown"}


def _read_bounded(path: Path, limit: int) -> bytes:
    if not path.is_file():
        raise ValueError("missing_file")
    with path.open("rb") as stream:
        content = stream.read(limit + 1)
    if len(content) > limit:
        raise ValueError("file_too_large")
    return content


def _digest(value: object) -> bool:
    return isinstance(value, str) and _SHA256.fullmatch(value) is not None


def _nonnegative(value: object) -> TypeGuard[float | int]:
    if not isinstance(value, (float, int)) or isinstance(value, bool):
        return False
    try:
        return isfinite(value) and 0 <= value <= _MAX_MILLIS
    except OverflowError:
        return False


def _jpeg_digest(jpeg: bytes) -> str:
    if (
        not isinstance(jpeg, bytes)
        or len(jpeg) > MAX_JPEG_BYTES
        or not jpeg.startswith(b"\xff\xd8")
        or not jpeg.endswith(b"\xff\xd9")
    ):
        raise ValueError("invalid_jpeg")
    return sha256(jpeg).hexdigest()


def _evidence(record_ref: str, origin: str) -> dict[str, object]:
    if (
        not isinstance(record_ref, str)
        or _RECORD_REF.fullmatch(record_ref) is None
        or record_ref[1:3] == ":/"
        or any(part in {".", ".."} for part in record_ref.split("/"))
    ):
        raise ValueError("invalid_record_ref")
    # These exports contain no frame-synchronized robot pose or exposure clock.
    return {
        "source_id": "loona",
        "record_ref": record_ref,
        "evidence_sha256": origin,
        "image_sha256": origin,
        "evidence_kind": "camera",
        "capture_clock_id": None,
        "captured_ms": None,
        "uncertainty_ms": None,
        "telemetry_available": False,
        "odometry_available": False,
        "local_pose": None,
        "zone_hint": None,
        "head_tilt_deg": None,
    }


def normalize_observation(
    sample: LoonaObservation, *, record_ref: str
) -> dict[str, object]:
    """Convert an existing passive sample without reading a controller or clock."""
    metadata = sample.metadata
    origin = _jpeg_digest(sample.jpeg)
    session, epoch = metadata.get("session_id"), metadata.get("epoch")
    sequence = metadata.get("sequence")
    if (
        metadata.get("source") != "loona"
        or type(metadata.get("version")) is not int
        or metadata.get("version") != 1
        or metadata.get("pipeline_revision") != "loona-webrtc-jpeg-v1"
        or metadata.get("origin_id") != origin
        or metadata.get("clock") != "host_monotonic"
        or metadata.get("time_kind") != "publication"
        or metadata.get("exposure") is not None
        or not _digest(session)
        or not _digest(epoch)
        or type(sequence) is not int
        or sequence < 1
        or metadata.get("frame_id")
        != sha256(f"{session}:{epoch}:{sequence}".encode()).hexdigest()
    ):
        raise ValueError("invalid_passive_evidence")

    published_ms, received_ms, age = (
        metadata.get("source_ms"),
        metadata.get("received_ms"),
        metadata.get("age_floor_ms"),
    )
    if (
        not _nonnegative(published_ms)
        or not _nonnegative(received_ms)
        or not _nonnegative(age)
    ):
        raise ValueError("invalid_publication_clock")
    if received_ms < published_ms or not isclose(
        received_ms - published_ms, age, rel_tol=0, abs_tol=0.001
    ):
        raise ValueError("invalid_publication_clock")

    transport = sha256(f"{session}:{epoch}".encode()).hexdigest()
    clock = f"loona-host-monotonic-{transport}"
    return {
        **_evidence(record_ref, origin),
        "transport_session_sha256": transport,
        "publication_clock_id": clock,
        "published_ms": published_ms,
        "receipt_clock_id": clock,
        "received_ms": received_ms,
        "publication_age_ms": age,
    }


def _received_utc(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value)
        if stamp.tzinfo is not None:
            return stamp.astimezone(UTC).isoformat()
    except (ValueError, OverflowError):
        pass
    return None


def _archive_record(
    row: dict, directory: Path, manifest_sha256: str
) -> tuple[dict[str, object], list[str]]:
    filename = row.get("file")
    if (
        not isinstance(filename, str)
        or not filename.strip()
        or len(filename) > 95
        or "\0" in filename
    ):
        raise ValueError("invalid_record_ref")
    relative = Path(filename)
    if relative.is_absolute() or ".." in relative.parts or "\\" in filename:
        raise ValueError("invalid_record_ref")
    record_ref = f"{manifest_sha256}/{relative.as_posix()}"
    if _RECORD_REF.fullmatch(record_ref) is None or any(
        part in {".", ".."} for part in filename.split("/")
    ):
        raise ValueError("invalid_record_ref")
    image = (directory / relative).resolve()
    if not image.is_relative_to(directory):
        raise ValueError("invalid_record_ref")

    jpeg = _read_bounded(image, MAX_JPEG_BYTES)
    origin = _jpeg_digest(jpeg)
    if row.get("sha256") != origin:
        raise ValueError("image_digest_mismatch")
    if type(row.get("bytes")) is not int or len(jpeg) != row["bytes"]:
        raise ValueError("image_size_mismatch")

    evidence = _evidence(record_ref, origin)
    issues = []
    stamp = _received_utc(row.get("received_utc"))
    if stamp is None:
        issues.append("receipt_clock_missing_or_invalid")
    evidence["received_utc"] = stamp

    metadata = row.get("frame_metadata")
    if not isinstance(metadata, dict):
        metadata = {}
    age = metadata.get("frame_age_seconds_at_request")
    # The original archive records age at request, before the later receipt.
    age_ms = float(age) * 1000 if _nonnegative(age) else None
    if age_ms is not None and not _nonnegative(age_ms):
        age_ms = None
    if age_ms is None:
        issues.append("publication_age_missing_or_invalid")
    evidence["publication_age_ms"] = age_ms
    media = metadata.get("media_id")
    evidence["transport_session_sha256"] = (
        sha256(media.encode()).hexdigest() if isinstance(media, str) and media else None
    )
    drive = metadata.get("drive_state")
    evidence["drive_state"] = (
        drive if isinstance(drive, str) and drive in _DRIVE_STATES else None
    )
    return evidence, issues


def read_archive(manifest: Path) -> dict[str, object]:
    """Read an existing camera-reference manifest and verify its Loona image bytes.

    Other sources are ignored. Invalid Loona records are reported individually
    while usable JPEG evidence survives missing optional timing information.
    No generated pose, live timestamps, controller calls or filesystem writes.
    """
    manifest = manifest.resolve()
    raw = _read_bounded(manifest, _MAX_MANIFEST_BYTES)
    digest = sha256(raw).hexdigest()
    try:
        archive = json.loads(raw)
    except (UnicodeDecodeError, ValueError):
        raise ValueError("invalid_archive_manifest") from None
    if not isinstance(archive, dict) or not isinstance(archive.get("samples"), list):
        raise ValueError("invalid_archive_manifest")

    observations = []
    seen_refs: set[str] = set()
    rejected = []
    issues: list[dict[str, object]] = []
    for index, row in enumerate(archive["samples"]):
        if not isinstance(row, dict):
            rejected.append({"sample_index": index, "reason": "invalid_sample"})
            continue
        if row.get("source") != "loona/rgb":
            continue
        try:
            evidence, warnings = _archive_record(row, manifest.parent, digest)
        except ValueError as exc:
            rejected.append({"sample_index": index, "reason": str(exc)})
            continue
        except OSError:
            rejected.append({"sample_index": index, "reason": "unreadable_image"})
            continue
        reference = str(evidence["record_ref"])
        if reference in seen_refs:
            rejected.append(
                {"sample_index": index, "reason": "duplicate_archive_record"}
            )
            continue
        seen_refs.add(reference)
        observations.append(evidence)
        issues.extend({"sample_index": index, "reason": reason} for reason in warnings)
    return {
        "schema_version": 1,
        "source_id": "loona",
        "manifest_sha256": digest,
        "observations": observations,
        "rejected": rejected,
        "issues": issues,
    }
