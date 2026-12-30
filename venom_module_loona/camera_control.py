"""Stop robot media and change confirmed privacy settings within a reservation."""

from __future__ import annotations

import asyncio
import math
from typing import Annotated, Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field, StrictBool

from .service import LoonaService

PrivacyKey = Literal["camera", "microphone", "voice_interaction", "ai_draw"]
PRIVACY_KEYS = ("camera", "microphone", "voice_interaction", "ai_draw")


class CameraControlRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    key: PrivacyKey
    enabled: StrictBool
    reservation_generation: Annotated[int, Field(ge=0)]


def camera_control_status(service: LoonaService) -> dict:
    pilot = service.controller
    reservation = service.reservation.status(pilot)
    status = pilot.status(touch=False) if pilot is not None else {}
    readings = status.get("readings") or {}
    age = readings.get("age_seconds")
    observed = type(age) in (float, int) and math.isfinite(age) and 0 <= age <= 60
    active = status.get("phase") == "active" and status.get("mode") == 1000
    settings = readings.get("settings") or {}
    controls = {
        key: settings[key]
        for key in PRIVACY_KEYS
        if key in settings and type(settings[key]) is bool and (observed or active)
    }
    enabled = controls.get("camera")
    media = status.get("media") or {}
    frame_age = media.get("frame_age_seconds")
    valid_frame_age = (
        type(frame_age) in (float, int) and math.isfinite(frame_age) and frame_age >= 0
    )
    streaming = (
        active
        and media.get("phase") == "connected"
        and valid_frame_age
        and frame_age <= 2.5
    )
    stopping = bool(status.get("media_stopping"))
    available = (
        True
        if active or observed
        else (False if service.configuration == "unconfigured" else None)
    )
    reason = (
        "stopping"
        if stopping
        else "transition"
        if service.camera_control_lock.locked()
        else "live"
        if streaming
        else "powered_off"
        if available is True and enabled is False
        else "frame_expired"
        if media and valid_frame_age
        else "starting"
        if media
        else "media_idle"
        if enabled is True
        else "unknown"
    )
    return {
        "available": available,
        "enabled": enabled,
        "streaming": streaming,
        "reason": reason,
        "controls": controls,
        "controllable": (
            reservation.phase == "reserved"
            and active
            and status.get("drive_state") == "stop_sent"
            and not status.get("busy")
            and service.program.phase != "running"
            and bool(controls)
            and not service.camera_control_lock.locked()
        ),
        "reservation_generation": reservation.generation,
        "media_active": bool(media),
        "media_stopping": stopping,
        "media_id": media.get("id"),
        "frame_age_seconds": frame_age if valid_frame_age else None,
    }


def _require_reservation(service: LoonaService, generation: int):
    pilot = service.controller
    state = service.reservation.status(pilot)
    if pilot is None or state.phase != "reserved" or generation != state.generation:
        raise HTTPException(409, "camera_reservation_required")
    status = pilot.status(touch=False)
    if (
        status.get("phase") != "active"
        or status.get("mode") != 1000
        or status.get("drive_state") != "stop_sent"
        or service.program.phase == "running"
    ):
        raise HTTPException(409, "camera_control_busy")
    return pilot, status


async def _confirmed(service, generation, pilot, operation):
    deadline = asyncio.get_running_loop().time() + 8
    while asyncio.get_running_loop().time() < deadline:
        _require_reservation(service, generation)
        result = pilot.operation(operation["id"])
        if result is None or result["state"] in {"cancelled", "failed"}:
            raise HTTPException(409, "camera_command_failed")
        if result["state"] in {"confirmed", "completed"}:
            return
        await asyncio.sleep(0.15)
    raise HTTPException(504, "camera_confirmation_timeout")


async def set_camera_control(
    service: LoonaService, request: CameraControlRequest
) -> dict:
    generation = request.reservation_generation
    async with service.camera_control_lock:
        with service.media_admission_lock:
            pilot, status = _require_reservation(service, generation)
        if request.key not in camera_control_status(service)["controls"]:
            raise HTTPException(409, "camera_setting_unavailable")
        if status.get("busy"):
            raise HTTPException(409, "camera_control_busy")
        try:
            # One WebRTC session holds video and audio. Closing it is independent
            # of the reservation and does not issue a motion or pilot-close command.
            if not request.enabled and request.key in {"camera", "microphone"}:
                # A queued open has no media object until the SDK worker
                # consumes it. Wait for that handoff before closing.
                deadline = asyncio.get_running_loop().time() + 8
                while status.get("media_request_pending"):
                    if asyncio.get_running_loop().time() >= deadline:
                        raise HTTPException(504, "camera_confirmation_timeout")
                    await asyncio.sleep(0.15)
                    _, status = _require_reservation(service, generation)
                media = status.get("media")
                if media:
                    operation = service.program.manual_submit(
                        pilot, "media-close", {"media_id": media["id"]}
                    )
                    await _confirmed(service, generation, pilot, operation)
            _require_reservation(service, generation)
            operation = service.program.manual_submit(
                pilot, "privacy", {"key": request.key, "enabled": request.enabled}
            )
            await _confirmed(service, generation, pilot, operation)
            result = camera_control_status(service)
            if result["controls"].get(request.key) is not request.enabled:
                raise HTTPException(409, "camera_confirmation_unavailable")
        except (ValueError, RuntimeError) as exc:
            raise HTTPException(409, "camera_control_busy") from exc
    return camera_control_status(service)
