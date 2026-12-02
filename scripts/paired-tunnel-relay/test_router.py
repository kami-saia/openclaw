"""Real loopback HTTP contract tests. Run: python3 -m unittest discover -s scripts/paired-tunnel-relay -v"""

import asyncio
from contextlib import AsyncExitStack, suppress
from pathlib import Path
import tempfile
import unittest

from router import Config, Gateway, PATH, Router, load_config

A = "ab" * 32
B = "cd" * 32
UNKNOWN = "ef" * 32


class RouterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.stack = AsyncExitStack()
        self.routers = []
        self.writers = []
        self.handlers = set()

    async def asyncTearDown(self):
        for writer in self.writers:
            writer.close()
            with suppress(ConnectionError):
                await writer.wait_closed()
        for task in self.handlers:
            task.cancel()
        await asyncio.gather(*self.handlers, return_exceptions=True)
        await self.stack.aclose()
        self.assertTrue(all(router.inflight == 0 for router in self.routers))
        self.assertTrue(all(not any(router.probing.values()) for router in self.routers))

    async def server(self, handler):
        async def tracked(reader, writer):
            task = asyncio.current_task()
            self.handlers.add(task)
            try:
                await handler(reader, writer)
            finally:
                writer.close()
                await writer.wait_closed()
                self.handlers.discard(task)

        server = await self.stack.enter_async_context(
            await asyncio.start_server(tracked, "127.0.0.1", 0, limit=8192)
        )
        return server.sockets[0].getsockname()[1]

    async def gateway(self, admitted, *, response=None):
        calls = []

        async def handle(reader, writer):
            head = await reader.readuntil(b"\r\n\r\n")
            calls.append(head)
            key = next(line.split(b": ", 1)[1] for line in head.split(b"\r\n")
                       if line.startswith(b"X-Iroh-Endpoint-Id:"))
            allowed = key.decode() in admitted
            body = b"true" if allowed else b"false"
            writer.write(response if response is not None else
                         b"HTTP/1.1 " + (b"200 OK" if allowed else b"403 Forbidden") +
                         f"\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n".encode() + body)
            await writer.drain()

        return await self.server(handle), calls

    async def router(self, ports, **kwargs):
        router = Router(Config(18800, tuple(Gateway(f"gw{i}", port) for i, port in enumerate(ports)), **kwargs))
        self.routers.append(router)
        return await self.server(router.handle), router

    async def request(self, port, key=A, *, raw=None):
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        self.writers.append(writer)
        writer.write(raw if raw is not None else
                     f"POST {PATH} HTTP/1.1\r\nHost: localhost\r\nX-Iroh-Endpoint-Id: {key}\r\nContent-Length: 0\r\n\r\n".encode())
        await writer.drain()
        try:
            result = await reader.read()
        except ConnectionResetError:
            result = b""
        writer.close()
        with suppress(ConnectionError):
            await writer.wait_closed()
        return result

    async def test_union_live_revocation_and_unknown_denial(self):
        admitted_a, admitted_b = {A}, {B}
        port_a, calls_a = await self.gateway(admitted_a)
        port_b, calls_b = await self.gateway(admitted_b)
        port, _ = await self.router([port_a, port_b])
        for key in [A, B]:
            self.assertTrue((await self.request(port, key)).endswith(b"\r\n\r\ntrue"))
        admitted_a.clear()
        for key in [A, UNKNOWN]:
            response = await self.request(port, key)
            self.assertIn(b"403 Forbidden", response)
            self.assertTrue(response.endswith(b"false"))
        self.assertTrue(calls_a and calls_b)

    async def test_dead_gateway_and_router_deadline(self):
        # Half-open SSH forward: TCP opens, but no HTTP reply ever arrives.
        closed = asyncio.Event()

        async def hang(reader, writer):
            await reader.read()
            closed.set()

        dead = await self.server(hang)
        healthy, _ = await self.gateway({B})
        port, _ = await self.router([dead, healthy], timeout_ms=1000)
        self.assertTrue((await self.request(port, B)).endswith(b"true"))
        await asyncio.wait_for(closed.wait(), 3)
        denied = await asyncio.wait_for(self.request(port, A), 3)
        self.assertIn(b"403 Forbidden", denied)

    async def test_strict_gateway_response(self):
        for response in [
            b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\ntrue\n",
            b"HTTP/1.1 403 Forbidden\r\nContent-Length: 4\r\n\r\ntrue",
            b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\ntrueX",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ntrue\r\n0\r\n\r\n",
            b"garbage\r\n\r\ntrue",
        ]:
            upstream, _ = await self.gateway(set(), response=response)
            port, _ = await self.router([upstream])
            self.assertIn(b"403 Forbidden", await self.request(port))

    async def test_invalid_requests_never_fan_out(self):
        upstream, calls = await self.gateway({A})
        port, _ = await self.router([upstream])
        for raw in [
            f"POST {PATH} HTTP/1.1\r\nX-Iroh-Endpoint-Id: {A}\r\nX-Iroh-Endpoint-Id: {B}\r\n\r\n".encode(),
            f"POST {PATH} HTTP/1.1\r\nX-Iroh-Endpoint-Id: not-a-key\r\n\r\n".encode(),
            f"POST {PATH} HTTP/1.1\r\nX-Iroh-Endpoint-Id: {A}\r\nContent-Length: 1\r\n\r\nx".encode(),
            f"GET {PATH} HTTP/1.1\r\nX-Iroh-Endpoint-Id: {A}\r\n\r\n".encode(),
            f"POST /hooks/wake HTTP/1.1\r\nX-Iroh-Endpoint-Id: {A}\r\n\r\n".encode(),
            b"POST / HTTP/1.1\r\n\r\n",
            b"POST / HTTP/1.1\r\nX-Large: " + b"x" * 9000 + b"\r\n\r\n",
        ]:
            self.assertNotIn(b"200 OK", await self.request(port, raw=raw))
        self.assertEqual(calls, [])

    async def test_overload_does_not_queue_and_partial_headers_time_out(self):
        upstream, calls = await self.gateway({A})
        port, _ = await self.router([upstream], max_inflight=1, timeout_ms=1000)
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        self.writers.append(writer)
        writer.write(b"POST ")
        await writer.drain()
        # The fixture handshake confirms the server accepted the first socket.
        self.assertEqual(await asyncio.wait_for(self.request(port), 1), b"")
        self.assertIn(b"403 Forbidden", await asyncio.wait_for(reader.read(), 3))
        self.assertEqual(calls, [])

    async def test_slow_gateway_cannot_starve_a_fast_one(self):
        # A slow Gateway holds its probes; past its cap it is skipped, so requests the fast
        # Gateway admits keep finishing while unknown keys flood the router.
        release = asyncio.Event()

        async def slow(reader, writer):
            await release.wait()

        slow_port = await self.server(slow)
        fast_port, _ = await self.gateway({B})
        port, router = await self.router(
            [slow_port, fast_port], max_inflight=8, gateway_max_inflight=2, timeout_ms=3000
        )
        # Fill every request slot: without the per-Gateway cap all 8 would wait on the slow one.
        flood = [asyncio.create_task(self.request(port, UNKNOWN)) for _ in range(8)]
        async def settled():
            while router.probing["gw0"] < 2 or router.inflight > 2:
                await asyncio.sleep(0.01)

        await asyncio.wait_for(settled(), 1)
        for _ in range(10):
            self.assertTrue((await asyncio.wait_for(self.request(port, B), 1)).endswith(b"true"))
        self.assertIn(b"403 Forbidden", await asyncio.wait_for(self.request(port, UNKNOWN), 1))
        release.set()
        for response in await asyncio.gather(*flood):
            self.assertIn(b"403 Forbidden", response)

    def test_config_ports_are_unique_and_loopback_only(self):
        example = Path(__file__).with_name("example.toml")
        config = load_config(str(example))
        self.assertEqual([gateway.port for gateway in config.gateways], [18799, 18801])
        for text in [
            'listen_port=18800\ngateways=[]',
            'listen_port=18800\n[[gateways]]\nname="a"\nport=18800',
            'listen_port=18800\n[[gateways]]\nname="a"\nport=true',
            'listen_port=18800\n[[gateways]]\nname="a"\nport=1\nhost="evil.example"',
            example.read_text() + '\n[[gateways]]\nname="work"\nport=18802',
            example.read_text().replace("max_inflight = 32", "max_inflight = 16"),
        ]:
            with tempfile.NamedTemporaryFile(mode="w", suffix=".toml") as source:
                source.write(text)
                source.flush()
                with self.assertRaises(ValueError):
                    load_config(source.name)


if __name__ == "__main__":
    unittest.main()
