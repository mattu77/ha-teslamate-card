"""Read-only access to the TeslaMate database (drives, their routes and addresses).

Nothing here writes: every connection is opened with
`default_transaction_read_only = on`, and only SELECT statements are sent.

Dates in TeslaMate are UTC `timestamp without time zone`; they are returned as
ISO strings with a trailing "Z". Energy follows TeslaMate's own formula:
(range at start - range at end) x the car's efficiency (kWh/km), using the range
type chosen in TeslaMate's settings (rated or ideal).
"""
from __future__ import annotations

import asyncio
from collections import OrderedDict
from datetime import datetime
from decimal import Decimal
from typing import Any

import asyncpg

LIST_SHAPE_POINTS = 40  # route outline for the list thumbnails
DETAIL_POINTS = 1500  # most points sent for one drive's map and charts
CACHE_SIZE = 64
_EPOCH = datetime(1970, 1, 1)  # TeslaMate stores naive UTC timestamps

# TeslaMate's efficiency (kWh per km of range) for the car, or, until TeslaMate has worked it out
# (it needs two charges that agree), the same ratio taken from the car's charges so far: energy
# added / range added, over charges like the ones TeslaMate uses (over 10 min, ending at <= 95 %).
# Needs the aliases c (cars) and s (settings).
_EFFICIENCY = """
LEFT JOIN LATERAL (
  SELECT sum(cp.charge_energy_added) / NULLIF(sum(
           CASE WHEN s.preferred_range::text = 'ideal'
                THEN cp.end_ideal_range_km - cp.start_ideal_range_km
                ELSE cp.end_rated_range_km - cp.start_rated_range_km END), 0) AS efficiency
  FROM charging_processes cp
  WHERE c.efficiency IS NULL AND cp.car_id = c.id
    AND cp.duration_min > 10 AND cp.end_battery_level <= 95 AND cp.charge_energy_added > 0
    AND CASE WHEN s.preferred_range::text = 'ideal'
             THEN cp.end_ideal_range_km - cp.start_ideal_range_km
             ELSE cp.end_rated_range_km - cp.start_rated_range_km END > 0
) fb ON true
"""

_DRIVE = """
SELECT d.id, d.car_id, d.start_date, d.end_date, d.distance, d.duration_min,
       d.speed_max, d.power_max, d.power_min, d.outside_temp_avg, d.inside_temp_avg,
       d.ascent, d.descent, d.start_km, d.end_km,
       d.start_rated_range_km, d.end_rated_range_km, d.start_ideal_range_km, d.end_ideal_range_km,
       COALESCE(c.efficiency, fb.efficiency) AS efficiency,
       c.efficiency IS NULL AND fb.efficiency IS NOT NULL AS efficiency_estimated,
       s.preferred_range::text AS preferred_range,
       sg.name AS start_geofence, eg.name AS end_geofence,
       sa.name AS start_name, sa.road AS start_road, sa.house_number AS start_house,
       sa.city AS start_city, sa.display_name AS start_display,
       ea.name AS end_name, ea.road AS end_road, ea.house_number AS end_house,
       ea.city AS end_city, ea.display_name AS end_display,
       COALESCE(sp.usable_battery_level, sp.battery_level) AS start_battery,
       COALESCE(ep.usable_battery_level, ep.battery_level) AS end_battery
FROM drives d
JOIN cars c ON c.id = d.car_id
LEFT JOIN LATERAL (SELECT preferred_range FROM settings ORDER BY id LIMIT 1) s ON true
""" + _EFFICIENCY + """
LEFT JOIN geofences sg ON sg.id = d.start_geofence_id
LEFT JOIN geofences eg ON eg.id = d.end_geofence_id
LEFT JOIN addresses sa ON sa.id = d.start_address_id
LEFT JOIN addresses ea ON ea.id = d.end_address_id
LEFT JOIN positions sp ON sp.id = d.start_position_id
LEFT JOIN positions ep ON ep.id = d.end_position_id
"""


def _f(value: Any) -> float | None:
    if value is None:
        return None
    return float(value) if isinstance(value, (Decimal, int, float)) else None


def _iso(value: datetime | None) -> str | None:
    return value.isoformat(timespec="seconds") + "Z" if value else None


def _place(row: asyncpg.Record, side: str) -> dict[str, Any]:
    """A short label (geofence, place name or street) and the full address."""
    geofence = row[f"{side}_geofence"]
    name = row[f"{side}_name"]
    road = row[f"{side}_road"]
    house = row[f"{side}_house"]
    city = row[f"{side}_city"]
    street = " ".join(p for p in (road, house) if p) or None
    display = row[f"{side}_display"]
    label = geofence or name or street or city
    if not label and display:
        label = ", ".join(display.split(", ")[:2])
    return {
        "label": label,
        "city": city,
        "address": ", ".join(p for p in (name, street, city) if p) or display,
        "geofence": geofence,
    }


