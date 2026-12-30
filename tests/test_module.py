"""Contract checks use a fake controller and never access a robot."""

from __future__ import annotations

import asyncio
from datetime import UTC, datetime
from time import monotonic, sleep
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from venom_core.api.schemas.integrations import IntegrationObservation

from venom_module_loona import service
from venom_module_loona.api import routes
from venom_module_loona.integrations import observe_integration

ORIGIN = "http://127.0.0.1:3300"


class FakeController:
    def __init__(self, _path):
        self.touch_calls = []
        self.commands = []
        self.close_timeout = None
        self.readings = None
        self.phase = "idle"
        self.owner = None
        self.operations = {}
        self.heartbeats = 0

    def info(self):
        return {"configured": True}

    def status(self, *, touch=True):
        self.touch_calls.append(touch)
        return {
            "phase": self.phase,
            "mode": 1000 if self.phase == "active" else None,
            "posture": 50000 if self.phase == "active" else None,
            "busy": False,
            "movement_token": "t" * 36,
            "media": None,
            "events": [],
            "drive_state": "unknown",
            "readings": self.readings,
        }

    def submit(self, action, parameters):
        self.commands.append((action, parameters))
        operation = {
            "id": str(uuid4()),
            "action": action,
            "state": "confirmed" if action == "open" else "completed",
            "created_at": datetime.now(UTC),
            "updated_at": datetime.now(UTC),
            "detail": None,
        }
        if action == "open":
            self.phase = "active"
            self.owner = operation["id"]
        elif action == "close":
            self.phase = "idle"
            self.owner = None
        self.operations[operation["id"]] = operation
        return operation

    def operation(self, identifier):
        return self.operations.get(identifier)

    def refresh_session(self, identifier):
        self.heartbeats += 1
        return self.owner == identifier

    def close(self, *, timeout):
        self.close_timeout = timeout


@pytest.fixture
def module(monkeypatch, tmp_path):
    config_file = tmp_path / "loona.local.toml"
    config_file.write_text("", encoding="utf-8")
    monkeypatch.setenv("LOONA_CONFIG_PATH", str(config_file))
    monkeypatch.setattr(service, "ProgramController", FakeController)
    app = FastAPI()
    app.include_router(routes.router)
    return app


def test_native_view_redirect_uses_passive_status_and_shared_routes(module):
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        controller = module.state.loona_service.controller
        assert client.get("/api/loona/v1/configuration").json() == {"configured": True}
        panel = client.get("/api/loona/pilot/", follow_redirects=False)
        assert panel.status_code == 307
        assert panel.headers["location"] == "/loona"
        assert client.get("/api/loona/pilot/panel.js").status_code == 404
        assert client.get("/api/loona/v1/setup").status_code == 404
        assert client.get("/api/loona/v1/status").status_code == 200
        assert controller.touch_calls == [False]
        assert controller.commands == []
    assert controller.close_timeout == 1.5
    assert not hasattr(module.state, "loona_service")


def test_read_only_environment_rejects_mutation_and_allows_explicit_stop(
    module, monkeypatch
):
    def deny(**_):
        raise PermissionError

    monkeypatch.setattr(routes, "ensure_module_mutation_allowed", deny)
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        assert (
            client.post("/api/loona/v1/pilot", headers={"Origin": ORIGIN}).status_code
            == 403
        )
        assert (
            client.post(
                "/api/loona/v1/stop", headers={"Origin": "http://other.example"}
            ).status_code
            == 403
        )
        assert client.post("/api/loona/v1/stop").status_code == 403
        assert (
            client.post("/api/loona/v1/stop", headers={"Origin": ORIGIN}).status_code
            == 202
        )
        assert module.state.loona_service.controller.commands == [("stop", {})]


def test_foreign_transport_cannot_open_panel(module):
    with TestClient(module, base_url=ORIGIN, client=("192.0.2.11", 50000)) as client:
        assert client.get("/api/loona/pilot/").status_code == 403
        assert client.get("/api/loona/v1/status").status_code == 403


