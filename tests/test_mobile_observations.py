"""M14 replay of historical JPEGs with deliberately unqualified robot poses."""

from hashlib import sha256
import json

import pytest

from venom_module_loona import mobile_observations as mobile
from venom_module_loona.observations import LoonaObservation


JPEG = b"\xff\xd8loona-frame\xff\xd9"
ORIGIN = sha256(JPEG).hexdigest()


@pytest.fixture
def archive(tmp_path):
    (tmp_path / "01_loona_rgb.jpg").write_bytes(JPEG)
    row = {
        "file": "01_loona_rgb.jpg",
        "source": "loona/rgb",
        "requested_utc": "2026-12-31T10:14:06.693+00:00",
        "received_utc": "2026-12-31T11:14:06.696+01:00",
        "bytes": len(JPEG),
        "sha256": ORIGIN,
        "frame_metadata": {
            "media_id": "private-media-session",
            "frame_age_seconds_at_request": 0.06,
            "drive_state": "stop_sent",
        },
    }
    path = tmp_path / "manifest.json"

    def write(*rows):
        path.write_text(json.dumps({"samples": rows}), encoding="utf-8")
        return path

    return row, write


def test_archive_is_read_only_and_preserves_receipt_not_capture(archive):
    row, write = archive
    path = write({"source": "rider/rgb"}, row)
    before = path.read_bytes()
    result = mobile.read_archive(path)
    assert result == mobile.read_archive(path)
    assert path.read_bytes() == before
    assert (path.parent / row["file"]).read_bytes() == JPEG
    assert result["rejected"] == [] and result["issues"] == []
    assert result["manifest_sha256"] == sha256(before).hexdigest()
    (evidence,) = result["observations"]
    assert evidence == {
        "source_id": "loona",
        "record_ref": f"{result['manifest_sha256']}/{row['file']}",
        "evidence_sha256": ORIGIN,
        "image_sha256": ORIGIN,
        "evidence_kind": "camera",
        "capture_clock_id": None,
        "captured_ms": None,
        "uncertainty_ms": None,
        "telemetry_available": False,
        "odometry_available": False,
        "local_pose": None,
        "zone_hint": None,
        "head_tilt_deg": None,
        "received_utc": "2026-12-31T10:14:06.696000+00:00",
        "publication_age_ms": 60.0,
        "transport_session_sha256": sha256(b"private-media-session").hexdigest(),
        "drive_state": "stop_sent",
    }
    assert "private-media-session" not in str(result)


@pytest.mark.parametrize("bad_timestamp", [None, "invalid", "2026-12-31T10:14:06"])
@pytest.mark.parametrize(
    "bad_age", [None, True, -0.5, float("nan"), float("inf"), 1e308, 10**400, 1e15]
)
def test_missing_or_invalid_timing_keeps_only_image_evidence(
    archive, bad_timestamp, bad_age
):
    row, write = archive
    row["received_utc"] = bad_timestamp
    row["frame_metadata"]["frame_age_seconds_at_request"] = bad_age
    row["frame_metadata"]["drive_state"] = ["not a state"]
    result = mobile.read_archive(write(row))
    (evidence,) = result["observations"]
    assert evidence["received_utc"] is None
    assert evidence["publication_age_ms"] is None
    assert evidence["drive_state"] is None
    assert evidence["captured_ms"] is None
    assert result["rejected"] == []
    assert {issue["reason"] for issue in result["issues"]} == {
        "receipt_clock_missing_or_invalid",
        "publication_age_missing_or_invalid",
    }


def test_missing_frame_metadata(archive):
    row, write = archive
    del row["frame_metadata"]
    result = mobile.read_archive(write(row))
    (evidence,) = result["observations"]
    assert evidence["transport_session_sha256"] is None
    assert evidence["publication_age_ms"] is None
    assert evidence["telemetry_available"] is False
    assert evidence["head_tilt_deg"] is None


@pytest.mark.parametrize(
    "change,reason",
    [
        ({"file": "../other.jpg"}, "invalid_record_ref"),
        ({"file": "/tmp/image.jpg"}, "invalid_record_ref"),
        ({"file": "outside\\image.jpg"}, "invalid_record_ref"),
        ({"file": "a\x00b.jpg"}, "invalid_record_ref"),
        ({"file": "spaces are invalid.jpg"}, "invalid_record_ref"),
        ({"file": "missing.jpg"}, "missing_file"),
        ({"sha256": "0" * 64}, "image_digest_mismatch"),
        ({"bytes": len(JPEG) + 1}, "image_size_mismatch"),
        ({"bytes": True}, "image_size_mismatch"),
    ],
)
def test_rejected_record_does_not_discard_valid_peer(archive, change, reason):
    row, write = archive
    result = mobile.read_archive(write({**row, **change}, row))
    assert len(result["observations"]) == 1
    assert result["rejected"] == [{"sample_index": 0, "reason": reason}]


