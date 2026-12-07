"""Report cached robot readings through Venom's passive integrations contract."""

from __future__ import annotations

import asyncio
import math
from datetime import UTC, datetime

from fastapi import FastAPI

from .service import STATE_NAME, LoonaService

MAX_OBSERVATION_AGE = 60.0
_CAPABILITIES = ("manual_control", "camera", "listen", "talk", "shows")


async def observe_integration(app: FastAPI) -> dict:
    service = getattr(app.state, STATE_NAME, None) or LoonaService(
        configuration="unknown", reason="module_not_started"
    )
    now = datetime.now(UTC).isoformat()
    result = {
        "resources": [],
        "resources_complete": service.configuration != "unknown",
        "connectivity": "unknown",
        "configuration": service.configuration,
        "reason_code": service.reason,
        "observed_at": now,
    }
    if service.configuration != "configured" or service.controller is None:
        return result

    resource = {
        "id": "loona",
        "label": "Loona",
        "kind": "robot",
        "state": "unverified",
        "configuration": "configured",
        "selected": True,
        "mode": "device",
        "source": "configuration",
        "reason_code": "not_observed",
        "supported_capabilities": list(_CAPABILITIES),
    }
    result["resources"] = [resource]

    status = await asyncio.to_thread(service.controller.status, touch=False)
    readings = status.get("readings")
    if not isinstance(readings, dict):
        return result
    age = readings.get("age_seconds")
    observed_at = readings.get("time")
    if (
        type(age) not in (int, float)
        or not math.isfinite(age)
        or age < 0
        or not isinstance(observed_at, (str, datetime))
    ):
        return result
    try:
        stamp = (
            datetime.fromisoformat(observed_at)
            if isinstance(observed_at, str)
            else observed_at
        )
        if stamp.tzinfo is None:
            return result
    except ValueError:
        return result

    state, reason = (
        ("connected", "device_online")
        if age <= MAX_OBSERVATION_AGE
        else ("stale", "device_observation_stale")
    )
    resource.update(
        source="device_cache",
        observed_at=stamp.isoformat(),
        state=state,
        reason_code=reason,
    )
    result.update(
        reason_code=reason,
        connectivity="ok" if state == "connected" else "unknown",
    )
    return result
