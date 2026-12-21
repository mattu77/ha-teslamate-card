"""Config flow: where TeslaMate's database is."""
from __future__ import annotations

import logging
from typing import Any

import voluptuous as vol

from homeassistant.config_entries import ConfigFlow, ConfigFlowResult
from homeassistant.const import CONF_HOST, CONF_PASSWORD, CONF_PORT, CONF_USERNAME

from .const import CONF_DATABASE, DEFAULT_DATABASE, DEFAULT_HOST, DEFAULT_PORT, DEFAULT_USERNAME, DOMAIN
from .db import TeslaMateDB

_LOGGER = logging.getLogger(__name__)


def _schema(values: dict[str, Any]) -> vol.Schema:
    return vol.Schema(
        {
            vol.Required(CONF_HOST, default=values.get(CONF_HOST, DEFAULT_HOST)): str,
            vol.Required(CONF_PORT, default=values.get(CONF_PORT, DEFAULT_PORT)): int,
            vol.Required(CONF_DATABASE, default=values.get(CONF_DATABASE, DEFAULT_DATABASE)): str,
            vol.Required(CONF_USERNAME, default=values.get(CONF_USERNAME, DEFAULT_USERNAME)): str,
            vol.Required(CONF_PASSWORD): str,
        }
    )


class TeslaMateCardConfigFlow(ConfigFlow, domain=DOMAIN):
    """Ask for the database connection and check it."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        if user_input is not None:
            db = TeslaMateDB(
                user_input[CONF_HOST], user_input[CONF_PORT], user_input[CONF_DATABASE],
                user_input[CONF_USERNAME], user_input[CONF_PASSWORD],
            )
            try:
                cars = await db.check()
            except Exception as err:  # noqa: BLE001
                _LOGGER.warning("Cannot connect to the TeslaMate database: %s", err)
                errors["base"] = "cannot_connect"
            else:
                if not cars:
                    errors["base"] = "no_cars"
            finally:
                await db.close()
            if not errors:
                return self.async_create_entry(title="TeslaMate Drives Card", data=user_input)
        return self.async_show_form(step_id="user", data_schema=_schema(user_input or {}), errors=errors)