def test_archive_image_must_be_contained_valid_and_bounded(archive, tmp_path):
    row, write = archive
    outside = tmp_path.parent / f"{tmp_path.name}-outside.jpg"
    outside.write_bytes(JPEG)
    (tmp_path / "escape.jpg").symlink_to(outside)
    (tmp_path / "not_jpeg.jpg").write_bytes(b"not a JPEG")
    (tmp_path / "large.jpg").write_bytes(b"X" * (mobile.MAX_JPEG_BYTES + 1))
    result = mobile.read_archive(
        write(
            {**row, "file": "escape.jpg"},
            {**row, "file": "not_jpeg.jpg"},
            {**row, "file": "large.jpg"},
            None,
        )
    )
    assert result["observations"] == []
    assert [r["reason"] for r in result["rejected"]] == [
        "invalid_record_ref",
        "invalid_jpeg",
        "file_too_large",
        "invalid_sample",
    ]


def test_unreadable_image_is_reported_without_discarding_others(archive, monkeypatch):
    row, write = archive
    path = write(row, {**row, "file": "unreadable.jpg"})
    original = mobile._read_bounded

    def denied(image, limit):
        if image.name == "unreadable.jpg":
            raise OSError("private filesystem details")
        return original(image, limit)

    monkeypatch.setattr(mobile, "_read_bounded", denied)
    result = mobile.read_archive(path)
    assert len(result["observations"]) == 1
    assert result["rejected"] == [{"sample_index": 1, "reason": "unreadable_image"}]


@pytest.mark.parametrize("manifest", [b"{broken", b"[]", b"{}", b"\xff"])
def test_invalid_manifest_is_rejected(tmp_path, manifest):
    path = tmp_path / "manifest.json"
    path.write_bytes(manifest)
    with pytest.raises(ValueError, match="invalid_archive_manifest"):
        mobile.read_archive(path)


@pytest.fixture
def sample():
    session = sha256(b"session").hexdigest()
    epoch = sha256(b"epoch").hexdigest()
    return LoonaObservation(
        {
            "version": 1,
            "source": "loona",
            "pipeline_revision": "loona-webrtc-jpeg-v1",
            "origin_id": ORIGIN,
            "session_id": session,
            "epoch": epoch,
            "sequence": 1,
            "frame_id": sha256(f"{session}:{epoch}:1".encode()).hexdigest(),
            "clock": "host_monotonic",
            "time_kind": "publication",
            "source_ms": 12000.0,
            "received_ms": 12750.0,
            "age_floor_ms": 750.0,
            "exposure": None,
        },
        JPEG,
    )


def test_passive_publication_clock_never_becomes_capture(sample):
    evidence = mobile.normalize_observation(sample, record_ref="ep/frame-01")
    assert evidence["published_ms"] == 12000.0
    assert evidence["received_ms"] == 12750.0
    assert evidence["publication_age_ms"] == 750.0
    assert evidence["publication_clock_id"] == evidence["receipt_clock_id"]
    assert evidence["capture_clock_id"] is None
    assert evidence["captured_ms"] is None
    assert evidence["local_pose"] is None
    assert not evidence["odometry_available"]


@pytest.mark.parametrize(
    "change,reason",
    [
        ({"source": "rider"}, "invalid_passive_evidence"),
        ({"origin_id": "0" * 64}, "invalid_passive_evidence"),
        ({"clock": "device"}, "invalid_passive_evidence"),
        ({"time_kind": "capture"}, "invalid_passive_evidence"),
        ({"exposure": 100}, "invalid_passive_evidence"),
        ({"session_id": "raw-secret"}, "invalid_passive_evidence"),
        ({"sequence": 0}, "invalid_passive_evidence"),
        ({"sequence": 2}, "invalid_passive_evidence"),
        ({"received_ms": 11999.0}, "invalid_publication_clock"),
        ({"source_ms": -1}, "invalid_publication_clock"),
        ({"received_ms": float("nan")}, "invalid_publication_clock"),
        ({"age_floor_ms": 751.0}, "invalid_publication_clock"),
        ({"age_floor_ms": None}, "invalid_publication_clock"),
        (
            {"source_ms": 2**53, "received_ms": 2**53 + 750},
            "invalid_publication_clock",
        ),
    ],
)
def test_passive_evidence_rejects_bad_clock_and_provenance(sample, change, reason):
    broken = LoonaObservation({**sample.metadata, **change}, sample.jpeg)
    with pytest.raises(ValueError, match=reason):
        mobile.normalize_observation(broken, record_ref="ep/frame-01")


@pytest.mark.parametrize(
    "record_ref", [" ", "../frame.jpg", "ep/../frame", "ep/a b", "C:/file"]
)
def test_invalid_record_reference(sample, record_ref):
    with pytest.raises(ValueError, match="invalid_record_ref"):
        mobile.normalize_observation(sample, record_ref=record_ref)


def test_duplicate_archive_record_does_not_poison_vision_batch(archive):
    row, write = archive
    result = mobile.read_archive(write(row, row))
    assert len(result["observations"]) == 1
    assert result["rejected"] == [
        {"sample_index": 1, "reason": "duplicate_archive_record"}
    ]
