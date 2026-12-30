from __future__ import annotations

import asyncio
from contextlib import suppress
from threading import RLock
from time import monotonic
from typing import Literal
from uuid import UUID, uuid4

from loona_robot.http.router import MOVEMENT_COMMANDS
from pydantic import BaseModel, Field

from .reservation import LoonaReservation, PilotController

Block = Literal[
    "status", "stop", "frame", "head", "left-ear-up", "right-ear-up",
    "left-ear-back", "right-ear-back", "screen-dim", "screen-normal",
    "wait", "wait-long", "battery-check", "posture-check",
    "head-neutral", "left-ear-forward", "right-ear-forward", "direction",
]

POSES = {
    "head": ("head", 700),
    "head-neutral": ("head", 400),
    "left-ear-forward": ("left-ear", 2100),
    "right-ear-forward": ("right-ear", 2100),
    "left-ear-up": ("left-ear", 1800),
    "right-ear-up": ("right-ear", 1800),
    "left-ear-back": ("left-ear", 1200),
    "right-ear-back": ("right-ear", 1200),
}
BRIGHTNESS_LEVELS = {"screen-dim": 10, "screen-normal": 46}
WAIT_SECONDS = {"wait": 2, "wait-long": 5}
CYCLE_INTERVAL_SECONDS = 1


class ProgramInput(BaseModel):
    blocks: list[Block] = Field(min_length=1, max_length=12)
    generation: int = Field(ge=1)
    repeat: bool = False


class DirectionInput(BaseModel):
    input_id: UUID
    movement_token: str = Field(min_length=36, max_length=36)
    direction: Literal["forward", "backward", "left", "right"]


class LoonaProgram:
    """Run a bounded sequence through the existing pilot controller."""

    def __init__(self) -> None:
        self.lock = RLock()
        self.phase = "idle"
        self.steps: list[dict[str, str]] = []
        self.task: asyncio.Task | None = None
        self.completed_cycles = 0
        self.direction_input: UUID | None = None
        self.direction_operation: dict | None = None
        self.direction_generation = 0

    def snapshot(self) -> dict:
        with self.lock:
            return {
                "phase": self.phase,
                "completed_cycles": self.completed_cycles,
                "direction_input": self.direction_input if self.phase == "running" else None,
                "steps": [step.copy() for step in self.steps],
            }

    def start(self, pilot: PilotController, reservation: LoonaReservation, plan: ProgramInput) -> dict:
        with self.lock:
            if self.phase == "running":
                raise ValueError("Program już trwa.")
            self.check_pilot(pilot, reservation, plan.generation)
            if pilot.status(touch=False)["busy"]:
                raise ValueError("Poczekaj na zakończenie działania pilota.")
            if plan.blocks[0] != "stop" and any(block in POSES or block == "direction" for block in plan.blocks):
                raise ValueError("Program z ruchem musi zaczynać się od bloku STOP.")
            self.steps = [{"block": block, "state": "pending", "detail": ""} for block in plan.blocks]
            self.completed_cycles = 0
            self.direction_input = None
            self.direction_operation = None
            self.direction_generation = plan.generation
            self.phase = "running"
            self.task = asyncio.create_task(self.run(pilot, reservation, plan))
            return self.snapshot()

    def receive_direction(
        self, pilot: PilotController, reservation: LoonaReservation, request: DirectionInput
    ) -> dict:
        with self.lock:
            if self.phase != "running" or self.direction_input != request.input_id:
                raise ValueError("Program nie czeka na tę komendę kierunku.")
            status = self.check_pilot(pilot, reservation, self.direction_generation)
            if status.get("posture") != 50000 or status.get("busy"):
                raise ValueError("Loona musi stać w normalnej postawie i być gotowa do ruchu.")
            if not status.get("movement_token"):
                raise ValueError("Brak aktualnej zgody na ruch.")
            operation = pilot.submit(
                MOVEMENT_COMMANDS[request.direction],
                {"observed_ready": True, "movement_token": request.movement_token},
            )
            self.direction_input = None
            self.direction_operation = {**operation, "direction": request.direction}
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
        cycle = status.get("charge_cycle") or {}
        if cycle.get("phase") in {"releasing", "waiting_for_dock", "charging", "recovering"}:
            raise ValueError("Trwa cykl ładowania.")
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

        while True:
            for step in steps:
                try:
                    with self.lock:
                        status = check()
                        step["state"] = "running"
                        block = step["block"]
                        if block == "direction":
                            self.direction_operation = None
                            self.direction_input = uuid4()
                        if block == "stop":
                            operation = pilot.submit("stop", {})
                        elif block in POSES:
                            axis, position = POSES[block]
                            operation = pilot.submit("pose", {"axis": axis, "position": position, "observed_ready": True})
                        elif block in BRIGHTNESS_LEVELS:
                            operation = pilot.submit("brightness", {"level": BRIGHTNESS_LEVELS[block]})
                        else:
                            operation = None

                    if block == "status":
                        readings = status.get("readings") or {}
                        battery = readings.get("battery")
                        age = readings.get("battery_age_seconds")
                        detail = f"Tryb 1000, bateria {battery if battery is not None else 'brak danych'}%, wiek odczytu {age:.1f} s." if isinstance(age, (int, float)) and battery is not None else "Tryb 1000. Brak odczytu baterii."
                    elif block == "battery-check":
                        readings = status.get("readings") or {}
                        battery = readings.get("battery")
                        age = readings.get("battery_age_seconds")
                        if not isinstance(battery, int) or not isinstance(age, (int, float)) or not 0 <= age <= 30:
                            raise ValueError("Brak aktualnego odczytu baterii (maks. 30 s).")
                        if battery < 20:
                            raise ValueError(f"Bateria {battery}% jest poniżej progu 20%.")
                        detail = f"Bateria {battery}% spełnia próg 20%. Wiek odczytu {age:.1f} s."
                    elif block == "posture-check":
                        posture = status.get("posture")
                        if posture != 50000:
                            raise ValueError("Loona nie zgłasza normalnej postawy.")
                        detail = "Loona zgłasza normalną postawę (50000)."
                    elif block in WAIT_SECONDS:
                        seconds = WAIT_SECONDS[block]
                        deadline = monotonic() + seconds
                        while monotonic() < deadline:
                            await asyncio.sleep(0.1)
                            with self.lock:
                                check()
                        detail = f"Odczekano {seconds} s."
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
                        if block == "direction":
                            while operation is None:
                                with self.lock:
                                    check()
                                    operation = self.direction_operation
                                if operation is None:
                                    await asyncio.sleep(0.1)
                        deadline = monotonic() + 8
                        while True:
                            with self.lock:
                                check()
                                result = pilot.operation(operation["id"]) if operation else None
                            if result and (
                                result["state"] == "completed" or
                                (block in BRIGHTNESS_LEVELS and result["state"] == "confirmed")
                            ):
                                detail = result.get("detail") or "Sterownik zakończył polecenie."
                                if block == "direction" and operation:
                                    labels = {"forward": "Przód", "backward": "Tył", "left": "Lewo", "right": "Prawo"}
                                    detail = f"{labels[operation['direction']]}: {detail}"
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
                if self.steps is not steps or self.phase != "running":
                    return
                self.completed_cycles += 1
                if not plan.repeat:
                    self.phase = "completed"
                    return
            await asyncio.sleep(CYCLE_INTERVAL_SECONDS)
            with self.lock:
                if self.steps is not steps or self.phase != "running":
                    return
                for step in steps:
                    step.update(state="pending", detail="")
