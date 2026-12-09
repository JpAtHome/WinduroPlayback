import sys
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import update_tracks


def event(date, names):
    return {
        "id": date,
        "label": date,
        "tracks": [
            {"file": f"{name}.gpx", "name": name, "discipline": "Windsurf"}
            for name in names
        ],
    }


def audit(status, start, finish):
    return {
        "status": status,
        "startEpochSeconds": start,
        "finishEpochSeconds": finish,
    }


class HistoricalRecordsTests(unittest.TestCase):
    def test_records_include_finished_audits_and_sort_fastest_then_date_then_name(self):
        events = [
            event("2024-06-02", ["Bob", "Unfinished", "Unverified"]),
            event("2024-06-01", ["Zara", "Alice"]),
            event("2024-06-03", ["Grace"]),
        ]
        route_audits = {
            "2024-06-02/Bob": audit("finished", 100, 160),
            "2024-06-02/Unfinished": audit("dnf", 100, 250),
            "2024-06-01/Zara": audit("finished", 100, 160),
            "2024-06-01/Alice": audit("finished", 100, 160),
            "2024-06-03/Grace": audit("finished", 100, 190),
            "2024-06-02/Unverified": audit("unverified", 100, 160),
        }

        records = update_tracks.build_records(events, route_audits)

        self.assertEqual(
            [
                ("2024-06-02", "Bob", 60),
                ("2024-06-01", "Alice", 60),
                ("2024-06-01", "Zara", 60),
                ("2024-06-03", "Grace", 90),
            ],
            [
                (
                    record["date"],
                    record["name"],
                    record["durationSeconds"],
                )
                for record in records
            ],
        )
        self.assertNotIn("completionSource", records[0])

    def test_finished_audit_with_invalid_timing_is_an_error(self):
        events = [event("2024-06-01", ["Negative", "Missing"])]
        route_audits = {
            "2024-06-01/Negative": audit("finished", 200, 100),
            "2024-06-01/Missing": audit("finished", None, 100),
        }

        with self.assertRaisesRegex(ValueError, "missing valid completion timing"):
            update_tracks.build_records(events, route_audits)


if __name__ == "__main__":
    unittest.main()
