#!/usr/bin/env python3
"""Local DNS forwarder: UDP 127.0.0.1:5353 -> DNS-over-TCP to public resolvers
on SO_MARK=0x2024 sockets (the marked path bypasses Throne's nft redirect and
reaches the internet directly). Needed because UDP/53 to public resolvers is
filtered on the direct path, while TCP/53 works.

Usage: python3 egress-core/dns_tcp_fwd.py [port]
"""
import socket
import sys
from concurrent.futures import ThreadPoolExecutor

LISTEN = ("127.0.0.1", int(sys.argv[1]) if len(sys.argv) > 1 else 5353)
UPSTREAMS = [("1.1.1.1", 53), ("8.8.8.8", 53), ("9.9.9.9", 53)]
MARK = 0x2024


def query_tcp(server, q):
    s = socket.socket()
    s.settimeout(4)
    s.setsockopt(socket.SOL_SOCKET, 36, MARK)
    try:
        s.connect(server)
        s.sendall(len(q).to_bytes(2, "big") + q)
        hdr = s.recv(2)
        if len(hdr) < 2:
            return None
        n = int.from_bytes(hdr, "big")
        data = b""
        while len(data) < n:
            c = s.recv(n - len(data))
            if not c:
                break
            data += c
        return data if len(data) == n else None
    except Exception:
        return None
    finally:
        s.close()


def handle(srv, data, addr):
    for up in UPSTREAMS:
        ans = query_tcp(up, data)
        if ans:
            try:
                srv.sendto(ans, addr)
            except Exception:
                pass
            return


def main():
    srv = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    srv.bind(LISTEN)
    print(f"dns-tcp-fwd listening on {LISTEN[0]}:{LISTEN[1]} -> TCP/53 marked 0x2024", flush=True)
    pool = ThreadPoolExecutor(max_workers=32)
    while True:
        try:
            data, addr = srv.recvfrom(4096)
        except Exception:
            continue
        pool.submit(handle, srv, data, addr)


if __name__ == "__main__":
    main()