def test_missing_configuration_is_visible_without_starting_hardware(
    module, monkeypatch
):
    monkeypatch.delenv("LOONA_CONFIG_PATH")
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        assert module.state.loona_service.controller is None
        assert client.get("/api/loona/v1/configuration").json() == {"configured": False}
        assert client.get("/api/loona/v1/status").status_code == 503


def test_observation_uses_only_cached_readings(module):
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)):
        controller = module.state.loona_service.controller
        unknown = IntegrationObservation.model_validate(
            asyncio.run(observe_integration(module))
        )
        assert unknown.connectivity == "unknown"
        assert unknown.resources[0].state == "unverified"
        time = datetime.now(UTC).isoformat()
        controller.readings = {"time": time, "age_seconds": 5}
        fresh = IntegrationObservation.model_validate(
            asyncio.run(observe_integration(module))
        )
        assert fresh.connectivity == "ok"
        assert fresh.resources[0].state == "connected"
        assert fresh.resources[0].observed_at == time
        controller.readings = {"time": time, "age_seconds": 61}
        stale = IntegrationObservation.model_validate(
            asyncio.run(observe_integration(module))
        )
        assert stale.connectivity == "unknown"
        assert stale.resources[0].state == "stale"
        assert controller.touch_calls == [False, False, False]
        assert controller.commands == []


def test_verified_proxy_keeps_the_panel_and_api_on_the_same_origin(module, monkeypatch):
    from venom_core.api.transport_access import TransportAccessMiddleware
    from venom_core.config import SETTINGS

    proxy_origin = "http://192.0.2.2:3300"
    foreign_allowed_origin = "http://192.0.2.7:3300"
    monkeypatch.setattr(SETTINGS, "VENOM_OPERATOR_ACCESS", "trusted_lan")
    monkeypatch.setattr(
        SETTINGS, "VENOM_LAN_ORIGINS", f"{proxy_origin},{foreign_allowed_origin}"
    )
    module.add_middleware(TransportAccessMiddleware)
    proxy_headers = {
        "X-Venom-Proxy": "1",
        "X-Venom-Shared-Entry": "1",
        "X-Venom-Client-Address": "192.0.2.20",
    }
    with TestClient(
        module,
        base_url=proxy_origin,
        client=("127.0.0.1", 50000),
        headers=proxy_headers,
    ) as client:
        assert client.get("/api/loona/pilot/", follow_redirects=False).status_code == 307
        assert (
            client.post(
                "/api/loona/v1/stop", headers={"Origin": proxy_origin}
            ).status_code
            == 202
        )
        assert (
            client.post(
                "/api/loona/v1/stop", headers={"Origin": foreign_allowed_origin}
            ).status_code
            == 403
        )
        assert module.state.loona_service.controller.commands == [("stop", {})]


def wait_for_reservation(client, phase):
    end = monotonic() + 2
    while monotonic() < end:
        state = client.get("/api/loona/v1/reservation").json()
        if state["phase"] == phase:
            return state
        sleep(0.01)
    pytest.fail(f"Expected {phase}, got {state}")