def _set_energy(drive: dict[str, Any], efficiency: float | None, estimated: bool) -> None:
    """Energy and consumption from the range used and the car's efficiency."""
    range_used, distance = drive["range_used"], drive["distance"]
    energy = range_used * efficiency if range_used is not None and efficiency else None
    if energy is not None and energy < 0:
        energy = 0.0
    drive["energy"] = energy
    drive["efficiency"] = energy * 1000 / distance if energy is not None and distance else None
    drive["energy_estimated"] = bool(estimated) and energy is not None


def _drive(row: asyncpg.Record) -> dict[str, Any]:
    ideal = row["preferred_range"] == "ideal"
    start_range = _f(row["start_ideal_range_km" if ideal else "start_rated_range_km"])
    end_range = _f(row["end_ideal_range_km" if ideal else "end_rated_range_km"])
    distance = _f(row["distance"])
    duration = row["duration_min"]
    range_used = start_range - end_range if start_range is not None and end_range is not None else None
    drive = {
        "id": row["id"],
        "car_id": row["car_id"],
        "start": _iso(row["start_date"]),
        "end": _iso(row["end_date"]),
        "distance": distance,
        "duration_min": duration,
        "speed_avg": distance / (duration / 60) if distance and duration else None,
        "speed_max": row["speed_max"],
        "power_max": row["power_max"],
        "power_min": row["power_min"],
        "outside_temp": _f(row["outside_temp_avg"]),
        "inside_temp": _f(row["inside_temp_avg"]),
        "ascent": row["ascent"],
        "descent": row["descent"],
        "odometer_start": _f(row["start_km"]),
        "odometer_end": _f(row["end_km"]),
        "range_start": start_range,
        "range_end": end_range,
        "range_used": range_used,
        "battery_start": row["start_battery"],
        "battery_end": row["end_battery"],
        "from": _place(row, "start"),
        "to": _place(row, "end"),
    }
    _set_energy(drive, _f(row["efficiency"]), row["efficiency_estimated"])
    return drive


def _thin(rows: list, limit: int) -> list:
    """Every n-th row so that at most `limit` remain; the last row is always kept."""
    if len(rows) <= limit:
        return rows
    step = len(rows) / (limit - 1)
    picked = [rows[int(i * step)] for i in range(limit - 1)]
    picked.append(rows[-1])
    return picked


