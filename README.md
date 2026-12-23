# TeslaMate Drives Card

A Home Assistant integration that adds a dashboard card with the drives recorded by
[TeslaMate](https://github.com/teslamate-org/teslamate): newest first, grouped by day, each with a
route outline, distance, time and energy, and totals for the last days. Click a drive to open it
in a full-window view: the route on a map coloured by speed, start and end, the details
(distance, duration, average and top speed, energy, consumption, battery, range used,
temperatures, ascent and descent, power and regeneration, odometer) and speed / power /
elevation / battery charts; moving over a chart moves a marker along the route. Arrows switch to
the previous or next drive. Optionally a small map at the top shows the car's current position;
clicking it opens it full-window, following the car live.

![Drives card](docs/card.png)

![A drive in the full-window view](docs/drive.jpg)

*(Screenshots with made-up drives.)*

The integration reads TeslaMate's PostgreSQL database directly and read-only (every connection
uses `default_transaction_read_only`). No other service (Grafana, an API) is needed. The map
uses [Leaflet](https://leafletjs.com) 1.9.4 (bundled, BSD-2-Clause) with OpenStreetMap tiles.

## Database access

Home Assistant has to reach TeslaMate's database. With TeslaMate in Docker Compose on the same
machine, publish the database port on the loopback address only:

```yaml
  database:
    image: postgres:17
    ports:
      - 127.0.0.1:5432:5432
```

and create a read-only user:

```sql
CREATE ROLE ha_reader LOGIN PASSWORD 'choose-a-password';
GRANT CONNECT ON DATABASE teslamate TO ha_reader;
GRANT USAGE ON SCHEMA public TO ha_reader;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO ha_reader;
ALTER DEFAULT PRIVILEGES FOR ROLE teslamate IN SCHEMA public GRANT SELECT ON TABLES TO ha_reader;
ALTER ROLE ha_reader SET default_transaction_read_only = on;
```

## Installation

Copy `custom_components/teslamate_card` into your Home Assistant `custom_components` folder
(or add this repository to HACS as a custom repository), restart, then either add the
*TeslaMate Drives Card* integration in Settings → Devices & services, or configure it in
`configuration.yaml`:

```yaml
teslamate_card:
  host: 127.0.0.1
  port: 5432
  database: teslamate
  username: ha_reader
  password: !secret teslamate_db_password
```

The card is added to the dashboard resources automatically.

## Card

```yaml
type: custom:teslamate-drives-card
title: Drives          # optional
car_id: 1              # optional, TeslaMate car id
limit: 10              # optional, drives per page ("Show older drives" loads more)
summary_days: 7        # optional, period of the totals in the header (0 hides them)
scale: 1.1             # optional size factor
language: en           # optional: en or pl (default: Home Assistant's language)
map_theme: auto        # optional: auto, light or dark
entity: device_tracker.my_car   # optional: small map with the car's current position (click: full window)
map_height: 180        # optional, height of that map in pixels
map_zoom: 15           # optional, its zoom level
heading_entity: sensor.my_car_heading   # optional: the car is drawn as an arrow pointing this way
                       # (default: sensor.<tracker name>_heading, which TeslaMate's MQTT discovery creates)
```

The maps use OpenStreetMap's standard tiles (darkened in dark mode). Their tile requests carry
your Home Assistant address as Referer, as OpenStreetMap's tile usage policy requires.

Energy uses TeslaMate's own formula: range used (rated or ideal, as set in TeslaMate) × the car's
efficiency. TeslaMate works the efficiency out from charges once two of them agree; until then the
card uses the same ratio (energy added ÷ range added) over the car's charges so far, and marks
those values with "≈". Dates are shown in the time zone selected in your Home Assistant profile.

## License

GPL-3.0. Leaflet is included under its BSD-2-Clause license
(`custom_components/teslamate_card/frontend/vendor/LICENSE-leaflet.txt`).
