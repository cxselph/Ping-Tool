#!/usr/bin/env python3
"""
Native messaging helper for the Ping Tool browser extension.

Speaks Chrome's native-messaging protocol over stdin/stdout (4-byte
little-endian length prefix + UTF-8 JSON) and shells out to the real
macOS `ping` command so the extension gets true ICMP results.

Supported commands (received from the extension):
  {"cmd": "ping_start", "ip": "192.168.1.10"}   -> stream live ping lines
  {"cmd": "ping_stop"}                            -> stop the live ping
  {"cmd": "scan", "base": "192.168.1",            -> ping a range, stream
           "start": 1, "end": 254, "timeout": 800}    per-host results
  {"cmd": "scan_stop"}                            -> cancel a running scan
  {"cmd": "ping_once", "ip": "192.168.1.10"}      -> single ping result
"""

import sys
import os
import struct
import json
import re
import threading
import subprocess
import signal
import ipaddress
import socket
from concurrent.futures import ThreadPoolExecutor

# Bound DNS waits so hosts without a PTR record don't stall a scan for long.
socket.setdefaulttimeout(2)

# Hard ceiling on hosts per scan, so a stray /8 can't spawn millions of pings.
MAX_SCAN_HOSTS = 8192

# Lightweight crash/diagnostic log (never writes to stdout — that's reserved for
# the native-messaging channel). Safe to delete; recreated on next launch.
LOG_PATH = os.path.expanduser("~/Library/Logs/PingToolHelper.log")


def log(msg):
    try:
        with open(LOG_PATH, "a") as f:
            f.write(str(msg) + "\n")
    except Exception:
        pass

# ---------------------------------------------------------------------------
# Native messaging I/O
# ---------------------------------------------------------------------------

_write_lock = threading.Lock()

IPV4_RE = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$")
TIME_RE = re.compile(r"time[=<]([\d.]+)\s*ms")


def read_message():
    raw_len = sys.stdin.buffer.read(4)
    if len(raw_len) < 4:
        return None
    msg_len = struct.unpack("=I", raw_len)[0]
    data = sys.stdin.buffer.read(msg_len)
    if len(data) < msg_len:
        return None
    return json.loads(data.decode("utf-8"))


def send_message(obj):
    encoded = json.dumps(obj).encode("utf-8")
    with _write_lock:
        try:
            sys.stdout.buffer.write(struct.pack("=I", len(encoded)))
            sys.stdout.buffer.write(encoded)
            sys.stdout.buffer.flush()
        except (BrokenPipeError, ValueError):
            # Browser went away; nothing more we can do.
            os._exit(0)


# ---------------------------------------------------------------------------
# Validation helpers
# ---------------------------------------------------------------------------

def valid_ipv4(ip):
    m = IPV4_RE.match(ip or "")
    if not m:
        return False
    return all(0 <= int(g) <= 255 for g in m.groups())


def parse_time(text):
    m = TIME_RE.search(text or "")
    return float(m.group(1)) if m else None


# ---------------------------------------------------------------------------
# Continuous ping
# ---------------------------------------------------------------------------

_ping_proc = None
_ping_lock = threading.Lock()


def stop_ping():
    global _ping_proc
    with _ping_lock:
        proc = _ping_proc
        _ping_proc = None
    if proc and proc.poll() is None:
        try:
            proc.terminate()
        except Exception:
            pass


def _stream_ping(proc):
    try:
        for raw in proc.stdout:
            line = raw.rstrip("\n")
            if not line:
                continue
            send_message({
                "type": "ping",
                "line": line,
                "time": parse_time(line),
                "reply": "bytes from" in line,
            })
    except Exception:
        pass
    finally:
        send_message({"type": "ping_end"})


def start_ping(ip):
    global _ping_proc
    if not valid_ipv4(ip):
        send_message({"type": "error", "context": "ping", "message": f"Invalid IP address: {ip}"})
        return
    stop_ping()
    try:
        proc = subprocess.Popen(
            ["/sbin/ping", "-n", ip],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            bufsize=1,
            universal_newlines=True,
        )
    except Exception as e:
        send_message({"type": "error", "context": "ping", "message": str(e)})
        return
    with _ping_lock:
        _ping_proc = proc
    send_message({"type": "ping_started", "ip": ip})
    threading.Thread(target=_stream_ping, args=(proc,), daemon=True).start()


# ---------------------------------------------------------------------------
# Subnet scan
# ---------------------------------------------------------------------------

_scan_cancel = threading.Event()
_scan_active = threading.Lock()


def stop_scan():
    _scan_cancel.set()


def reverse_dns(ip):
    """Best-effort PTR lookup; returns a hostname or None."""
    try:
        name = socket.gethostbyaddr(ip)[0]
        if name and name != ip:
            return name.rstrip(".")
    except Exception:
        pass
    return None