class TeslaMateDB:
    """A small connection pool plus a cache of finished drives (they never change)."""

    def __init__(self, host: str, port: int, database: str, user: str, password: str) -> None:
        self._kwargs = {"host": host, "port": port, "database": database, "user": user, "password": password}
        self._pool: asyncpg.Pool | None = None
        self._lock = asyncio.Lock()
        self._shapes: OrderedDict[int, list] = OrderedDict()
        self._details: OrderedDict[int, dict] = OrderedDict()

    async def _get_pool(self) -> asyncpg.Pool:
        async with self._lock:
            if self._pool is None:
                self._pool = await asyncpg.create_pool(
                    min_size=0,
                    max_size=3,
                    command_timeout=20,
                    # TeslaMate's database runs next to Home Assistant; without this asyncpg
                    # probes for client certificates with blocking file reads in the event loop
                    ssl=False,
                    server_settings={
                        "default_transaction_read_only": "on",
                        "application_name": "home-assistant-teslamate-card",
                    },
                    **self._kwargs,
                )
            return self._pool

    async def close(self) -> None:
        async with self._lock:
            if self._pool is not None:
                await self._pool.close()
                self._pool = None

    async def check(self) -> int:
        """Connect and count the cars (used by the config flow)."""
        pool = await self._get_pool()
        return await pool.fetchval("SELECT count(*) FROM cars")

    @staticmethod
    def _remember(cache: OrderedDict, key: int, value: Any) -> None:
        cache[key] = value
        cache.move_to_end(key)
        while len(cache) > CACHE_SIZE:
            cache.popitem(last=False)

    async def drives(
        self, car_id: int, limit: int, before: int | None = None, summary_days: int = 7
    ) -> dict[str, Any]:
        """Finished drives, newest first; `before` is the id of the last drive already shown."""
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            where = "WHERE d.car_id = $1 AND d.end_date IS NOT NULL"
            args: list[Any] = [car_id, limit + 1]
            if before is not None:
                where += (
                    " AND (d.start_date, d.id) < "
                    "(SELECT start_date, id FROM drives WHERE id = $3)"
                )
                args.append(before)
            rows = await conn.fetch(f"{_DRIVE} {where} ORDER BY d.start_date DESC, d.id DESC LIMIT $2", *args)
            more = len(rows) > limit
            drives = [_drive(r) for r in rows[:limit]]

            need = [d["id"] for d in drives if d["id"] not in self._shapes]
            if need:
                points = await conn.fetch(
                    """
                    SELECT drive_id, latitude, longitude FROM (
                      SELECT drive_id, latitude, longitude, date,
                             row_number() OVER (PARTITION BY drive_id ORDER BY date) AS rn,
                             count(*) OVER (PARTITION BY drive_id) AS cnt
                      FROM positions WHERE drive_id = ANY($1::int[])
                    ) p
                    WHERE rn = 1 OR rn = cnt OR rn % GREATEST(1, cnt / $2) = 0
                    ORDER BY drive_id, date
                    """,
                    need,
                    LIST_SHAPE_POINTS,
                )
                grouped: dict[int, list] = {i: [] for i in need}
                for p in points:
                    grouped[p["drive_id"]].append([float(p["latitude"]), float(p["longitude"])])
                for drive_id, shape in grouped.items():
                    self._remember(self._shapes, drive_id, _thin(shape, LIST_SHAPE_POINTS))
            for d in drives:
                d["shape"] = self._shapes.get(d["id"], [])

            result: dict[str, Any] = {"drives": drives, "more": more}
            if before is None and summary_days > 0:
                summary = await conn.fetchrow(
                    """
                    SELECT count(*) AS count, COALESCE(sum(d.distance), 0) AS distance,
                           COALESCE(sum(d.duration_min), 0) AS duration_min,
                           COALESCE(sum(GREATEST(0, CASE WHEN s.preferred_range::text = 'ideal'
                                 THEN d.start_ideal_range_km - d.end_ideal_range_km
                                 ELSE d.start_rated_range_km - d.end_rated_range_km END)
                                 * COALESCE(c.efficiency, fb.efficiency)), 0) AS energy,
                           bool_or(c.efficiency IS NULL AND fb.efficiency IS NOT NULL) AS estimated
                    FROM drives d
                    JOIN cars c ON c.id = d.car_id
                    LEFT JOIN LATERAL (SELECT preferred_range FROM settings ORDER BY id LIMIT 1) s ON true
                    """ + _EFFICIENCY + """
                    WHERE d.car_id = $1 AND d.end_date IS NOT NULL
                      AND d.start_date >= (now() AT TIME ZONE 'UTC') - make_interval(days => $2)
                    """,
                    car_id,
                    summary_days,
                )
                result["summary"] = {
                    "days": summary_days,
                    "count": summary["count"],
                    "distance": _f(summary["distance"]),
                    "duration_min": _f(summary["duration_min"]),
                    "energy": _f(summary["energy"]),
                    "energy_estimated": bool(summary["estimated"]),
                }
            return result

    async def drive(self, drive_id: int) -> dict[str, Any] | None:
        """One drive with its route and the speed / power / elevation / battery series.

        Finished drives never change, so everything but the link to the next (newer)
        drive is cached.
        """
        pool = await self._get_pool()
        async with pool.acquire() as conn:
            base = self._details.get(drive_id)
            if base is not None:
                self._details.move_to_end(drive_id)
                # the drive doesn't change, but the car's efficiency can (after a charge)
                eff = await conn.fetchrow(
                    "SELECT COALESCE(c.efficiency, fb.efficiency) AS efficiency, "
                    "c.efficiency IS NULL AND fb.efficiency IS NOT NULL AS estimated "
                    "FROM cars c LEFT JOIN LATERAL (SELECT preferred_range FROM settings "
                    "ORDER BY id LIMIT 1) s ON true " + _EFFICIENCY + " WHERE c.id = $1",
                    base["car_id"],
                )
                if eff is not None:
                    _set_energy(base, _f(eff["efficiency"]), eff["estimated"])
            else:
                row = await conn.fetchrow(f"{_DRIVE} WHERE d.id = $1", drive_id)
                if row is None:
                    return None
                base = _drive(row)
                points = await conn.fetch(
                    """
                    SELECT date, latitude, longitude, speed, power, elevation,
                           COALESCE(usable_battery_level, battery_level) AS battery
                    FROM positions WHERE drive_id = $1 ORDER BY date
                    """,
                    drive_id,
                )
                points = _thin(list(points), DETAIL_POINTS)
                base["points"] = {
                    "t": [int((p["date"] - _EPOCH).total_seconds()) for p in points],
                    "lat": [float(p["latitude"]) for p in points],
                    "lon": [float(p["longitude"]) for p in points],
                    "speed": [p["speed"] for p in points],
                    "power": [p["power"] for p in points],
                    "elevation": [p["elevation"] for p in points],
                    "battery": [p["battery"] for p in points],
                }
                base["older"] = await conn.fetchval(
                    "SELECT id FROM drives WHERE car_id = $1 AND end_date IS NOT NULL "
                    "AND (start_date, id) < ($2, $3) ORDER BY start_date DESC, id DESC LIMIT 1",
                    row["car_id"], row["start_date"], drive_id,
                )
                base["_start_date"] = row["start_date"]
                if row["end_date"] is not None:
                    self._remember(self._details, drive_id, base)
            newer = await conn.fetchval(
                "SELECT id FROM drives WHERE car_id = $1 AND end_date IS NOT NULL "
                "AND (start_date, id) > ($2, $3) ORDER BY start_date, id LIMIT 1",
                base["car_id"], base["_start_date"], drive_id,
            )
        result = {k: v for k, v in base.items() if not k.startswith("_")}
        result["newer"] = newer
        return result
