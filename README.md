# Radio Thermostat Local Web App

A zero-dependency **pure HTML/CSS/JS** web interface + **single-file Python 3 server** for Radio Thermostat (RTCOA) Wi-Fi USNAP thermostats (`CT-30`, `3M50`, `CT80 Rev A/B`).

Radio Thermostat discontinued their cloud app for remote control of these thermostats May 15, 2023. This project adds a LAN progressive web app you can control on a Raspberry Pi or home server.

![Radio Thermostat Local Web App](screenshot.png)

## Quick Start (Recommended — Raspberry Pi / Mac / Linux)

Run `server.py` (uses only Python 3's standard library—no `pip install` needed):

```bash
# With explicit thermostat IP:
python3 server.py --ip 192.168.86.80

# Or auto-discover the thermostat on your LAN:
python3 server.py
```

Then open `http://<pi-or-localhost-ip>:8080` in any browser on your network.

**What `server.py` does automatically:**

- Serves the web UI on port `8080` (`--port` to change).
- Proxies `/api/*` to the thermostat (no browser CORS errors, serialized requests).
- Polls `/tstat` every 5 minutes (`--poll-seconds` to change) and logs 7 days of history to `data/history.csv` for the **1-Day** and **7-Day** temperature graphs.

### Optional: Auto-Start on Raspberry Pi (`systemd`)

Create `/etc/systemd/system/radiothermostat.service`:

```ini
[Unit]
Description=Radio Thermostat Web App
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=pi
WorkingDirectory=/home/pi/RadioThermostatWebApp
ExecStart=/usr/bin/python3 /home/pi/RadioThermostatWebApp/server.py --ip 192.168.86.80
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
```

Enable and start it:

```bash
sudo systemctl enable --now radiothermostat
```

## Features

- **Climate Control**: Current temp, humidity (CT80), HVAC state (`Idle` / `Heating` / `Cooling`), setpoint stepper, `Off`/`Heat`/`Cool`/`Auto` modes, `Auto`/`Circulate`/`On` fan modes, `Hold`, `Override` badge, and `Program Mode` (A/B/Vacation/Holiday on CT80 Rev B).
- **1-Day & 7-Day Graphs**: Read vs. Set temperature with HVAC heating/cooling background shading and interactive hover tooltips.
- **Weekly Schedule Editor**: Heat & Cool tabs, Mon–Sun editor (4 periods/day on CT-30, up to 7 on CT80), copy-to-weekdays/weekend/all, and sequential week saving.
- **Extras & Diagnostics**: One-click thermostat clock sync, Night Light, Lock Mode, Temp Swing, Fan Circulate Time, Save Energy, Wi-Fi RSSI / firmware info, and recent API log.
