"""Mount one shared controller behind Venom's operator access policy."""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextvars import ContextVar

from fastapi import APIRouter, Depends, HTTPException, Request
from loona_robot.http import create_router, create_web_router
from venom_core.api.transport_access import require_operator_request
from venom_core.core.module_data_policy import ensure_module_mutation_allowed

from ..service import STATE_NAME, LoonaService, lifespan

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
router.include_router(
    create_web_router(
        _controller,
        prefix=PILOT_PREFIX,
        api_prefix=API_PREFIX,
        passive_status=True,
        standalone_setup=False,
    )
)
