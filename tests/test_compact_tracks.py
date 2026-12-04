import sys
import tempfile
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import update_tracks


def gpx(point_xml):
    return (
        '<gpx xmlns="http://www.topografix.com/GPX/1/1"><trk><trkseg>'
        f"{point_xml}</trkseg></trk></gpx>"
    )


def decode(values):
    decoded = []
    total = 0
    for value in values:
        total += value
        decoded.append(total)
    return decoded


class CompactTrackTests(unittest.TestCase):
    def build(self, text):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "racer.gpx"
            path.write_text(text, encoding="utf-8")
            return update_tracks.build_compact_track(path)

    def test_timed_track_round_trips_coordinates_and_millisecond_times(self):
        payload = self.build(
            gpx(
                '<trkpt lat="47.5647090" lon="-122.1953000"><time>2024-10-19T17:00:00Z</time></trkpt>'
                '<trkpt lat="47.56471234567891" lon="-122.19531"><time>2024-10-19T17:00:01.250Z</time></trkpt>'
                '<trkpt lat="47.5648" lon="-122.1954"><time>2024-10-19T10:00:02.999999-07:00</time></trkpt>'
            )
        )

        self.assertEqual(payload["version"], update_tracks.COMPACT_TRACK_VERSION)
        scale = payload["coordinateScale"]
        latitudes = [value / scale for value in decode(payload["lat"])]
        longitudes = [value / scale for value in decode(payload["lon"])]
        for actual, expected in zip(latitudes, [47.564709, 47.56471234567891, 47.5648]):
            self.assertAlmostEqual(actual, expected, delta=0.5 / scale)
        for actual, expected in zip(longitudes, [-122.1953, -122.19531, -122.1954]):
            self.assertAlmostEqual(actual, expected, delta=0.5 / scale)
        self.assertEqual(
            decode(payload["timeMs"]),
            [1729357200000, 1729357201250, 1729357202999],
        )

    def test_untimed_track_has_null_times(self):
        payload = self.build(gpx('<trkpt lat="1" lon="2"/><trkpt lat="1.1" lon="2.1"/>'))

        self.assertIsNone(payload["timeMs"])
        self.assertEqual(len(payload["lat"]), 2)

    def test_unusable_tracks_produce_error_payloads(self):
        cases = {
            "<gpx>": "not valid XML",
            "<kml/>": "GPX root element",
            gpx('<trkpt lat="1" lon="2"/>'): "at least two track points",
            gpx('<trkpt lat="91" lon="2"/><trkpt lat="1" lon="2"/>'): "invalid latitude or longitude",
            gpx(
                '<trkpt lat="1" lon="2"><time>2024-01-01T00:00:00Z</time></trkpt>'
                '<trkpt lat="1" lon="2"/>'
            ): "Only some track points have timestamps",
            gpx(
                '<trkpt lat="1" lon="2"><time>2024-01-01T00:00:01Z</time></trkpt>'
                '<trkpt lat="1" lon="2"><time>2024-01-01T00:00:00Z</time></trkpt>'
            ): "chronological order",
            gpx(
                '<trkpt lat="1" lon="2"><time>2024-01-01T00:00:00Z</time></trkpt>'
                '<trkpt lat="1" lon="2"><time>2024-01-01T00:00:00Z</time></trkpt>'
            ): "positive duration",
        }
        for text, message in cases.items():
            with self.subTest(message=message):
                payload = self.build(text)
                self.assertEqual(set(payload), {"version", "error"})
                self.assertIn(message, payload["error"])


if __name__ == "__main__":
    unittest.main()