@pytest.mark.parametrize("pending_open", [False, True])
def test_camera_control_stops_media_confirms_privacy_and_keeps_reservation(module, monkeypatch, pending_open):
    from venom_module_loona import reservation

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        controller = module.state.loona_service.controller
        media = {"id": "test-media", "phase": "connected", "frame_age_seconds": 0.1}
        controls = {"camera": True, "microphone": True}
        status_orig = controller.status
        submit_orig = controller.submit
        pending_reads = 0

        def status(*, touch=True):
            nonlocal pending_reads
            result = status_orig(touch=touch)
            pending = pending_reads > 0
            pending_reads = max(0, pending_reads - 1)
            result.update(
                drive_state="stop_sent",
                media=None if pending else media or None,
                media_request_pending=pending,
                media_stopping=False,
                readings={"settings": controls.copy(), "age_seconds": 0.5},
            )
            return result

        def submit(action, params):
            result = submit_orig(action, params)
            if action == "media-close":
                media.clear()
            if action == "privacy":
                controls[params["key"]] = params["enabled"]
            return result

        monkeypatch.setattr(controller, "status", status)
        monkeypatch.setattr(controller, "submit", submit)
        assert client.post(route + "/reservation", headers=headers).status_code == 202
        reserved = wait_for_reservation(client, "reserved")
        camera = route + "/camera/control"
        before = len(controller.commands)
        state = client.get(camera).json()
        assert state["controllable"] is True and state["streaming"] is True
        assert state["media_id"] == "test-media"
        assert len(controller.commands) == before
        request = {
            "key": "camera", "enabled": False,
            "reservation_generation": reserved["generation"],
        }
        stale = client.post(
            camera, json={**request, "reservation_generation": reserved["generation"] + 1},
            headers=headers,
        )
        assert stale.status_code == 409
        if pending_open:
            # The SDK worker has not created the media object yet.
            pending_reads = 3
        result = client.post(camera, json=request, headers=headers)
        assert result.status_code == 200, result.text
        assert result.json()["enabled"] is False
        assert result.json()["streaming"] is False
        assert result.json()["controllable"] is True
        assert client.get(route + "/reservation").json()["phase"] == "reserved"
        assert controller.commands[before:] == [
            ("media-close", {"media_id": "test-media"}),
            ("privacy", {"key": "camera", "enabled": False}),
        ]


def test_reservation_survives_without_views_and_releases_explicitly(module, monkeypatch):
    from venom_module_loona import reservation

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(reservation, "HEARTBEAT_SECONDS", 0.05)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1/reservation"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as pilot:
        controller = module.state.loona_service.controller
        created = pilot.post(route, headers=headers)
        assert created.status_code == 202
        assert created.json()["phase"] == "reserving"
        state = wait_for_reservation(pilot, "reserved")
        assert pilot.post(route, headers=headers).json() == state
        before = controller.heartbeats
        sleep(0.15)
        assert controller.heartbeats > before
        assert controller.commands == [("open", {}), ("stop", {})]
        assert pilot.delete(route, headers=headers).status_code == 422
        assert pilot.delete(route + "?generation=0", headers=headers).status_code == 409
        assert pilot.post("/api/loona/v1/stop", headers=headers).status_code == 202
        assert pilot.get(route).json()["phase"] == "reserved"
        released = pilot.delete(route + f"?generation={state['generation']}", headers=headers)
        assert released.status_code == 202
        wait_for_reservation(pilot, "available")
        assert controller.commands == [("open", {}), ("stop", {}), ("stop", {}), ("close", {})]


def test_reservation_lost_and_foreign_session_never_released(module, monkeypatch):
    from venom_module_loona import reservation

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(reservation, "HEARTBEAT_SECONDS", 0.05)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1/reservation"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        controller = module.state.loona_service.controller
        assert client.post(route, headers=headers).status_code == 202
        wait_for_reservation(client, "reserved")
        controller.owner = "other"
        wait_for_reservation(client, "lost")
        assert client.delete(route + "?generation=1", headers=headers).status_code == 409
        assert controller.commands == [("open", {}), ("stop", {})]


def test_reservation_exposes_display_operation_to_other_views(module):
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        route = "/api/loona/v1/reservation"
        controller = module.state.loona_service.controller
        response = client.post(
            "/api/loona/v1/blockly/display",
            headers={"Origin": ORIGIN, "Content-Type": "image/jpeg"},
            content=b"test payload",
        )
        assert response.status_code == 202
        operation = controller.operations[response.json()["id"]]
        operation["state"] = "sent"
        assert client.get(route).json()["displaying"] is True
        operation["state"] = "completed"
        assert client.get(route).json()["displaying"] is False


