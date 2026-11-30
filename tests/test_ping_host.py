"""The native host only ever pings a well-formed IPv4 address, passed as its own argument (no shell)."""
import importlib.util
import pathlib
import unittest

spec = importlib.util.spec_from_file_location(
    "ping_host", pathlib.Path(__file__).resolve().parent.parent / "native-host" / "ping_host.py")
ping_host = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ping_host)


class ValidIPv4(unittest.TestCase):
    def test_accepts_addresses(self):
        for ip in ("10.0.0.1", "192.168.1.254", "0.0.0.0", "255.255.255.255"):
            self.assertTrue(ping_host.valid_ipv4(ip), ip)

    def test_refuses_anything_else(self):
        for ip in ("", None, "256.1.1.1", "1.2.3", "1.2.3.4.5", "example.com", "1.2.3.4; rm -rf /",
                   "-c 1 1.2.3.4", "1.2.3.4 -f", "::1", "1.2.3.a"):
            self.assertFalse(ping_host.valid_ipv4(ip), ip)


class ParseTime(unittest.TestCase):
    def test_reads_ping_output(self):
        self.assertEqual(ping_host.parse_time("64 bytes from 10.0.0.1: icmp_seq=0 ttl=64 time=1.234 ms"), 1.234)
        self.assertEqual(ping_host.parse_time("time<1 ms"), 1.0)
        self.assertIsNone(ping_host.parse_time("Request timeout for icmp_seq 0"))
        self.assertIsNone(ping_host.parse_time(None))


if __name__ == "__main__":
    unittest.main()
