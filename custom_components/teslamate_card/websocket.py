"""Websocket commands the card uses to read drives."""
from __future__ import annotations

import logging
from typing import Any

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant, callback

from .const import DOMAIN

_LOGGER = logging.getLogger(__name__)


def _db(hass: HomeAssistant):
    return (hass.data.get(DOMAIN) or {}).get("db")


@callback
def async_register(hass: HomeAssistant) -> None:
    websocket_api.async_register_command(hass, ws_drives)
    websocket_api.async_register_command(hass, ws_drive)


async def _run(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any], call) -> None:
    db = _db(hass)
    if db is None:
        connection.send_error(
            msg["id"], "not_configured", "The TeslaMate database is not configured (add the TeslaMate Drives Card integration)."
        )
        return
    try:
        result = await call(db)
    except Exception as err:  # noqa: BLE001 - reported to the card, which shows it
        _LOGGER.warning("TeslaMate query failed: %s", err)
        connection.send_error(msg["id"], "database_error", f"{type(err).__name__}: {err}")
        return
    if result is None:
        connection.send_error(msg["id"], websocket_api.const.ERR_NOT_FOUND, "No such drive.")
        return
    connection.send_result(msg["id"], result)


@websocket_api.websocket_command(
    {
        vol.Required("type"): f"{DOMAIN}/drives",
        vol.Optional("car_id", default=1): vol.All(int, vol.Range(min=1)),
        vol.Optional("limit", default=10): vol.All(int, vol.Range(min=1, max=100)),
        vol.Optional("before"): vol.Any(None, int),
        vol.Optional("summary_days", default=7): vol.All(int, vol.Range(min=0, max=366)),
    }
)
@websocket_api.async_response
async def ws_drives(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    await _run(
        hass, connection, msg,
        lambda db: db.drives(msg["car_id"], msg["limit"], msg.get("before"), msg["summary_days"]),
    )


@websocket_api.websocket_command({vol.Required("type"): f"{DOMAIN}/drive", vol.Required("drive_id"): int})
@websocket_api.async_response
async def ws_drive(hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict[str, Any]) -> None:
    await _run(hass, connection, msg, lambda db: db.drive(msg["drive_id"]))
