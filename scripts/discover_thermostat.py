#!/usr/bin/env python3
"""
Discover Radio Thermostat devices on the local network using the
Marvell Service Discovery Protocol (UDP multicast 239.255.255.250:1900)
documented in Section 3 of the RTCOA Wi-Fi USNAP API v1.3 spec.
"""

from __future__ import annotations

import socket
import sys

SSDP_ADDR = "239.255.255.250"
SSDP_PORT = 1900
DISCOVER_MSG = (
    "TYPE: WM-DISCOVER\r\n"
    "VERSION: 1.0\r\n"
    "\r\n"
    "services: com.rtcoa.tstat*\r\n"
    "\r\n"
).encode("ascii")


def discover(timeout_sec: float = 3.0) -> list[str]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
    sock.settimeout(timeout_sec)
    sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 3)

    found = []
    try:
        sock.sendto(DISCOVER_MSG, (SSDP_ADDR, SSDP_PORT))
        while True:
            try:
                data, addr = sock.recvfrom(4096)
            except socket.timeout:
                break
            text = data.decode("utf-8", errors="replace")
            location = None
            for line in text.splitlines():
                if line.lower().startswith("location:"):
                    location = line.split(":", 1)[1].strip()
                    break
            entry = location or f"http://{addr[0]}/tstat"
            if entry not in found:
                found.append(entry)
    finally:
        sock.close()

    return found


if __name__ == "__main__":
    print("Scanning local network for Radio Thermostat devices (3s)...")
    devices = discover()
    if not devices:
        print("No devices responded to WM-DISCOVER multicast.", file=sys.stderr)
        print("Tip: Check your router's DHCP client list or run `arp -a` for 'thermostat'.", file=sys.stderr)
        sys.exit(1)

    for uri in devices:
        print(f"Found: {uri}")
