"""Keep a Venom reservation alive independently of any operator view."""

from __future__ import annotations

import asyncio
from contextlib import suppress
from typing import Literal, Protocol

from pydantic import BaseModel

HEARTBEAT_SECONDS = 5
POLL_SECONDS = 0.2
OPERATION_TIMEOUT = 20
PILOT_MODE = 1000
FAILED_OPERATIONS = {"failed", "cancelled"}
CHARGE_ACTIVE = {"releasing", "waiting_for_dock", "charging", "recovering"}

ReservationPhase = Literal[
    "unavailable", "available", "other", "reserving", "reserved", "releasing", "lost"
]


class ReservationState(BaseModel):
    phase: ReservationPhase
    reason: str | None = None
    generation: int = 0
    displaying: bool = False
    program_running: bool = False


class PilotController(Protocol):
    def status(self, *, touch: bool = True) -> dict: ...
    def operation(self, identifier: str) -> dict | None: ...
    def refresh_session(self, identifier: str) -> bool: ...
    def submit(self, action: str, message: dict) -> dict: ...


class LoonaReservation:
    def __init__(self) -> None:
        self._state = ReservationState(phase="available")
        self._owner: str | None = None
        self._local_generation: int | None = None
        self._task: asyncio.Task[None] | None = None

    def status(self, pilot: PilotController | None) -> ReservationState:
        if pilot is None:
            return ReservationState(phase="unavailable")
        if self._owner is None and pilot.status(touch=False)["phase"] != "idle":
            if self._state.phase != "lost":
                return ReservationState(phase="other")
        return self._state

    def permits_direct(self, generation: int) -> bool:
        return bool(self._owner and self._state.phase == "reserved"
                    and self._state.generation == generation == self._local_generation)

    def reserve(self, pilot: PilotController, *, local_panel: bool = False) -> ReservationState:
        if self._owner is not None:
            if self._state.phase == "releasing":
                raise ValueError("Poczekaj na zwolnienie Loony.")
            return self._state
        if pilot.status(touch=False)["phase"] != "idle":
            raise ValueError("Loona ma już inną sesję. Zamknij ją w jej panelu.")
        operation = pilot.submit("open", {})
        self._owner = operation["id"]
        self._state = ReservationState(phase="reserving", generation=self._state.generation + 1)
        self._local_generation = self._state.generation if local_panel else None
        self._task = asyncio.create_task(self._maintain(pilot, self._owner))
        return self._state

    def release(self, pilot: PilotController, generation: int | None = None) -> ReservationState:
        if generation is not None and generation != self._state.generation:
            raise ValueError("Rezerwacja Loony zmieniła się. Sprawdź bieżący stan.")
        if self._state.phase == "releasing":
            return self._state
        if self._owner is None:
            if pilot.status(touch=False)["phase"] != "idle":
                raise ValueError("Ta sesja nie należy do rezerwacji Venoma.")
            self._state = ReservationState(phase="available", generation=self._state.generation)
            return self._state
        cycle = pilot.status(touch=False).get("charge_cycle") or {}
        if cycle.get("phase") in CHARGE_ACTIVE:
            raise ValueError("Przerwij cykl ładowania i odzyskaj sesję przed zwolnieniem.")
        self._adopt_charge_owner(cycle)
        if not pilot.refresh_session(self._owner):
            self._cancel_task()
            self._lose("pilot_lost")
            return self._state
        operation = pilot.submit("close", {})
        self._cancel_task()
        self._state = ReservationState(phase="releasing", generation=self._state.generation)
        self._task = asyncio.create_task(self._wait_until_released(pilot, operation["id"]))
        return self._state

    def _adopt_charge_owner(self, cycle: dict) -> None:
        if (self._owner and cycle.get("previous_session_operation") == self._owner
                and cycle.get("phase") in {"completed", "cancelled"}
                and cycle.get("session_operation")):
            self._owner = cycle["session_operation"]

    async def close(self) -> None:
        task = self._task
        self._cancel_task()
        if task is not None:
            with suppress(asyncio.CancelledError):
                await task

    def _cancel_task(self) -> None:
        if self._task is not None:
            self._task.cancel()
            self._task = None

    def _lose(self, reason: str) -> None:
        self._owner = None
        self._state = ReservationState(phase="lost", reason=reason, generation=self._state.generation)

    async def _maintain(self, pilot: PilotController, owner: str) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + OPERATION_TIMEOUT
        heartbeat_at = loop.time()
        stop: str | None = None
        try:
            while True:
                now = loop.time()
                if self._state.phase == "reserved":
                    cycle = pilot.status(touch=False).get("charge_cycle") or {}
                    if (cycle.get("phase") in CHARGE_ACTIVE
                            and cycle.get("previous_session_operation") == owner):
                        await asyncio.sleep(POLL_SECONDS)
                        continue
                    self._adopt_charge_owner(cycle)
                    if self._owner != owner:
                        owner = self._owner
                        heartbeat_at = now
                if now >= heartbeat_at:
                    if not pilot.refresh_session(owner):
                        self._lose("open_failed" if self._state.phase == "reserving" and not stop else "pilot_lost")
                        return
                    heartbeat_at = now + HEARTBEAT_SECONDS

                if self._state.phase == "reserving":
                    operation = pilot.operation(stop or owner)
                    if operation is None or operation["state"] in FAILED_OPERATIONS or now >= deadline:
                        self._lose("stop_failed" if stop else "open_failed")
                        return
                    if stop is None and operation["state"] in {"confirmed", "completed"}:
                        status = pilot.status(touch=False)
                        if status["phase"] == "active" and status["mode"] == PILOT_MODE:
                            stop = pilot.submit("stop", {})["id"]
                            deadline = now + OPERATION_TIMEOUT
                    elif stop is not None and operation["state"] == "completed":
                        status = pilot.status(touch=False)
                        if status["phase"] == "active" and status["mode"] == PILOT_MODE:
                            self._state = ReservationState(phase="reserved", generation=self._state.generation)

                await asyncio.sleep(POLL_SECONDS if self._state.phase == "reserving" else HEARTBEAT_SECONDS)
        except (OSError, ValueError):
            self._lose("stop_failed" if stop and self._state.phase == "reserving" else "pilot_lost")

    async def _wait_until_released(self, pilot: PilotController, operation_id: str) -> None:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + OPERATION_TIMEOUT
        try:
            while loop.time() < deadline:
                if pilot.status(touch=False)["phase"] == "idle":
                    self._owner = None
                    self._state = ReservationState(phase="available", generation=self._state.generation)
                    return
                operation = pilot.operation(operation_id)
                if operation is None or operation["state"] in FAILED_OPERATIONS:
                    break
                await asyncio.sleep(POLL_SECONDS)
        except (OSError, ValueError):
            pass
        self._lose("release_failed")