def test_program_requires_reservation_and_runs_without_releasing_pilot(module, monkeypatch):
    from venom_module_loona import reservation

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        plan = {"generation": 1, "blocks": ["stop", "status", "head"]}
        assert client.post(route + "/program", json=plan, headers=headers).status_code == 409
        assert client.post(route + "/reservation", headers=headers).status_code == 202
        reserved = wait_for_reservation(client, "reserved")
        plan["generation"] = reserved["generation"]
        assert client.post(route + "/program", json={**plan, "generation": reserved["generation"] + 1}, headers=headers).status_code == 409
        assert client.post(route + "/program", json=plan, headers=headers).status_code == 202
        deadline = monotonic() + 2
        while monotonic() < deadline:
            run = client.get(route + "/program").json()
            if run["phase"] != "running":
                break
            sleep(0.01)
        assert run["phase"] == "completed"
        assert [step["state"] for step in run["steps"]] == ["completed"] * 3
        assert client.get(route + "/reservation").json()["phase"] == "reserved"
        controller = module.state.loona_service.controller
        assert [action for action, _ in controller.commands] == ["open", "stop", "stop", "pose"]

        assert client.post(route + "/program", json={**plan, "blocks": ["stop", "frame", "head"]}, headers=headers).status_code == 202
        assert client.get(route + "/reservation").json()["program_running"] is True
        assert client.delete(route + "/reservation", params={"generation": plan["generation"]}, headers=headers).status_code == 409
        assert client.post(
            route + "/pose", json={"axis": "head", "position": 700, "operator_ready": True}, headers=headers
        ).status_code == 409
        assert client.post(route + "/stop", headers=headers).status_code == 202
        assert client.get(route + "/program").json()["phase"] == "cancelled"
        assert client.get(route + "/reservation").json()["phase"] == "reserved"
        assert [action for action, _ in controller.commands].count("pose") == 1


@pytest.mark.parametrize("interrupt", ["stop", "reservation-lost"])
def test_continuous_program_repeats_and_interrupts_without_extra_commands(module, monkeypatch, interrupt):
    from venom_module_loona import program, reservation

    monkeypatch.setattr(program, "CYCLE_INTERVAL_SECONDS", 0.02)
    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        controller = module.state.loona_service.controller
        assert client.post(route + "/reservation", headers=headers).status_code == 202
        reserved = wait_for_reservation(client, "reserved")
        plan = {"generation": reserved["generation"], "repeat": True, "blocks": ["stop", "status"]}
        assert client.post(route + "/program", json=plan, headers=headers).status_code == 202
        deadline = monotonic() + 2
        while monotonic() < deadline:
            run = client.get(route + "/program").json()
            if run["completed_cycles"] >= 2:
                break
            sleep(0.005)
        assert run["phase"] == "running"
        assert run["completed_cycles"] >= 2

        if interrupt == "stop":
            assert client.post(route + "/stop", headers=headers).status_code == 202
            assert client.get(route + "/reservation").json()["phase"] == "reserved"
        else:
            controller.phase = "idle"

        deadline = monotonic() + 2
        while monotonic() < deadline:
            stopped = client.get(route + "/program").json()
            if stopped["phase"] != "running":
                break
            sleep(0.005)
        assert stopped["phase"] == ("cancelled" if interrupt == "stop" else "failed")
        issued = len(controller.commands)
        sleep(0.06)
        assert len(controller.commands) == issued
        assert client.get(route + "/program").json()["completed_cycles"] == stopped["completed_cycles"]


