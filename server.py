#!/usr/bin/env python3
"""
Zero-dependency Raspberry Pi / local server for Radio Thermostat:
  1. Serves the pure HTML/CSS/JS frontend on http://0.0.0.0:8080
  2. Proxies /api/* requests to http://<thermostat-ip>/* (CORS-free, serialized)
  3. Polls /tstat in the background and logs 7 days of history to data/history.csv
  4. Auto-discovers the thermostat IP via WM-DISCOVER if --ip is omitted
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse

APP_DIR = Path(__file__).resolve().parent
DATA_DIR = APP_DIR / "data"
CSV_FILE = DATA_DIR / "history.csv"
CONFIG_FILE = DATA_DIR / "config.json"
CSV_HEADER = "timestamp,temp,set_temp,tmode,tstate"
MAX_HISTORY_SEC = 7 * 24 * 60 * 60

HOLD_LOCK = threading.Lock()
HOLD_STATE = {
    "max_hold_minutes": 0,
    "override_started_at": None,
    "last_target": None,
    "disable_cooling": False,
}

SSDP_ADDR = "239.255.255.250"
SSDP_PORT = 1900
DISCOVER_MSG = (
    "TYPE: WM-DISCOVER\r\n"
    "VERSION: 1.0\r\n"
    "\r\n"
    "services: com.rtcoa.tstat*\r\n"
    "\r\n"
).encode("ascii")

# Sec 2.6.1: Thermostat web server is single-threaded; serialize all requests.
TSTAT_LOCK = threading.Lock()
THERMOSTAT_IP = ""


def discover_thermostat_ip(timeout_sec: float = 3.0) -> str:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.settimeout(timeout_sec)
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 3)
    try:
        sock.sendto(DISCOVER_MSG, (SSDP_ADDR, SSDP_PORT))
        while True:
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                break
            text = data.decode("utf-8", errors="replace")
            for line in text.splitlines():
                if line.lower().startswith("location:"):
                    loc = line.split(":", 1)[1].strip()
                    parsed = urlparse(loc)
                    if parsed.hostname:
                        return parsed.hostname
            return addr[0]
    except OSError:
        return ""
    finally:
        sock.close()
    return ""


def request_thermostat(path: str, method: str = "GET", body: bytes | None = None) -> tuple[int, bytes]:
    if not THERMOSTAT_IP:
        return 503, json.dumps({"error": -1, "error_msg": "Thermostat IP not configured."}).encode("utf-8")

    url = f"http://{THERMOSTAT_IP}{path}"
    headers = {"Connection": "close", "Accept-Encoding": "identity"}
    if body is not None:
        # Sec 2.6.2: Chunked encoding is not supported; urllib sets Content-Length for bytes.
        headers["Content-Type"] = "application/x-www-form-urlencoded"
        headers["Content-Length"] = str(len(body))

    req_timeout = 12 if path.startswith("/tstat/program") else 6
    attempts = 2 if method == "GET" else 1
    with TSTAT_LOCK:
        for attempt in range(attempts):
            req = urllib.request.Request(url, data=body, headers=headers, method=method)
            try:
                with urllib.request.urlopen(req, timeout=req_timeout) as resp:
                    data = resp.read()
                    time.sleep(0.05)  # Give single-threaded USNAP module time to close socket
                    return resp.status, data
            except urllib.error.HTTPError as e:
                data = e.read()
                time.sleep(0.05)
                return e.code, data
            except Exception as e:
                if attempt < attempts - 1:
                    time.sleep(0.25)
                    continue
                print(f"[proxy] {method} {url} failed: {e}", file=sys.stderr)
                msg = json.dumps({"error": -1, "error_msg": f"Thermostat unreachable ({url}): {e}"}).encode("utf-8")
                return 502, msg


def append_history_row(data: dict) -> None:
    temp = data.get("temp", -1)
    if not isinstance(temp, (int, float)) or temp < 0:
        return

    tmode = data.get("tmode", 0)
    tstate = data.get("tstate", 0)
    set_temp = ""
    if tmode == 1:
        set_temp = data.get("t_heat", "")
    elif tmode == 2:
        set_temp = data.get("t_cool", "")
    elif tmode == 3:
        if data.get("ttarget") == 2:
            set_temp = data.get("it_cool", data.get("t_cool", ""))
        else:
            set_temp = data.get("it_heat", data.get("t_heat", ""))

    now = int(time.time())
    cutoff = now - MAX_HISTORY_SEC

    DATA_DIR.mkdir(parents=True, exist_ok=True)
    lines = []
    if CSV_FILE.exists():
        lines = CSV_FILE.read_text(encoding="utf-8").splitlines()

    kept = [CSV_HEADER]
    for line in lines[1:]:
        if not line.strip():
            continue
        try:
            if int(line.split(",", 1)[0]) >= cutoff:
                kept.append(line)
        except ValueError:
            continue

    kept.append(f"{now},{temp},{set_temp},{tmode},{tstate}")
    CSV_FILE.write_text("\n".join(kept) + "\n", encoding="utf-8")


def load_server_config() -> None:
    global THERMOSTAT_IP
    if CONFIG_FILE.exists():
        try:
            cfg = json.loads(CONFIG_FILE.read_text(encoding="utf-8"))
            with HOLD_LOCK:
                HOLD_STATE["max_hold_minutes"] = max(0, int(cfg.get("max_hold_minutes", 0)))
                HOLD_STATE["disable_cooling"] = bool(cfg.get("disable_cooling", False))
            saved_ip = str(cfg.get("thermostat_ip", "")).strip()
            if saved_ip:
                THERMOSTAT_IP = saved_ip
        except Exception:
            pass


def save_server_config() -> None:
    DATA_DIR.mkdir(parents=True, exist_ok=True)
    with HOLD_LOCK:
        cfg = {
            "max_hold_minutes": HOLD_STATE["max_hold_minutes"],
            "thermostat_ip": THERMOSTAT_IP,
            "disable_cooling": HOLD_STATE["disable_cooling"],
        }
    CONFIG_FILE.write_text(json.dumps(cfg, indent=2) + "\n", encoding="utf-8")


def get_scheduled_temp(tmode: int, tstat_time: dict | None) -> float | None:
    if tmode not in (1, 2):
        return None
    mode_str = "heat" if tmode == 1 else "cool"
    day_slugs = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]

    if tstat_time and isinstance(tstat_time.get("day"), int):
        day = tstat_time["day"] % 7
        now_mins = int(tstat_time.get("hour", 0)) * 60 + int(tstat_time.get("minute", tstat_time.get("minutes", 0)))
    else:
        lt = time.localtime()
        day = lt.tm_wday
        now_mins = lt.tm_hour * 60 + lt.tm_min

    def parse_pairs(arr):
        if not isinstance(arr, list):
            return []
        return [(int(arr[i]), float(arr[i + 1])) for i in range(0, len(arr) - 1, 2)]

    def fetch_day(d: int):
        status, payload = request_thermostat(f"/tstat/program/{mode_str}/{day_slugs[d]}", "GET")
        if status != 200:
            return []
        try:
            obj = json.loads(payload.decode("utf-8"))
            return sorted(parse_pairs(obj.get(str(d), [])))
        except Exception:
            return []

    today_pairs = fetch_day(day)
    active = [temp for mins, temp in today_pairs if mins <= now_mins]
    if active:
        return active[-1]

    prev_day = (day + 6) % 7
    prev_pairs = fetch_day(prev_day)
    return prev_pairs[-1][1] if prev_pairs else None


def mark_override_from_post(body_bytes: bytes | None) -> None:
    if not body_bytes:
        return
    try:
        payload = json.loads(body_bytes.decode("utf-8"))
    except Exception:
        return
    if not isinstance(payload, dict):
        return
    with HOLD_LOCK:
        if HOLD_STATE["max_hold_minutes"] <= 0:
            return
        if payload.get("hold") == 0 and "t_heat" not in payload and "t_cool" not in payload:
            HOLD_STATE["override_started_at"] = None
            return
        if payload.get("hold") == 1 or "t_heat" in payload or "t_cool" in payload or "it_heat" in payload or "it_cool" in payload:
            HOLD_STATE["override_started_at"] = time.time()
            HOLD_STATE["last_target"] = payload.get("t_heat", payload.get("t_cool", payload.get("it_heat", payload.get("it_cool"))))


def track_and_enforce_max_hold(data: dict) -> None:
    tmode = data.get("tmode", 0)
    hold = int(data.get("hold", 0) or 0)
    override = int(data.get("override", 0) or 0)
    target = data.get("t_heat") if tmode == 1 else data.get("t_cool") if tmode == 2 else None

    with HOLD_LOCK:
        max_mins = HOLD_STATE["max_hold_minutes"]
        if max_mins <= 0 or tmode not in (1, 2):
            HOLD_STATE["override_started_at"] = None
            HOLD_STATE["last_target"] = target
            return

        is_overridden = bool(hold or override)
        target_changed = (
            target is not None
            and HOLD_STATE["last_target"] is not None
            and target != HOLD_STATE["last_target"]
        )

        if not is_overridden:
            if target_changed:
                # CT-30 firmware reports override=0 even during temporary overrides;
                # check outside lock if target differs from schedule.
                pass
            elif HOLD_STATE["override_started_at"] is None:
                HOLD_STATE["last_target"] = target
                return
        else:
            if HOLD_STATE["override_started_at"] is None or target_changed:
                HOLD_STATE["override_started_at"] = time.time()
                HOLD_STATE["last_target"] = target

        started_at = HOLD_STATE["override_started_at"]

    if not is_overridden and target_changed:
        sched_now = get_scheduled_temp(tmode, data.get("time"))
        with HOLD_LOCK:
            HOLD_STATE["last_target"] = target
            if sched_now is not None and target != sched_now:
                HOLD_STATE["override_started_at"] = time.time()
            else:
                HOLD_STATE["override_started_at"] = None
        return

    elapsed = time.time() - (started_at or time.time())
    if elapsed < max_mins * 60:
        return

    # Timer expired: revert hold and restore scheduled temperature outside HOLD_LOCK
    sched_temp = get_scheduled_temp(tmode, data.get("time"))
    revert_payload = {"hold": 0}
    if sched_temp is not None:
        if tmode == 1:
            revert_payload["t_heat"] = sched_temp
        elif tmode == 2:
            revert_payload["t_cool"] = sched_temp

    body = json.dumps(revert_payload).encode("utf-8")
    status, _ = request_thermostat("/tstat", method="POST", body=body)
    if status == 200:
        print(f"[max-hold] Reverted override after {max_mins}m -> {revert_payload}", file=sys.stderr)
        with HOLD_LOCK:
            HOLD_STATE["override_started_at"] = None
            HOLD_STATE["last_target"] = sched_temp


def poller_loop(interval_sec: int) -> None:
    # Initial slight delay so startup stays snappy
    time.sleep(2)
    last_csv_ts = 0.0
    while True:
        now = time.time()
        with HOLD_LOCK:
            max_hold_active = HOLD_STATE["max_hold_minutes"] > 0

        should_log_csv = interval_sec > 0 and (now - last_csv_ts) >= interval_sec
        if THERMOSTAT_IP and (should_log_csv or max_hold_active):
            status, payload = request_thermostat("/tstat", "GET")
            if status == 200:
                try:
                    data = json.loads(payload.decode("utf-8"))
                    if should_log_csv:
                        append_history_row(data)
                        last_csv_ts = now
                    track_and_enforce_max_hold(data)
                except Exception as e:
                    print(f"[poller] Parse/write error: {e}", file=sys.stderr)
            else:
                print(f"[poller] HTTP {status} polling /tstat", file=sys.stderr)

        sleep_for = 30 if max_hold_active else max(10, interval_sec or 60)
        time.sleep(sleep_for)


class ThermostatHandler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(APP_DIR), **kwargs)

    def log_message(self, format: str, *args) -> None:
        # Keep logs concise
        sys.stderr.write(f"[http] {self.address_string()} - {format % args}\n")

    def _send_json(self, status: int, obj: dict) -> None:
        resp_bytes = json.dumps(obj).encode("utf-8")
        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp_bytes)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(resp_bytes)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _handle_proxy(self, method: str) -> None:
        tstat_path = self.path[len("/api"):] or "/"
        # Strip query string if any (thermostat endpoints don't use query params)
        tstat_path = tstat_path.split("?", 1)[0]

        body = None
        if method == "POST":
            length = int(self.headers.get("Content-Length", "0"))
            body = self.rfile.read(length) if length > 0 else b""

        status, resp_bytes = request_thermostat(tstat_path, method=method, body=body)
        if status == 200 and tstat_path == "/tstat":
            if method == "POST":
                mark_override_from_post(body)
            elif method == "GET":
                try:
                    track_and_enforce_max_hold(json.loads(resp_bytes.decode("utf-8")))
                except Exception:
                    pass

        try:
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(resp_bytes)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(resp_bytes)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/server/config":
            with HOLD_LOCK:
                max_mins = HOLD_STATE["max_hold_minutes"]
                started = HOLD_STATE["override_started_at"]
                disable_cooling = HOLD_STATE["disable_cooling"]
            remaining = max(0, int(max_mins * 60 - (time.time() - started))) if (max_mins > 0 and started) else None
            self._send_json(
                200,
                {
                    "max_hold_minutes": max_mins,
                    "override_remaining_sec": remaining,
                    "thermostat_ip": THERMOSTAT_IP,
                    "disable_cooling": disable_cooling,
                },
            )
            return
        if self.path.startswith("/api/"):
            self._handle_proxy("GET")
            return
        super().do_GET()

    def do_POST(self) -> None:
        global THERMOSTAT_IP
        if self.path.split("?", 1)[0] == "/server/config":
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                cfg = json.loads(raw.decode("utf-8"))
            except Exception:
                self._send_json(400, {"error": -1, "error_msg": "Invalid JSON"})
                return

            if cfg.get("action") == "discover":
                found_ip = discover_thermostat_ip()
                if found_ip:
                    THERMOSTAT_IP = found_ip
                    save_server_config()
                    self._send_json(200, {"thermostat_ip": THERMOSTAT_IP, "discovered": True})
                else:
                    self._send_json(200, {"thermostat_ip": THERMOSTAT_IP, "discovered": False})
                return

            if "thermostat_ip" in cfg:
                new_ip = str(cfg.get("thermostat_ip", "")).strip()
                if new_ip.startswith("http://"):
                    new_ip = new_ip[len("http://"):]
                new_ip = new_ip.split("/", 1)[0].strip()
                THERMOSTAT_IP = new_ip

            if "max_hold_minutes" in cfg:
                try:
                    max_mins = max(0, int(cfg.get("max_hold_minutes", 0)))
                except Exception:
                    self._send_json(400, {"error": -1, "error_msg": "Invalid max_hold_minutes"})
                    return
                with HOLD_LOCK:
                    HOLD_STATE["max_hold_minutes"] = max_mins
                    if max_mins == 0:
                        HOLD_STATE["override_started_at"] = None

            if "disable_cooling" in cfg:
                with HOLD_LOCK:
                    HOLD_STATE["disable_cooling"] = bool(cfg.get("disable_cooling"))

            save_server_config()
            with HOLD_LOCK:
                max_mins = HOLD_STATE["max_hold_minutes"]
                disable_cooling = HOLD_STATE["disable_cooling"]
            self._send_json(
                200,
                {
                    "max_hold_minutes": max_mins,
                    "thermostat_ip": THERMOSTAT_IP,
                    "disable_cooling": disable_cooling,
                },
            )
            return
        if self.path.startswith("/api/"):
            self._handle_proxy("POST")
            return
        self.send_error(405, "Method Not Allowed")


def main() -> None:
    global THERMOSTAT_IP

    parser = argparse.ArgumentParser(description="Radio Thermostat Web App & Poller")
    parser.add_argument("--ip", default=os.environ.get("THERMOSTAT_IP", ""), help="Thermostat IP address (auto-discovers if omitted)")
    parser.add_argument("--host", default="0.0.0.0", help="Listen address (default: 0.0.0.0)")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8080")), help="Listen port (default: 8080)")
    parser.add_argument("--poll-seconds", type=int, default=300, help="Background temperature log interval in seconds (default: 300)")
    parser.add_argument("--max-hold-minutes", type=int, default=None, help="Auto-revert overrides/holds after N minutes (0 = disabled)")
    parser.add_argument("--no-cool", action="store_true", help="Disable cooling UI and skip loading cool schedule")
    args = parser.parse_args()

    load_server_config()
    saved_ip = THERMOSTAT_IP
    if args.max_hold_minutes is not None or args.no_cool:
        with HOLD_LOCK:
            if args.max_hold_minutes is not None:
                HOLD_STATE["max_hold_minutes"] = max(0, args.max_hold_minutes)
            if args.no_cool:
                HOLD_STATE["disable_cooling"] = True
        save_server_config()

    explicit_ip = args.ip.strip()
    if explicit_ip:
        THERMOSTAT_IP = explicit_ip
        save_server_config()
        print(f"Using thermostat IP: {THERMOSTAT_IP}")
    else:
        print("No --ip specified; scanning network for Radio Thermostat (3s)...")
        discovered_ip = discover_thermostat_ip()
        if discovered_ip:
            THERMOSTAT_IP = discovered_ip
            save_server_config()
            print(f"Discovered thermostat at: {THERMOSTAT_IP}")
        elif saved_ip:
            THERMOSTAT_IP = saved_ip
            print(f"Auto-discovery found nothing; falling back to last known IP: {THERMOSTAT_IP}")
        else:
            THERMOSTAT_IP = ""
            print("Warning: Could not auto-discover thermostat. Set IP in the web UI or pass --ip.", file=sys.stderr)

    if args.poll_seconds > 0:
        t = threading.Thread(target=poller_loop, args=(args.poll_seconds,), daemon=True)
        t.start()
        print(f"Background temperature logger active (every {args.poll_seconds}s -> {CSV_FILE})")

    server = ThreadingHTTPServer((args.host, args.port), ThermostatHandler)
    print(f"Serving Radio Thermostat Web App at http://{args.host}:{args.port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down.")
        server.server_close()


if __name__ == "__main__":
    main()
