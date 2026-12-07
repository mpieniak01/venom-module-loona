"""Host-owned controller lifecycle, with no background hardware activity at startup."""

from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from dataclasses import dataclass

from fastapi import FastAPI
from loona_robot import LoonaController

from .config import config_path

STATE_NAME = "loona_service"


@dataclass(slots=True)
class LoonaService:
    controller: LoonaController | None = None
    configuration: str = "unconfigured"
    reason: str = "device_not_configured"

    @classmethod
    def load(cls) -> LoonaService:
        try:
            path = config_path()
            if path is None:
                return cls()
            if not path.is_file():
                raise ValueError("The Loona configuration file does not exist.")
            controller = LoonaController(path)
            if not controller.info()["configured"]:
                return cls(controller)
        except (OSError, ValueError):
            return cls(configuration="unknown", reason="device_configuration_invalid")
        return cls(controller, "configured", "not_observed")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    service = await asyncio.to_thread(LoonaService.load)
    setattr(app.state, STATE_NAME, service)
    try:
        yield
    finally:
        try:
            if service.controller is not None:
                await asyncio.to_thread(service.controller.close, timeout=1.5)
        finally:
            delattr(app.state, STATE_NAME)
