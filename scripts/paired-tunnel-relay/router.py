#!/usr/bin/env python3
"""Loopback-only iroh HttpAccess union router; Python 3.11+, no dependencies."""

import argparse
import asyncio
from dataclasses import dataclass
import logging
import re
import tomllib

PATH = "/__openclaw__/paired-tunnel/relay-access"
HEADER_LIMIT = 8192
ENDPOINT_ID = re.compile(r"[0-9a-f]{64}", re.ASCII)


@dataclass(frozen=True)
class Gateway:
    name: str
    port: int


@dataclass(frozen=True)
class Config:
    listen_port: int
    gateways: tuple[Gateway, ...]
    timeout_ms: int = 1000
    max_inflight: int = 32
    gateway_max_inflight: int = 8


def load_config(path: str) -> Config:
    with open(path, "rb") as source:
        raw = tomllib.load(source)
    if set(raw) - {"listen_port", "gateways", "timeout_ms", "max_inflight", "gateway_max_inflight"}:
        raise ValueError("unknown router config field")

    def integer(value, low, high):
        if type(value) is not int or not low <= value <= high:
            raise ValueError(f"expected integer in {low}..{high}")
        return value

    port = integer(raw["listen_port"], 1, 65535)
    gateways = []
    names = set()
    ports = {port}
    for entry in raw["gateways"]:
        if set(entry) != {"name", "port"}:
            raise ValueError("gateway requires only name and port")
        name = entry["name"]
        upstream_port = integer(entry["port"], 1, 65535)
        if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name):
            raise ValueError("invalid gateway name")
        if name in names or upstream_port in ports:
            raise ValueError("gateway names and listener ports must be unique")
        names.add(name)
        ports.add(upstream_port)
        gateways.append(Gateway(name, upstream_port))
    if not gateways:
        raise ValueError("at least one gateway is required")
    max_inflight = integer(raw.get("max_inflight", 32), 1, 1024)
    gateway_max_inflight = integer(raw.get("gateway_max_inflight", 8), 1, 1024)
    # Slow Gateways together must leave request slots free, or they starve the fast ones.
    if gateway_max_inflight * len(gateways) >= max_inflight:
        raise ValueError("gateway_max_inflight times the gateway count must stay below max_inflight")
    return Config(
        port,
        tuple(gateways),
        integer(raw.get("timeout_ms", 1000), 1, 10000),
        max_inflight,
        gateway_max_inflight,
    )


async def read_head(reader):
    head = await reader.readuntil(b"\r\n\r\n")
    if len(head) > HEADER_LIMIT:
        raise ValueError("headers too large")
    lines = head.decode("ascii").split("\r\n")
    headers = {}
    for line in lines[1:-2]:
        name, separator, value = line.partition(":")
        if not separator or not re.fullmatch(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+", name):
            raise ValueError("invalid header")
        name = name.lower()
        if name in headers:
            raise ValueError("duplicate header")
        headers[name] = value.strip()
    return lines[0], headers


async def probe(gateway: Gateway, endpoint_id: str) -> bool:
    writer = None
    try:
        reader, writer = await asyncio.open_connection("127.0.0.1", gateway.port, limit=HEADER_LIMIT)
        writer.write(
            f"POST {PATH} HTTP/1.1\r\nHost: localhost\r\n"
            f"X-Iroh-Endpoint-Id: {endpoint_id}\r\nContent-Length: 0\r\n"
            "Connection: close\r\n\r\n".encode("ascii")
        )
        await writer.drain()
        status, headers = await read_head(reader)
        parts = status.split(" ", 2)
        if len(parts) < 2 or parts[0] not in {"HTTP/1.0", "HTTP/1.1"} or parts[1] != "200":
            return False
        # Gateway responds with Content-Length and Connection: close. Reject
        # alternate framing and require exact body + EOF, not a matching prefix.
        if headers.get("content-length") != "4" or "transfer-encoding" in headers:
            return False
        return await reader.readexactly(4) == b"true" and await reader.read(1) == b""
    except (OSError, ValueError, UnicodeError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
        logging.warning("gateway check failed: %s", gateway.name)
        return False
    finally:
        if writer is not None:
            writer.close()
            # Plain TCP transport: close releases the socket without waiting on
            # an untrusted upstream to finish. No TLS close_notify to await.


class Router:
    def __init__(self, config: Config):
        self.config = config
        self.inflight = 0
        self.probing = {gateway.name: 0 for gateway in config.gateways}

    async def bounded_probe(self, gateway: Gateway, endpoint_id: str) -> bool:
        # A Gateway already at its cap answers deny at once instead of queueing, so one slow
        # Gateway cannot hold requests open and starve the others. One event loop owns these.
        if self.probing[gateway.name] >= self.config.gateway_max_inflight:
            return False
        self.probing[gateway.name] += 1
        try:
            return await probe(gateway, endpoint_id)
        finally:
            self.probing[gateway.name] -= 1

    async def admitted(self, endpoint_id: str) -> bool:
        tasks = [
            asyncio.create_task(self.bounded_probe(gateway, endpoint_id))
            for gateway in self.config.gateways
        ]
        try:
            for result in asyncio.as_completed(tasks):
                if await result:
                    return True
            return False
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def handle(self, reader, writer):
        # Do not queue sockets behind a semaphore: reject before reading headers
        # or creating fanout tasks. One event-loop owns this counter.
        if self.inflight >= self.config.max_inflight:
            writer.close()
            return
        self.inflight += 1
        status, body = "403 Forbidden", "false"
        try:
            try:
                async with asyncio.timeout(self.config.timeout_ms / 1000):
                    request, headers = await read_head(reader)
                    if request not in {f"POST {PATH} HTTP/1.1", f"POST {PATH} HTTP/1.0"}:
                        status = "404 Not Found"
                    elif (
                        "transfer-encoding" not in headers
                        and headers.get("content-length", "0") == "0"
                        and ENDPOINT_ID.fullmatch(headers.get("x-iroh-endpoint-id", ""))
                        and await self.admitted(headers["x-iroh-endpoint-id"])
                    ):
                        status, body = "200 OK", "true"
            except TimeoutError:
                logging.warning("relay access check deadline exceeded")
            except (OSError, ValueError, UnicodeError, asyncio.IncompleteReadError, asyncio.LimitOverrunError):
                pass
            writer.write(
                f"HTTP/1.1 {status}\r\nContent-Type: text/plain\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n"
                f"Cache-Control: no-store\r\n\r\n{body}".encode("ascii")
            )
            async with asyncio.timeout(1):
                await writer.drain()
        except (OSError, TimeoutError):
            pass
        finally:
            writer.close()
            self.inflight -= 1

    async def serve(self):
        server = await asyncio.start_server(
            self.handle, "127.0.0.1", self.config.listen_port, limit=HEADER_LIMIT,
        )
        logging.info("relay access listening on 127.0.0.1:%s; gateways=%s", self.config.listen_port,
                     ",".join(gateway.name for gateway in self.config.gateways))
        async with server:
            await server.serve_forever()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", required=True)
    parser.add_argument("--check", action="store_true", help="validate config and exit")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    config = load_config(args.config)
    if not args.check:
        asyncio.run(Router(config).serve())


if __name__ == "__main__":
    main()
