from __future__ import annotations

import asyncio
from contextlib import suppress
from threading import RLock
from time import monotonic
from typing import Literal

from pydantic import BaseModel, Field

from .reservation import LoonaReservation, PilotController

Block = Literal["status", "stop", "frame", "head"]


class ProgramInput(BaseModel):
    blocks: list[Block] = Field(min_length=1, max_length=12)
    generation: int = Field(ge=1)
    operator_ready: bool = False


class LoonaProgram:
    """Run a bounded sequence through the existing pilot controller."""

    def __init__(self) -> None:
        self.lock = RLock()
        self.phase = "idle"
        self.steps: list[dict[str, str]] = []
        self.task: asyncio.Task | None = None

    def snapshot(self) -> dict:
        with self.lock:
            return {"phase": self.phase, "steps": [step.copy() for step in self.steps]}

    def start(self, pilot: PilotController, reservation: LoonaReservation, plan: ProgramInput) -> dict:
        with self.lock:
            if self.phase == "running":
                raise ValueError("Program już trwa.")
            self.check_pilot(pilot, reservation, plan.generation)
            if pilot.status(touch=False)["busy"]:
                raise ValueError("Poczekaj na zakończenie działania pilota.")
            if "head" in plan.blocks and (not plan.operator_ready or plan.blocks[0] != "stop"):
                raise ValueError("Ruch głowy wymaga potwierdzenia gotowości i bloku STOP na początku.")
            self.steps = [{"block": block, "state": "pending", "detail": ""} for block in plan.blocks]
            self.phase = "running"
            self.task = asyncio.create_task(self.run(pilot, reservation, plan))
            return self.snapshot()

    def manual_submit(self, pilot: PilotController, action: str, message: dict) -> dict:
        with self.lock:
            if self.phase == "running":
                if action not in {"stop", "close", "media-open", "media-close", "note"}:
                    raise ValueError("Program przejął sterowanie. Aby go przerwać, użyj STOP.")
                if action in {"stop", "close"}:
                    self.phase = "cancelled"
            return pilot.submit(action, message)

    @staticmethod
    def check_pilot(pilot: PilotController, reservation: LoonaReservation, generation: int) -> dict:
        state = reservation.status(pilot)
        status = pilot.status(touch=False)
        if state.phase != "reserved" or state.generation != generation or status["phase"] != "active" or status["mode"] != 1000:
            raise ValueError("Utracono aktywną rezerwację pilota.")
        return status

    async def close(self) -> None:
        if self.task:
            self.task.cancel()
            with suppress(asyncio.CancelledError):
                await self.task

    async def run(self, pilot: PilotController, reservation: LoonaReservation, plan: ProgramInput) -> None:
        # Keep the run identity separate from the current phase in case a new
        # program starts before a cancelled task wakes up.
        steps = self.steps
        with self.lock:
            if self.task is not asyncio.current_task():
                return

        def check() -> dict:
            if self.phase != "running" or self.steps is not steps:
                raise asyncio.CancelledError
            return self.check_pilot(pilot, reservation, plan.generation)

        for step in steps:
            try:
                with self.lock:
                    status = check()
                    step["state"] = "running"
                    block = step["block"]
                    if block == "stop":
                        operation = pilot.submit("stop", {})
                    elif block == "head":
                        operation = pilot.submit("pose", {"axis": "head", "position": 700, "observed_ready": True})
                    else:
                        operation = None

                if block == "status":
                    readings = status.get("readings") or {}
                    battery = readings.get("battery")
                    age = readings.get("age_seconds")
                    detail = f"Tryb 1000, bateria {battery if battery is not None else 'brak danych'}%, wiek odczytu {age:.1f} s." if isinstance(age, (int, float)) and battery is not None else "Tryb 1000. Brak odczytu baterii."
                elif block == "frame":
                    started = monotonic()
                    while True:
                        with self.lock:
                            media = check().get("media") or {}
                        age = media.get("frame_age_seconds")
                        now = monotonic()
                        if media.get("phase") == "connected" and isinstance(age, (int, float)) and 0 <= age < 1 and now - age >= started:
                            detail = f"Odebrano świeżą klatkę. Wiek {age:.2f} s."
                            break
                        if now - started >= 8:
                            raise ValueError("Brak świeżej klatki w ciągu 8 s. Uruchom podgląd i ponów próbę.")
                        await asyncio.sleep(0.1)
                else:
                    deadline = monotonic() + 8
                    while True:
                        with self.lock:
                            check()
                            result = pilot.operation(operation["id"]) if operation else None
                        if result and result["state"] == "completed":
                            detail = result.get("detail") or "Sterownik zakończył polecenie."
                            break
                        if result and result["state"] in {"cancelled", "failed"}:
                            raise ValueError(result.get("detail") or "Polecenie nie powiodło się.")
                        if monotonic() >= deadline:
                            raise ValueError("Sterownik nie potwierdził zakończenia polecenia w ciągu 8 s.")
                        await asyncio.sleep(0.1)

                with self.lock:
                    check()
                    step.update(state="completed", detail=detail)
            except asyncio.CancelledError:
                with self.lock:
                    if step["state"] == "running":
                        step.update(state="cancelled", detail="Program przerwany.")
                return
            except (OSError, ValueError) as error:
                with self.lock:
                    if self.steps is steps and self.phase == "running":
                        step.update(state="failed", detail=str(error))
                        self.phase = "failed"
                return
        with self.lock:
            if self.steps is steps and self.phase == "running":
                self.phase = "completed"
