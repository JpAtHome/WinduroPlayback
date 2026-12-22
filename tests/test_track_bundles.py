import gzip
import struct
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import update_tracks
import validate_tracks


def decode_signed_varint(buf, offset):
    value = 0
    shift = 0
    while True:
        byte = buf[offset]
        offset += 1
        value |= (byte & 0x7F) << shift
        if byte < 0x80:
            break
        shift += 7
    signed = (value >> 1) if (value & 1) == 0 else -((value + 1) >> 1)
    return signed, offset


def decode_wtrb(compressed_bytes):
    raw = gzip.decompress(compressed_bytes)
    assert raw[:4] == b"WTRB"
    version, track_count = struct.unpack_from("<BH", raw, 4)
    assert version == 1
    offset = 7
    tracks = {}
    for _ in range(track_count):
        (key_len,) = struct.unpack_from("<H", raw, offset)
        offset += 2
        file_key = raw[offset : offset + key_len].decode("utf-8")
        offset += key_len
        flags, point_count = struct.unpack_from("<BI", raw, offset)
        offset += 5
        has_timestamps = bool(flags & 1)
        pts = []
        if point_count > 0:
            cur_lat, cur_lon = struct.unpack_from("<ii", raw, offset)
            offset += 8
            pts.append((cur_lat * 1e-7, cur_lon * 1e-7))
            for _ in range(1, point_count):
                dlat, offset = decode_signed_varint(raw, offset)
                dlon, offset = decode_signed_varint(raw, offset)
                cur_lat += dlat
                cur_lon += dlon
                pts.append((cur_lat * 1e-7, cur_lon * 1e-7))
        ts = None
        if has_timestamps and point_count > 0:
            (cur_ts_ms,) = struct.unpack_from("<d", raw, offset)
            offset += 8
            cur_ts_ms = round(cur_ts_ms)
            ts = [cur_ts_ms * 1e-3]
            for _ in range(1, point_count):
                dts, offset = decode_signed_varint(raw, offset)
                cur_ts_ms += dts
                ts.append(cur_ts_ms * 1e-3)
        tracks[file_key] = {"points": pts, "timestamps": ts, "has_timestamps": has_timestamps}
    assert offset == len(raw)
    return tracks


class TrackBundleTests(unittest.TestCase):
    def test_wtrb_round_trip_preserves_coordinates_and_timestamps_within_bounds(self):
        # Verify WTRB v1 encoding round-trips timed and untimed GPX tracks
        # within 5e-8 deg (<= 6 mm) and 1 ms timestamp precision across varied deltas.
        cases = [
            (
                "timed_subsecond.gpx",
                [
                    (47.5651923, -122.1970007, "2025-10-19T18:16:10.125Z"),
                    (47.5652408, -122.1970477, "2025-10-19T18:16:11.625Z"),
                    (47.6100000, -122.2500000, "2025-10-19T19:46:11.625Z"),
                    (47.5651923, -122.1970007, "2025-10-19T20:00:00.000Z"),
                ],
                True,
            ),
            (
                "southern_eastern_hemisphere.gpx",
                [
                    (-33.8688197, 151.2092955, "2026-01-01T00:00:00Z"),
                    (-33.8688197, 151.2092955, "2026-01-01T00:00:01Z"),
                    (-33.9000000, 151.2500000, "2026-01-01T01:00:00Z"),
                ],
                True,
            ),
            (
                "untimed.gpx",
                [
                    (47.5655, -122.1921, None),
                    (47.5700, -122.2000, None),
                    (47.5800, -122.2100, None),
                ],
                False,
            ),
        ]
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            specs = []
            for name, points, _ in cases:
                gpx_path = root / name
                parts = []
                for lat, lon, ts in points:
                    time_xml = f"<time>{ts}</time>" if ts is not None else ""
                    parts.append(f'<trkpt lat="{lat}" lon="{lon}">{time_xml}</trkpt>')
                gpx_path.write_text(f'<gpx><trk><trkseg>{"".join(parts)}</trkseg></trk></gpx>', encoding="utf-8")
                specs.append((name, gpx_path))

            bundle_a = update_tracks.encode_track_bundle(specs)
            bundle_b = update_tracks.encode_track_bundle(specs)
            self.assertEqual(bundle_a, bundle_b)  # Deterministic output invariant

            decoded = decode_wtrb(bundle_a)
            self.assertEqual(set(decoded.keys()), {name for name, _, _ in cases})
            for name, points, expected_timed in cases:
                with self.subTest(track=name):
                    entry = decoded[name]
                    self.assertEqual(entry["has_timestamps"], expected_timed)
                    self.assertEqual(len(entry["points"]), len(points))
                    for (exp_lat, exp_lon, exp_ts), (got_lat, got_lon) in zip(points, entry["points"]):
                        self.assertLessEqual(abs(exp_lat - got_lat), 5.01e-8)
                        self.assertLessEqual(abs(exp_lon - got_lon), 5.01e-8)
                    if expected_timed:
                        for (_, _, exp_ts), got_ts in zip(points, entry["timestamps"]):
                            exp_epoch = validate_tracks.parse_iso_datetime(exp_ts).timestamp()
                            self.assertLessEqual(abs(exp_epoch - got_ts), 0.0011)
                    else:
                        self.assertIsNone(entry["timestamps"])

    def test_parse_gpx_file_cache_matches_uncached_parsing(self):
        # Verify cached GPX parsing produces identical coordinates, timestamps, and error lists
        # as uncached parsing across valid and malformed GPX inputs.
        payloads = [
            '<gpx><trk><trkseg><trkpt lat="47.5" lon="-122.2"><time>2026-01-01T10:00:00Z</time></trkpt><trkpt lat="47.6" lon="-122.3"><time>2026-01-01T10:05:00Z</time></trkpt></trkseg></trk></gpx>',
            '<gpx><trk><trkseg><trkpt lat="999" lon="-122.2"><time>not-a-date</time></trkpt><trkpt lat="47.6" lon="-122.3"></trkpt></trkseg></trk></gpx>',
            '<notgpx></notgpx>',
        ]
        with tempfile.TemporaryDirectory() as directory:
            cache = {}
            for idx, xml in enumerate(payloads):
                with self.subTest(case=idx):
                    path = Path(directory) / f"case_{idx}.gpx"
                    path.write_text(xml, encoding="utf-8")
                    uncached = validate_tracks.parse_gpx_file(path, cache=None)
                    cached_first = validate_tracks.parse_gpx_file(path, cache=cache)
                    cached_second = validate_tracks.parse_gpx_file(path, cache=cache)
                    self.assertEqual(cached_first, uncached)
                    self.assertEqual(cached_second, uncached)


if __name__ == "__main__":
    unittest.main()
