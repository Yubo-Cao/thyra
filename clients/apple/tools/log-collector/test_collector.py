import http.client
from pathlib import Path
from tempfile import TemporaryDirectory
import threading
import unittest

from collector import Collector, MAX_BODY, MAX_LINE, MAX_RECORDS, parse_batch


class BatchTests(unittest.TestCase):
    def test_preserves_objects_and_terminates_last_line(self):
        body = '{"msg":"a\\nb"}\r\n{"msg":"雪"}'.encode()
        self.assertEqual(parse_batch(body), body + b"\n")
        self.assertEqual(parse_batch(body + b"\n"), body + b"\n")

    def test_rejects_invalid_batches(self):
        for bad in (b"", b'{}\n\n', b"[]", b"true", b"{}{}", b'{"x":NaN}',
                    b'{"x":"\xff"}', b'{}\n{', b' ' * MAX_LINE + b'{}',
                    b'{}\n' * (MAX_RECORDS + 1), b' ' * (MAX_BODY + 1)):
            with self.subTest(body=bad[:20]), self.assertRaises(ValueError):
                parse_batch(bad)


class HTTPTests(unittest.TestCase):
    def test_post_and_tail(self):
        with TemporaryDirectory() as directory, Collector(0, Path(directory)) as server:
            thread = threading.Thread(target=server.serve_forever)
            thread.start()
            try:
                def request(method, route, body=None):
                    with_connection = http.client.HTTPConnection(*server.server_address, timeout=3)
                    try:
                        with_connection.request(method, route, body)
                        response = with_connection.getresponse()
                        return response.status, response.read()
                    finally:
                        with_connection.close()

                self.assertEqual(request("GET", "/tail"), (200, b""))
                old = b'{"old":true}\n'
                (Path(directory) / "2000-01-01.jsonl").write_bytes(old * 800)
                (Path(directory) / "ignore.jsonl").write_bytes(b'junk\n')
                body = b'{"a":1}\n{"b":2}\n'
                self.assertEqual(request("POST", "/log", body)[0], 204)
                self.assertEqual(request("POST", "/log", b'{}\ninvalid')[0], 400)
                self.assertEqual(request("POST", "/log", b'x' * (MAX_BODY + 1))[0], 413)
                self.assertEqual(request("GET", "/tail?n=2"), (200, body))
                self.assertEqual(request("GET", "/tail?n=3"), (200, old + body))
                self.assertEqual(request("GET", "/tail"), (200, old * 198 + body))
                for suffix in ("?n=0", "?n=1001", "?n=x", "?n=1&n=2", "?n="):
                    self.assertEqual(request("GET", "/tail" + suffix)[0], 400)
            finally:
                server.shutdown()
                thread.join()


if __name__ == "__main__":
    unittest.main()
