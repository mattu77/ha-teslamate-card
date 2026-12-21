"""TeslaMate Drives Card.

Serves a dashboard card that lists the drives recorded by TeslaMate and opens
each one in a full-window map with its details. The card reads TeslaMate's
PostgreSQL database directly (read-only), through two websocket commands of
this integration; no other service is needed.

Set it up from the UI (Settings -> Devices & services -> Add integration ->
TeslaMate Drives Card) or in configuration.yaml:

    teslamate_card:
      host: 127.0.0.1
      port: 5432
      database: teslamate
      username: teslamate
      password: !secret teslamate_db_password
"""
from __future__ import annotations

from pathlib import Path

import voluptuous as vol

from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import (
    CONF_HOST,
    CONF_PASSWORD,
    CONF_PORT,
    CONF_USERNAME,
    EVENT_HOMEASSISTANT_STOP,
)
from homeassistant.core import Event, HomeAssistant
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType
from homeassistant.loader import async_get_integration

from . import websocket
from .card_loader import async_register_card, async_remove_card
from .const import (
    CARD_FILE,
    CARD_URL,
    CONF_DATABASE,
    DEFAULT_DATABASE,
    DEFAULT_HOST,
    DEFAULT_PORT,
    DEFAULT_USERNAME,
    DOMAIN,
    VENDOR_URL,
)
from .db import TeslaMateDB

DB_SCHEMA = vol.Schema(
    {
        vol.Optional(CONF_HOST, default=DEFAULT_HOST): cv.string,
        vol.Optional(CONF_PORT, default=DEFAULT_PORT): cv.port,
        vol.Optional(CONF_DATABASE, default=DEFAULT_DATABASE): cv.string,
        vol.Optional(CONF_USERNAME, default=DEFAULT_USERNAME): cv.string,
        vol.Required(CONF_PASSWORD): cv.string,
    }
)
CONFIG_SCHEMA = vol.Schema({DOMAIN: DB_SCHEMA}, extra=vol.ALLOW_EXTRA)


def _data(hass: HomeAssistant) -> dict:
    return hass.data.setdefault(DOMAIN, {})


async def _async_prepare(hass: HomeAssistant) -> None:
    """Websocket commands, the card and Leaflet (once)."""
    data = _data(hass)
    if data.get("ready"):
        return
    data["ready"] = True
    websocket.async_register(hass)
    base = Path(__file__).parent / "frontend"
    await hass.http.async_register_static_paths([StaticPathConfig(VENDOR_URL, str(base / "vendor"), True)])
    integration = await async_get_integration(hass, DOMAIN)
    await async_register_card(hass, DOMAIN, CARD_URL, base / CARD_FILE, str(integration.version))

    async def _close(_event: Event) -> None:
        db = _data(hass).get("db")
        if db is not None:
            await db.close()

    hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _close)


def _make_db(conf: dict) -> TeslaMateDB:
    return TeslaMateDB(
        conf.get(CONF_HOST, DEFAULT_HOST),
        int(conf.get(CONF_PORT, DEFAULT_PORT)),
        conf.get(CONF_DATABASE, DEFAULT_DATABASE),
        conf.get(CONF_USERNAME, DEFAULT_USERNAME),
        conf[CONF_PASSWORD],
    )


async def _async_set_db(hass: HomeAssistant, db: TeslaMateDB | None) -> None:
    data = _data(hass)
    old = data.get("db")
    data["db"] = db
    if old is not None and old is not db:
        await old.close()


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Set up from configuration.yaml."""
    if DOMAIN in config:
        await _async_prepare(hass)
        if not hass.config_entries.async_entries(DOMAIN):
            await _async_set_db(hass, _make_db(config[DOMAIN]))
    return True


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up from the UI (takes precedence over configuration.yaml)."""
    await _async_prepare(hass)
    await _async_set_db(hass, _make_db(dict(entry.data)))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Close the database connections; the card stays loaded until restart."""
    await _async_set_db(hass, None)
    return True


async def async_remove_entry(hass: HomeAssistant, entry: ConfigEntry) -> None:
    """Drop the card's dashboard resource when the last entry is deleted."""
    others = [e for e in hass.config_entries.async_entries(DOMAIN) if e.entry_id != entry.entry_id]
    if not others:
        await async_remove_card(hass, CARD_URL)
