import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch


SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))

import update_tracks
import validate_tracks


SYNC_LINE = [[0.0, -0.01], [0.0, 0.01]]


def write_gpx(path, points):
    point_xml = "".join(
        f'<trkpt lat="{latitude}" lon="{longitude}"><time>{timestamp}</time></trkpt>'
        for latitude, longitude, timestamp in points
    )
    path.write_text(
        f'<gpx><trk><trkseg>{point_xml}</trkseg></trk></gpx>',
        encoding="utf-8",
    )


class RouteAuditTests(unittest.TestCase):
    def test_pacific_standard_time_date_conversion_uses_fixed_utc_offset(self):
        before_midnight = validate_tracks.parse_iso_datetime("2023-09-04T07:59:59Z").timestamp()
        after_midnight = validate_tracks.parse_iso_datetime("2023-09-04T08:00:00Z").timestamp()

        self.assertEqual(validate_tracks.pacific_date_from_epoch(before_midnight).isoformat(), "2023-09-03")
        self.assertEqual(validate_tracks.pacific_date_from_epoch(after_midnight).isoformat(), "2023-09-04")

    def test_manifest_rejects_audited_start_on_a_different_pacific_date(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            event_dir = root / "by-date" / "2023-09-04"
            event_dir.mkdir(parents=True)
            write_gpx(
                event_dir / "racer.gpx",
                [
                    (0.001, 0, "2023-09-04T06:55:00Z"),
                    (0.002, 0, "2023-09-04T07:30:00Z"),
                ],
            )
            manifest_path = event_dir / "tracks.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [
                            {
                                "name": "Racer",
                                "file": "racer.gpx",
                                "discipline": "Windsurf",
                                "color": "#59d5ff",
                                "startAtFirstRecordedPoint": True,
                                "finishAtLastRecordedPoint": True,
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            with patch.object(validate_tracks, "ROOT", root):
                strict_errors = validate_tracks.validate_manifest(manifest_path)
                audit_reports = []
                non_strict_errors = validate_tracks.validate_manifest(
                    manifest_path,
                    strict=False,
                    audit_reports=audit_reports,
                )

        self.assertTrue(any("audited start falls on 2023-09-03" in error for error in strict_errors))
        self.assertEqual(non_strict_errors, [])
        self.assertTrue(any("audited start falls on 2023-09-03" in issue for issue in audit_reports[0]["errors"]))

    def test_find_crossings_interpolates_time(self):
        crossings = validate_tracks.find_crossings(
            [(-0.001, 0), (0.001, 0)],
            [0, 100],
            SYNC_LINE,
        )

        self.assertEqual(crossings, [50.0])

    def test_line_touch_without_crossing_is_not_counted(self):
        touch = validate_tracks.find_crossings(
            [(-0.001, 0), (0, 0), (-0.001, 0)],
            [0, 100, 200],
            SYNC_LINE,
        )
        crossing = validate_tracks.find_crossings(
            [(-0.001, 0), (0, 0), (0.001, 0)],
            [0, 100, 200],
            SYNC_LINE,
        )

        self.assertEqual(touch, [])
        self.assertEqual(crossing, [100.0])

    def test_longest_crossing_gap_identifies_the_race(self):
        track = {"finished": True}
        inferred = validate_tracks.audit_crossings(track, [0, 500, 3600], "racer")
        longest = validate_tracks.audit_crossings(
            track,
            [0, 4000, 8000, 16000],
            "racer",
        )
        clean = validate_tracks.audit_crossings(track, [0, 3600], "racer")
        resolved = validate_tracks.audit_crossings(
            {"finished": True, "startTime": "1970-01-01T00:00:00Z"},
            [0, 500, 3600],
            "racer",
        )

        self.assertEqual(inferred["status"], "finished")
        self.assertEqual(inferred["startEpochSeconds"], 500)
        self.assertEqual(inferred["finishEpochSeconds"], 3600)
        self.assertEqual(inferred["finishEpochSeconds"] - inferred["startEpochSeconds"], 3100)
        self.assertEqual(longest["startEpochSeconds"], 8000)
        self.assertEqual(longest["finishEpochSeconds"], 16000)
        self.assertEqual(longest["finishEpochSeconds"] - longest["startEpochSeconds"], 8000)
        self.assertEqual(clean["status"], "finished")
        self.assertEqual(clean["finishEpochSeconds"] - clean["startEpochSeconds"], 3600)
        self.assertEqual(clean["errors"], [])
        self.assertEqual(resolved["status"], "finished")
        self.assertEqual(resolved["finishEpochSeconds"] - resolved["startEpochSeconds"], 3600)
        self.assertEqual(resolved["errors"], [])

    def test_equal_or_too_short_gaps_need_a_manual_start(self):
        tied = validate_tracks.audit_crossings({"finished": True}, [0, 3600, 7200], "racer")
        short = validate_tracks.audit_crossings({"finished": True}, [0, 1800], "racer")
        self_reported = validate_tracks.audit_crossings(
            {"completionTime": 5400},
            [0, 3600, 7200],
            "racer",
        )

        self.assertEqual(tied["status"], "unverified")
        self.assertIn("equally long crossing gaps", tied["errors"][0])
        self.assertIn('"startTime"', tied["recommendations"][0])
        self.assertEqual(short["status"], "unverified")
        self.assertIn("more than 30 minutes", short["errors"][0])
        self.assertEqual(self_reported["status"], "unverified")
        self.assertIsNone(self_reported["startEpochSeconds"])

    def test_explicit_completion_time_and_dnf_are_authoritative(self):
        completed = validate_tracks.audit_crossings(
            {"completionTime": 5400},
            [100],
            "racer",
        )
        dnf = validate_tracks.audit_crossings({"finished": False}, [], "racer")

        self.assertEqual(completed["status"], "finished")
        self.assertEqual(completed["finishEpochSeconds"] - completed["startEpochSeconds"], 5400)
        self.assertEqual(dnf["status"], "DNF")
        self.assertTrue(dnf["errors"])
        self.assertEqual(dnf["checks"]["stop"]["status"], "not-applicable")
        self.assertEqual(dnf["checks"]["completionTime"]["status"], "not-applicable")

    def test_dnf_with_ambiguous_crossings_reports_the_start_check(self):
        ambiguous = validate_tracks.audit_crossings(
            {"finished": False},
            [0, 26, 41],
            "racer",
        )
        resolved = validate_tracks.audit_crossings(
            {"finished": False, "startTime": "1970-01-01T00:00:00Z"},
            [0, 26, 41],
            "racer",
        )

        self.assertEqual(ambiguous["status"], "DNF")
        self.assertEqual(ambiguous["checks"]["start"]["status"], "needs-review")
        self.assertEqual(ambiguous["checks"]["stop"]["status"], "not-applicable")
        self.assertEqual(ambiguous["checks"]["completionTime"]["status"], "not-applicable")
        self.assertIn("ambiguous start", ambiguous["checks"]["start"]["issues"][0])
        diagnostic = validate_tracks.format_route_audit_issue(
            ambiguous,
            ambiguous["errors"][0],
        )
        self.assertIn(
            "[Start: needs-review; Stop: not-applicable; Completion time: not-applicable]",
            diagnostic,
        )
        self.assertEqual(resolved["status"], "DNF")
        self.assertEqual(resolved["checks"]["start"]["status"], "passed")
        self.assertEqual(resolved["checks"]["start"]["source"], "manual-start-time")
        self.assertEqual(resolved["errors"], [])

    def test_duration_requires_a_start_crossing_or_manual_start_time(self):
        missing_start = validate_tracks.audit_crossings(
            {"completionTime": 5400},
            [],
            "racer",
        )
        manual_start = validate_tracks.audit_crossings(
            {"completionTime": 5400, "startTime": "1970-01-01T00:00:00Z"},
            [],
            "racer",
        )

        self.assertEqual(missing_start["status"], "unverified")
        self.assertIn("no start-line crossing", missing_start["errors"][0])
        self.assertEqual(manual_start["status"], "finished")
        self.assertEqual(manual_start["finishEpochSeconds"] - manual_start["startEpochSeconds"], 5400)
        self.assertEqual(manual_start["errors"], [])

    def test_stop_time_override_requires_a_resolved_start_and_follows_it(self):
        missing_start = validate_tracks.audit_crossings(
            {"stopTime": "1970-01-01T04:15:06Z"},
            [],
            "racer",
        )
        completed = validate_tracks.audit_crossings(
            {
                "startTime": "1970-01-01T00:00:00Z",
                "stopTime": "1970-01-01T04:15:06Z",
            },
            [],
            "racer",
        )
        before_start = validate_tracks.audit_crossings(
            {
                "startTime": "1970-01-01T04:15:06Z",
                "stopTime": "1970-01-01T00:00:00Z",
            },
            [],
            "racer",
        )

        self.assertEqual(missing_start["status"], "unverified")
        self.assertIn("no start-line crossing", missing_start["errors"][0])
        self.assertEqual(completed["status"], "finished")
        self.assertEqual(completed["finishEpochSeconds"] - completed["startEpochSeconds"], 15306)
        self.assertEqual(completed["completionSource"], "manual-stop-time")
        self.assertEqual(before_start["status"], "unverified")
        self.assertIn("stopTime must be after", before_start["errors"][0])

    def test_recorded_boundary_declarations_resolve_missing_crossings(self):
        complete = validate_tracks.audit_crossings(
            {
                "startAtFirstRecordedPoint": True,
                "finishAtLastRecordedPoint": True,
            },
            [],
            "racer",
            100,
            3700,
        )
        dnf = validate_tracks.audit_crossings(
            {"finished": False, "startAtFirstRecordedPoint": True},
            [],
            "racer",
            100,
            3700,
        )
        crossed_finish = validate_tracks.audit_crossings(
            {"startAtFirstRecordedPoint": True},
            [2000],
            "racer",
            100,
            2500,
        )

        self.assertEqual(complete["status"], "finished")
        self.assertEqual(complete["startSource"], "first-recorded-point")
        self.assertEqual(complete["completionSource"], "last-recorded-point")
        self.assertEqual(complete["finishEpochSeconds"] - complete["startEpochSeconds"], 3600)
        self.assertEqual(complete["errors"], [])
        self.assertEqual(dnf["status"], "DNF")
        self.assertEqual(dnf["startEpochSeconds"], 100)
        self.assertEqual(dnf["errors"], [])
        self.assertEqual(crossed_finish["finishEpochSeconds"], 2000)
        self.assertEqual(crossed_finish["completionSource"], "verified-crossing")

    def test_missing_and_multiple_finish_crossings_recommend_completion_override(self):
        missing = validate_tracks.audit_crossings({"finished": True}, [0], "racer")
        multiple = validate_tracks.audit_crossings({"finished": True}, [0, 3600, 7200], "racer")

        self.assertIn("no finish-line crossing", missing["errors"][0])
        self.assertIn('"finishAtLastRecordedPoint"', missing["recommendations"][0])
        self.assertIn('"completionTime"', missing["recommendations"][0])
        self.assertIn("equally long crossing gaps", multiple["errors"][0])
        self.assertIn('"startTime"', multiple["recommendations"][0])

    def test_last_recorded_finish_must_be_more_than_30_minutes_after_start(self):
        too_short = validate_tracks.audit_crossings(
            {
                "startAtFirstRecordedPoint": True,
                "finishAtLastRecordedPoint": True,
            },
            [],
            "racer",
            100,
            1899,
        )
        valid = validate_tracks.audit_crossings(
            {
                "startAtFirstRecordedPoint": True,
                "finishAtLastRecordedPoint": True,
            },
            [],
            "racer",
            100,
            1901,
        )

        self.assertEqual(too_short["status"], "unverified")
        self.assertIn("less than 30 minutes", too_short["errors"][0])
        self.assertEqual(too_short["checks"]["start"]["status"], "needs-review")
        self.assertEqual(too_short["checks"]["stop"]["status"], "needs-review")
        self.assertEqual(too_short["checks"]["completionTime"]["status"], "needs-review")
        self.assertIn('"startAtFirstRecordedPoint"', too_short["recommendations"][0])
        self.assertEqual(valid["status"], "finished")
        self.assertEqual(valid["completionSource"], "last-recorded-point")
        self.assertEqual(valid["errors"], [])

    def test_manifest_accepts_recorded_boundary_declarations(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            event_dir = root / "by-date" / "2024-01-01"
            event_dir.mkdir(parents=True)
            write_gpx(
                event_dir / "racer.gpx",
                [
                    (0.001, 0, "2024-01-01T10:00:00Z"),
                    (0.002, 0, "2024-01-01T11:00:00Z"),
                ],
            )
            manifest_path = event_dir / "tracks.json"
            track = {
                "name": "Racer",
                "file": "racer.gpx",
                "discipline": "Windsurf",
                "color": "#59d5ff",
                "startAtFirstRecordedPoint": True,
                "finishAtLastRecordedPoint": True,
            }
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )

            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)

            self.assertEqual(errors, [])
            audit = validate_tracks.audit_track_route(track, manifest_path, SYNC_LINE, "Racer")
            self.assertEqual(audit["status"], "finished")
            self.assertEqual(audit["startSource"], "first-recorded-point")
            self.assertEqual(audit["completionSource"], "last-recorded-point")
            self.assertEqual(audit["finishEpochSeconds"] - audit["startEpochSeconds"], 3600)

            track["startTime"] = "2024-01-01T10:00:00Z"
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)
            self.assertTrue(any("cannot be combined with startTime" in error for error in errors))

            track.pop("startTime")
            track["completionTime"] = 3600
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)
            self.assertTrue(any("cannot be combined with completionTime" in error for error in errors))

            track.pop("completionTime")
            track.pop("finishAtLastRecordedPoint")
            track["stopTime"] = "2024-01-01T11:15:00Z"
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)
            self.assertEqual(errors, [])
            audit = validate_tracks.audit_track_route(track, manifest_path, SYNC_LINE, "Racer")
            self.assertEqual(audit["status"], "finished")
            self.assertEqual(audit["completionSource"], "manual-stop-time")
            self.assertEqual(audit["finishEpochSeconds"] - audit["startEpochSeconds"], 4500)

            track["completionTime"] = 3600
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)
            self.assertTrue(any("stopTime cannot be combined with completionTime" in error for error in errors))

            track.pop("completionTime")
            track["finished"] = False
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)
            self.assertTrue(any("stopTime cannot be used when finished is false" in error for error in errors))

            track.pop("finished")
            track["stopTime"] = "11:15"
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [track],
                    }
                ),
                encoding="utf-8",
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)
            self.assertTrue(any("stopTime must be an ISO 8601" in error for error in errors))

    def test_manifest_accepts_manual_start_before_recording(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            event_dir = root / "by-date" / "2024-01-01"
            event_dir.mkdir(parents=True)
            write_gpx(
                event_dir / "racer.gpx",
                [
                    (0.001, 0, "2024-01-01T10:00:00Z"),
                    (0.002, 0, "2024-01-01T11:00:00Z"),
                ],
            )
            manifest_path = event_dir / "tracks.json"
            manifest_path.write_text(
                json.dumps(
                    {
                        "syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]},
                        "tracks": [
                            {
                                "name": "Racer",
                                "file": "racer.gpx",
                                "discipline": "Windsurf",
                                "color": "#59d5ff",
                                "startTime": "2024-01-01T09:59:00Z",
                            }
                        ],
                    }
                ),
                encoding="utf-8",
            )

            with patch.object(validate_tracks, "ROOT", root):
                strict_errors = validate_tracks.validate_manifest(manifest_path)

            self.assertTrue(any("no finish-line crossing" in error for error in strict_errors))

            write_gpx(
                event_dir / "racer.gpx",
                [
                    (-0.001, 0, "2024-01-01T10:00:00Z"),
                    (0.001, 0, "2024-01-01T11:00:00Z"),
                ],
            )
            with patch.object(validate_tracks, "ROOT", root):
                errors = validate_tracks.validate_manifest(manifest_path)

        self.assertEqual(errors, [])

    def test_generated_racer_manifest_resolves_tracks_from_artifact_directory(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            route_path = root / "by-date" / "2024-01-01" / "racer.gpx"
            route_path.parent.mkdir(parents=True)
            route_path.write_text("<gpx />", encoding="utf-8")
            manifest_path = root / "generated" / "by-racer" / "Racer" / "tracks.json"
            manifest_path.parent.mkdir(parents=True)

            with patch.object(validate_tracks, "BY_DATE_DIR", root / "by-date"):
                resolved = validate_tracks.resolve_track_gpx_path(
                    "../../../by-date/2024-01-01/racer.gpx",
                    manifest_path,
                )

        self.assertEqual(resolved, route_path.resolve())

    def test_generated_catalog_contains_route_audit_completion(self):
        with tempfile.TemporaryDirectory() as directory:
            event_dir = Path(directory)
            route_path = event_dir / "Racer.gpx"
            manifest_path = event_dir / "tracks.json"
            write_gpx(
                route_path,
                [
                    (-0.001, 0, "2024-01-01T10:00:00Z"),
                    (0.001, 0, "2024-01-01T10:01:40Z"),
                    (-0.001, 0, "2024-01-01T11:40:00Z"),
                ],
            )
            track = {"name": "Racer", "file": "Racer.gpx"}
            event = {
                "id": "2024-01-01",
                "label": "01-01-2024",
                "dir": event_dir,
                "manifest": {"syncLine": {"start": SYNC_LINE[0], "end": SYNC_LINE[1]}},
                "tracks": [track],
            }

            catalog = update_tracks.build_catalog([event], ["Racer"])

        audit = catalog["routeAudits"]["2024-01-01/Racer"]
        self.assertEqual(audit["status"], "finished")
        self.assertAlmostEqual(audit["finishEpochSeconds"] - audit["startEpochSeconds"], 3000)
        self.assertNotIn("completionDurationSeconds", audit)
        self.assertNotIn("durationSeconds", audit["checks"]["completionTime"])
        self.assertEqual(audit["errors"], [])
        self.assertEqual(
            {
                "date": "2024-01-01",
                "dateLabel": "01-01-2024",
                "racerId": "Racer",
                "name": "Racer",
                "discipline": None,
                "durationSeconds": 3000.0,
            },
            catalog["records"][0],
        )


if __name__ == "__main__":
    unittest.main()