def _ping_one(ip, timeout_ms):
    if _scan_cancel.is_set():
        return ip, False, None, None
    try:
        # macOS ping: -c count, -W wait-for-reply in ms, -n numeric, -t TTL(unused)
        result = subprocess.run(
            ["/sbin/ping", "-c", "1", "-W", str(timeout_ms), "-n", ip],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            universal_newlines=True,
            timeout=(timeout_ms / 1000.0) + 2,
        )
        up = result.returncode == 0
    except Exception:
        return ip, False, None, None
    if not up:
        return ip, False, None, None
    return ip, True, parse_time(result.stdout), reverse_dns(ip)


def expand_cidr(cidr):
    """Return (ips, error). Accepts 'a.b.c.d/len' or a bare IP (treated as /32)."""
    try:
        net = ipaddress.ip_network(cidr.strip(), strict=False)
    except ValueError as e:
        return None, f"Invalid subnet: {cidr} ({e})"
    if net.version != 4:
        return None, "Only IPv4 subnets are supported."
    # Check size cheaply BEFORE materializing the host list, so a /8 is
    # rejected instantly instead of building 16M strings.
    count = net.num_addresses
    if net.prefixlen < 31:
        count -= 2  # network + broadcast excluded
    if count > MAX_SCAN_HOSTS:
        return None, f"{count} hosts exceeds the {MAX_SCAN_HOSTS}-host limit. Use a smaller subnet (e.g. /19 or longer)."
    # hosts() drops network/broadcast for /31-/0; for /32 it yields the single IP.
    if net.prefixlen >= 31:
        ips = [str(net.network_address)] if net.prefixlen == 32 else [str(h) for h in net]
    else:
        ips = [str(h) for h in net.hosts()]
    return ips, None


def run_scan(cidr, timeout_ms):
    ips, err = expand_cidr(cidr or "")
    if err:
        send_message({"type": "error", "context": "scan", "message": err})
        return

    if not _scan_active.acquire(blocking=False):
        send_message({"type": "error", "context": "scan", "message": "A scan is already running."})
        return

    try:
        _scan_cancel.clear()
        total = len(ips)
        done = 0
        send_message({"type": "scan_started", "total": total, "cidr": cidr})

        from concurrent.futures import as_completed
        with ThreadPoolExecutor(max_workers=64) as pool:
            futures = {pool.submit(_ping_one, ip, timeout_ms): ip for ip in ips}
            for fut in as_completed(futures):
                done += 1
                ip, up, t, host = fut.result()
                send_message({
                    "type": "scan_progress",
                    "done": done,
                    "total": total,
                    "ip": ip,
                    "up": up,
                    "time": t,
                    "host": host,
                })
                if _scan_cancel.is_set():
                    break
        send_message({"type": "scan_done", "cancelled": _scan_cancel.is_set()})
    finally:
        _scan_active.release()


# ---------------------------------------------------------------------------
# Single ping
# ---------------------------------------------------------------------------

def send_log_contents():
    try:
        with open(LOG_PATH, "r") as f:
            data = f.read()
        if len(data) > 64000:  # only the tail, keep messages small
            data = "…(truncated)…\n" + data[-64000:]
        send_message({"type": "log_contents", "text": data, "path": LOG_PATH})
    except FileNotFoundError:
        send_message({"type": "log_contents", "text": "", "path": LOG_PATH})
    except Exception as e:
        send_message({"type": "log_contents", "text": f"(error reading log: {e})", "path": LOG_PATH})


def clear_log_file():
    try:
        open(LOG_PATH, "w").close()
    except Exception:
        pass
    log("=== log cleared ===")
    send_message({"type": "log_cleared"})


def ping_once(ip, timeout_ms=1000):
    if not valid_ipv4(ip):
        send_message({"type": "error", "context": "ping_once", "message": f"Invalid IP address: {ip}"})
        return
    ip, up, t, host = _ping_one(ip, timeout_ms)
    send_message({"type": "ping_once_result", "ip": ip, "up": up, "time": t, "host": host})


# ---------------------------------------------------------------------------
# Main loop
# ---------------------------------------------------------------------------

def main():
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    log("=== helper started ===")
    send_message({"type": "hello", "message": "ping helper ready"})
    while True:
        msg = read_message()
        if msg is None:
            break
        cmd = msg.get("cmd")
        log("cmd: " + str(cmd))
        if cmd == "ping_start":
            start_ping(msg.get("ip"))
        elif cmd == "ping_stop":
            stop_ping()
            send_message({"type": "ping_stopped"})
        elif cmd == "scan":
            threading.Thread(
                target=run_scan,
                args=(msg.get("cidr"), msg.get("timeout", 800)),
                daemon=True,
            ).start()
        elif cmd == "scan_stop":
            stop_scan()
        elif cmd == "ping_once":
            threading.Thread(target=ping_once, args=(msg.get("ip"), msg.get("timeout", 1000)), daemon=True).start()
        elif cmd == "get_log":
            send_log_contents()
        elif cmd == "clear_log":
            clear_log_file()
        elif cmd == "ping":
            # legacy/no-op
            pass
    stop_ping()
    stop_scan()


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        pass
    except Exception:
        import traceback
        log("FATAL:\n" + traceback.format_exc())
