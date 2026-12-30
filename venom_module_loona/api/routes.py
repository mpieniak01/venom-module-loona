"""Mount one shared controller behind Venom's operator access policy."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextvars import ContextVar

from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import RedirectResponse
from loona_robot.http import create_router

from venom_core.api.transport_access import is_localhost_request, require_operator_request
from venom_core.core.module_data_policy import ensure_module_mutation_allowed

from ..camera_control import CameraControlRequest, camera_control_status, set_camera_control
from ..program import DirectionInput, ProgramInput
from ..reservation import ReservationState
from ..service import STATE_NAME, LoonaService, lifespan
from ..teleop import ControlSample

API_PREFIX = "/api/loona/v1"
PILOT_PREFIX = "/api/loona/pilot"
_MUTATIONS = {"POST", "PUT", "PATCH", "DELETE"}
_service: ContextVar[LoonaService | None] = ContextVar("loona_service", default=None)


def _forbidden(reason: str) -> HTTPException:
    return HTTPException(status_code=403, detail={"reason_code": reason})


async def bind_operator(request: Request) -> AsyncIterator[None]:
    require_operator_request(request)
    if request.method in _MUTATIONS:
        origin = f"{request.url.scheme}://{request.url.netloc}"
        if (
            request.headers.get("origin") != origin
            or request.headers.get("sec-fetch-site") == "cross-site"
        ):
            raise _forbidden("LOONA_ORIGIN_DENIED")
        # An authorized STOP can cancel active motion even in a read-only profile.
        if (request.method, request.url.path) != ("POST", f"{API_PREFIX}/stop"):
            try:
                ensure_module_mutation_allowed(
                    module_id="loona",
                    operation_name=f"{request.method.lower()}:{request.url.path}",
                )
            except PermissionError as exc:
                raise _forbidden("LOONA_ENVIRONMENT_READ_ONLY") from exc

    service = getattr(request.app.state, STATE_NAME, None)
    if service is None:
        raise HTTPException(
            status_code=503, detail={"reason_code": "LOONA_MODULE_NOT_STARTED"}
        )
    token = _service.set(service)
    try:
        yield
    finally:
        _service.reset(token)


class _RequestController:
    """Resolve the app-owned instance for each request to the shared router."""

    def info(self) -> dict[str, bool]:
        service = _service.get()
        return {"configured": bool(service and service.configuration == "configured")}

    def submit(self, action: str, message: dict):
        service = bound_service()
        if service.controller is None:
            raise HTTPException(status_code=503, detail={"reason_code": "LOONA_DEVICE_NOT_CONFIGURED"})
        if action == "media-open":
            # The SDK route runs in a worker thread. Serialize acceptance with
            # the privacy endpoint's initial snapshot.
            with service.media_admission_lock:
                if service.camera_control_lock.locked():
                    raise HTTPException(409, "camera_control_busy")
                return service.program.manual_submit(service.controller, action, message)
        operation = service.program.manual_submit(service.controller, action, message)
        if action == "blockly-display":
            bound_service().display_operation_id = operation["id"]
        return operation

    def __getattr__(self, name: str):
        service = _service.get()
        if service is None or service.controller is None:
            raise HTTPException(
                status_code=503,
                detail={"reason_code": "LOONA_DEVICE_NOT_CONFIGURED"},
            )
        return getattr(service.controller, name)


_controller = _RequestController()
router = APIRouter(
    tags=["loona"], dependencies=[Depends(bind_operator)], lifespan=lifespan
)
router.include_router(
    create_router(
        _controller,
        prefix=API_PREFIX,
        setup_enabled=False,
        passive_status=True,
    )
)


def bound_service() -> LoonaService:
    service = _service.get()
    if service is None:
        raise HTTPException(status_code=503, detail={"reason_code": "LOONA_MODULE_NOT_STARTED"})
    return service


def _local_panel(request: Request) -> bool:
    # Venom marks the shared LAN listener even when its TCP peer is loopback.
    # USB reverse also reaches localhost. Exclude headset browsers there.
    agent = request.headers.get("user-agent", "").lower()
    return (
        is_localhost_request(request)
        and request.url.hostname in {"localhost", "127.0.0.1", "::1"}
        and not any(marker in agent for marker in ("oculus", "quest", "android"))
    )


@router.get(f"{API_PREFIX}/reservation", response_model=ReservationState, tags=["Pilot"])
async def reservation_status() -> ReservationState:
    service = bound_service()
    pilot = service.controller if service.configuration == "configured" else None
    state = service.reservation.status(pilot)
    display = pilot.operation(service.display_operation_id) if pilot and service.display_operation_id else None
    return state.model_copy(update={
        "displaying": bool(display and display["state"] in {"queued", "sent", "confirmed"}),
        "program_running": service.program.snapshot()["phase"] == "running",
    })


@router.get(f"{API_PREFIX}/camera/control", tags=["Media"])
async def camera_control() -> dict:
    return camera_control_status(bound_service())


@router.post(f"{API_PREFIX}/camera/control", tags=["Media"])
async def change_camera_control(payload: CameraControlRequest) -> dict:
    return await set_camera_control(bound_service(), payload)


@router.post(f"{API_PREFIX}/reservation", response_model=ReservationState, status_code=202, tags=["Pilot"])
@router.delete(f"{API_PREFIX}/reservation", response_model=ReservationState, status_code=202, tags=["Pilot"])
async def change_reservation(request: Request, generation: int | None = None) -> ReservationState:
    service = bound_service()
    if service.controller is None or service.configuration != "configured":
        raise HTTPException(status_code=503, detail={"reason_code": "LOONA_DEVICE_NOT_CONFIGURED"})
    try:
        if request.method == "POST":
            return service.reservation.reserve(service.controller, local_panel=_local_panel(request))
        if generation is None:
            raise HTTPException(status_code=422, detail="Podaj generację rezerwacji.")
        with service.program.lock:
            if service.program.phase == "running":
                raise ValueError("Przerwij program przyciskiem STOP przed zwolnieniem rezerwacji.")
            return service.reservation.release(service.controller, generation)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post(f"{API_PREFIX}/teleop", tags=["Pilot"])
def teleop(sample: ControlSample, request: Request) -> dict:
    service = bound_service()
    pilot = service.controller
    if not pilot or service.configuration != "configured":
        raise HTTPException(status_code=503, detail="LOONA_DEVICE_NOT_CONFIGURED")
    with service.program.lock:
        state = service.reservation.status(pilot)
        display = pilot.operation(service.display_operation_id) if service.display_operation_id else None
        if (state.phase != "reserved" or service.program.phase == "running"
                or display and display["state"] in {"queued", "sent", "confirmed"}):
            raise HTTPException(status_code=409, detail="TELEOP_NOT_RESERVED")
        try:
            message = {"sample": sample, "generation": state.generation}
            if sample.observation == "direct":
                message["allow_direct"] = (
                    _local_panel(request) and service.reservation.permits_direct(state.generation)
                )
            return pilot.submit("teleop", message)
        except (ValueError, RuntimeError) as exc:
            known = {
                "TELEOP_DIRECT_DENIED", "TELEOP_NEUTRAL", "TELEOP_BUSY", "TELEOP_RELEASE", "TELEOP_DIRECTION",
                "TELEOP_EXPIRED", "TELEOP_NOT_READY", "TELEOP_LOW_BATTERY", "TELEOP_INCOMPATIBLE_SDK",
            }
            reason = str(exc) if str(exc) in known else "TELEOP_LOCKED"
            raise HTTPException(status_code=409, detail=reason) from exc


@router.get(f"{API_PREFIX}/program", tags=["Pilot"])
async def program_status() -> dict:
    return bound_service().program.snapshot()


@router.post(f"{API_PREFIX}/program", status_code=202, tags=["Pilot"])
async def start_program(plan: ProgramInput) -> dict:
    service = bound_service()
    if service.controller is None or service.configuration != "configured":
        raise HTTPException(status_code=503, detail={"reason_code": "LOONA_DEVICE_NOT_CONFIGURED"})
    try:
        return service.program.start(service.controller, service.reservation, plan)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.post(f"{API_PREFIX}/program/direction", status_code=202, tags=["Pilot"])
async def program_direction(direction: DirectionInput) -> dict:
    service = bound_service()
    if service.controller is None or service.configuration != "configured":
        raise HTTPException(status_code=503, detail={"reason_code": "LOONA_DEVICE_NOT_CONFIGURED"})
    try:
        return service.program.receive_direction(service.controller, service.reservation, direction)
    except ValueError as exc:
        raise HTTPException(status_code=409, detail=str(exc)) from exc


@router.get(f"{PILOT_PREFIX}/", include_in_schema=False)
def redirect_legacy_pilot() -> RedirectResponse:
    return RedirectResponse("/loona", status_code=307)
