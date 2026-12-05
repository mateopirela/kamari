"""Refuse URLs that point at local or private network addresses."""

from __future__ import annotations

import ipaddress
import socket
from urllib.parse import urlsplit


def _resolve(host: str) -> list[str]:
    """All addresses a host name resolves to (IP literals resolve to themselves)."""
    return sorted({info[4][0] for info in socket.getaddrinfo(host, None)})


def is_allowed_url(url: str) -> bool:
    """True for http(s) URLs whose host resolves only to public addresses."""
    try:
        parts = urlsplit(url)
        if parts.scheme not in ("http", "https") or not parts.hostname:
            return False
        addrs = _resolve(parts.hostname)
        if not addrs:
            return False
        for raw in addrs:
            ip = ipaddress.ip_address(raw.split("%")[0])
            if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped:
                ip = ip.ipv4_mapped
            if (
                ip.is_loopback or ip.is_private or ip.is_link_local or ip.is_unspecified
                or ip.is_multicast or ip.is_reserved or not ip.is_global
            ):
                return False
        return True
    except (ValueError, OSError):
        return False