def test_direction_program_consumes_each_input_once(module, monkeypatch):
    from venom_module_loona import program, reservation

    monkeypatch.setattr(program, "CYCLE_INTERVAL_SECONDS", 0.02)
    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        controller = module.state.loona_service.controller
        assert client.post(route + "/reservation", headers=headers).status_code == 202
        reserved = wait_for_reservation(client, "reserved")
        plan = {"generation": reserved["generation"], "repeat": True, "blocks": ["stop", "direction"]}
        assert client.post(route + "/program", json={**plan, "blocks": ["direction"]}, headers=headers).status_code == 409
        assert client.post(route + "/program", json=plan, headers=headers).status_code == 202

        def wait_for_input(previous=None):
            deadline = monotonic() + 2
            while monotonic() < deadline:
                token = client.get(route + "/program").json()["direction_input"]
                if token and token != previous:
                    return token
                sleep(0.01)
            pytest.fail("Program did not ask for a direction")

        token = wait_for_input()
        assert [action for action, _ in controller.commands] == ["open", "stop", "stop"]
        direction = {"input_id": token, "direction": "left"}
        assert client.post(route + "/program/direction", json=direction, headers=headers).status_code == 422
        direction["movement_token"] = "m" * 36
        status = controller.status
        with monkeypatch.context() as legacy:
            legacy.setattr(controller, "status", lambda **kw: {**status(**kw), "movement_token": None})
            assert client.post(route + "/program/direction", json=direction, headers=headers).status_code == 409
        assert client.post(route + "/program/direction", json=direction, headers=headers).status_code == 202
        assert client.post(route + "/program/direction", json=direction, headers=headers).status_code == 409
        assert controller.commands.count(("opposite-turn-stop", {"observed_ready": True, "movement_token": "m" * 36})) == 1
        next_token = wait_for_input(token)
        assert client.post(route + "/stop", headers=headers).status_code == 202
        assert client.post(
            route + "/program/direction", json={**direction, "input_id": next_token, "direction": "forward"}, headers=headers
        ).status_code == 409
        assert client.get(route + "/reservation").json()["phase"] == "reserved"
        assert not any(action == "forward-stop" for action, _ in controller.commands)


def test_program_guards_battery_before_actuation(module, monkeypatch):
    from venom_module_loona import reservation

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    headers = {"Origin": ORIGIN}
    route = "/api/loona/v1"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        controller = module.state.loona_service.controller
        assert client.post(route + "/reservation", headers=headers).status_code == 202
        reserved = wait_for_reservation(client, "reserved")
        plan = {"generation": reserved["generation"],
                "blocks": ["stop", "battery-check", "posture-check", "right-ear-up", "screen-dim"]}

        def run_plan():
            assert client.post(route + "/program", json=plan, headers=headers).status_code == 202
            deadline = monotonic() + 2
            while monotonic() < deadline:
                result = client.get(route + "/program").json()
                if result["phase"] != "running":
                    return result
                sleep(0.01)
            pytest.fail("Program did not finish")

        controller.readings = {"battery": 19, "age_seconds": 1.0, "battery_age_seconds": 1.0}
        assert run_plan()["phase"] == "failed"
        assert not any(action in {"pose", "brightness"} for action, _ in controller.commands)
        controller.readings = {"battery": 80, "age_seconds": 1.0, "battery_age_seconds": 31.0}
        assert run_plan()["phase"] == "failed"
        assert not any(action in {"pose", "brightness"} for action, _ in controller.commands)
        controller.readings["battery_age_seconds"] = 1.0
        assert run_plan()["phase"] == "completed"
        assert controller.commands[-2:] == [
            ("pose", {"axis": "right-ear", "position": 1800, "observed_ready": True}),
            ("brightness", {"level": 10}),
        ]


def test_two_hosts_get_distinct_controllers(module):
    second = FastAPI()
    second.include_router(routes.router)
    with (
        TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as first,
        TestClient(second, base_url=ORIGIN, client=("127.0.0.1", 50000)) as other,
    ):
        first_controller = module.state.loona_service.controller
        second_controller = second.state.loona_service.controller
        assert first_controller is not second_controller
        assert first.get("/api/loona/v1/status").status_code == 200
        assert other.get("/api/loona/v1/status").status_code == 200
        assert first.get("/api/loona/v1/status").status_code == 200
        assert first_controller.touch_calls == [False, False]
        assert second_controller.touch_calls == [False]


def test_other_telemetry_does_not_refresh_battery(monkeypatch):
    from types import SimpleNamespace

    from loona_robot import protocol
    from venom_module_loona import battery

    now = 0.0
    monkeypatch.setattr(battery, "monotonic", lambda: now)
    controller = battery.BatteryPilot("loona.local")
    reader = battery.BatteryReader("loona.local")
    battery_frame = SimpleNamespace(command=protocol.COMM_BATTERY, body=b"\x50\x00")

    reader._record_telemetry(battery_frame)
    controller.update_readings(reader, received=True)
    now = 31.0
    reader._record_telemetry(SimpleNamespace(command=protocol.SYSTEM_SETTING, body=b""))
    controller.update_readings(reader, received=True)
    readings = controller.status(touch=False)["readings"]
    assert readings["age_seconds"] < 1
    assert readings["battery_age_seconds"] == 31.0
    assert "battery_sample_at" not in readings

    reader._record_telemetry(battery_frame)
    controller.update_readings(reader, received=True)
    assert controller.status(touch=False)["readings"]["battery_age_seconds"] == 0.0


@pytest.mark.parametrize("agent,local", [("Desktop", True), ("OculusBrowser", False)])
def test_reservation_binds_local_privilege_once(module, monkeypatch, agent, local):
    from venom_module_loona import reservation
    from venom_module_loona.api.routes import _local_panel
    from starlette.requests import Request

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    route = "/api/loona/v1/reservation"
    with TestClient(module, base_url=ORIGIN, client=("127.0.0.1", 50000)) as client:
        assert client.post(route, headers={"Origin": ORIGIN, "User-Agent": agent}).status_code == 202
        state = wait_for_reservation(client, "reserved")
        client.post(route, headers={"Origin": ORIGIN, "User-Agent": "Desktop"})
        owner = module.state.loona_service.reservation
        assert owner.permits_direct(state["generation"]) is local
        assert not owner.permits_direct(state["generation"] + 1)
    shared = Request({"type": "http", "client": ("127.0.0.1", 50000),
                      "venom.shared_entry": True, "headers": [(b"host", b"localhost")]})
    assert not _local_panel(shared)


@pytest.mark.parametrize("observe_charging", [True, False])
def test_charging_cycle_keeps_generation_and_adopts_new_owner(monkeypatch, observe_charging):
    from venom_module_loona import reservation

    monkeypatch.setattr(reservation, "POLL_SECONDS", 0.01)
    monkeypatch.setattr(reservation, "HEARTBEAT_SECONDS", 0.02)

    async def scenario():
        pilot = FakeController(None)
        owner = reservation.LoonaReservation()
        state = owner.reserve(pilot, local_panel=True)
        for _ in range(100):
            if owner.status(pilot).phase == "reserved":
                break
            await asyncio.sleep(0.01)
        assert owner.status(pilot).phase == "reserved"
        status = pilot.status
        cycle = {"id": "cycle", "phase": "charging", "session_operation": None,
                 "previous_session_operation": pilot.owner}
        pilot.status = lambda **kwargs: {**status(**kwargs), "charge_cycle": cycle}
        pilot.phase, pilot.owner = "idle", None
        if observe_charging:
            await asyncio.sleep(0.05)
            assert owner.status(pilot).phase == "reserved"
            with pytest.raises(ValueError):
                owner.release(pilot, state.generation)
        pilot.phase, pilot.owner = "active", "recovered"
        cycle.update(phase="completed", session_operation="recovered")
        await asyncio.sleep(0.05)
        assert owner.status(pilot).phase == "reserved"
        assert owner.status(pilot).generation == state.generation
        assert owner.permits_direct(state.generation)
        assert owner.release(pilot, state.generation).phase == "releasing"
        await owner.close()

    asyncio.run(scenario())
