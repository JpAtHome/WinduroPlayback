#!/usr/bin/env python3
"""Generate playback artifacts from by-date event folders."""

import argparse
import json
import re
import shutil
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

from validate_tracks import audit_track_route, read_gpx_points, resolve_track_gpx_path


ROOT = Path(__file__).resolve().parents[1]
BY_DATE_DIR = ROOT / "by-date"
GENERATED_DIR = ROOT / "generated"
BY_RACER_DIR = GENERATED_DIR / "by-racer"
TRACKS_DIR = GENERATED_DIR / "tracks"
CATALOG_PATH = GENERATED_DIR / "catalog.json"
# Keep in sync with COMPACT_TRACK_VERSION in app.js.
COMPACT_TRACK_VERSION = 1
# Coordinates are stored as integers in units of 1e-7 degrees (about 1 cm).
COORDINATE_SCALE = 10_000_000
UNIX_EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
COLORS_PATH = ROOT / "colors.js"
DATE_FOLDER_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")


def load_colors():
    if not COLORS_PATH.is_file():
        print(f"update_tracks failed: missing {COLORS_PATH.name}.", file=sys.stderr)
        sys.exit(1)
    try:
        colors = json.loads(COLORS_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError as error:
        print(f"update_tracks failed: {COLORS_PATH.name} must be a JSON array ({error}).", file=sys.stderr)
        sys.exit(1)
    if not isinstance(colors, list) or not colors:
        print(f"update_tracks failed: {COLORS_PATH.name} must be a non-empty JSON array.", file=sys.stderr)
        sys.exit(1)
    return [str(color).lower() for color in colors]


def format_date_label(folder_name):
    year, month, day = (int(part) for part in folder_name.split("-"))
    return f"{month:02d}-{day:02d}-{year}"


def racer_label(racer_id):
    return racer_id.replace("_", " ")


def track_file_stem(track):
    filename = track.get("file")
    if not isinstance(filename, str):
        return None
    return Path(filename).stem


def load_manifest(path):
    try:
        return json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        print(f"update_tracks failed: cannot read {path}: {error}", file=sys.stderr)
        sys.exit(1)


def collect_events():
    if not BY_DATE_DIR.is_dir():
        print(f"update_tracks failed: missing {BY_DATE_DIR.name}/ directory.", file=sys.stderr)
        sys.exit(1)

    events = []
    for event_dir in BY_DATE_DIR.iterdir():
        if not event_dir.is_dir() or not DATE_FOLDER_PATTERN.fullmatch(event_dir.name):
            continue
        manifest_path = event_dir / "tracks.json"
        if not manifest_path.is_file():
            print(f"update_tracks failed: missing {manifest_path.relative_to(ROOT)}.", file=sys.stderr)
            sys.exit(1)
        manifest = load_manifest(manifest_path)
        tracks = manifest.get("tracks")
        if not isinstance(tracks, list) or not tracks:
            print(
                f"update_tracks failed: {manifest_path.relative_to(ROOT)} must contain a non-empty tracks array.",
                file=sys.stderr,
            )
            sys.exit(1)
        sync_line = manifest.get("syncLine")
        if not isinstance(sync_line, dict):
            print(f"update_tracks failed: {manifest_path.relative_to(ROOT)} must define syncLine.", file=sys.stderr)
            sys.exit(1)
        events.append(
            {
                "id": event_dir.name,
                "label": format_date_label(event_dir.name),
                "dir": event_dir,
                "manifest": manifest,
                "tracks": tracks,
            }
        )

    if not events:
        print(f"update_tracks failed: no dated folders found in {BY_DATE_DIR.name}/.", file=sys.stderr)
        sys.exit(1)

    events.sort(key=lambda event: event["id"], reverse=True)
    return events


def build_catalog(events, racer_ids):
    route_audits = {}
    for event in events:
        line = event["manifest"]["syncLine"]
        sync_line = [line.get("start"), line.get("end")]
        for track in event["tracks"]:
            racer_id = track_file_stem(track)
            if not racer_id:
                continue
            route_audits[f'{event["id"]}/{racer_id}'] = audit_track_route(
                track,
                event["dir"] / "tracks.json",
                sync_line,
                f'{event["id"]}/{track.get("name", racer_id)}',
            )
    return {
        "dates": [{"id": event["id"], "label": event["label"]} for event in events],
        "racers": [{"id": racer_id, "label": racer_label(racer_id)} for racer_id in racer_ids],
        "routeAudits": route_audits,
    }


def build_by_racer_manifests(events, colors):
    racer_entries = {}
    racer_sync_lines = {}

    for event in events:
        for track in event["tracks"]:
            racer_id = track_file_stem(track)
            if not racer_id:
                continue
            source_file = event["dir"] / track.get("file", "")
            if not source_file.is_file():
                print(
                    f"update_tracks failed: {source_file.relative_to(ROOT)} referenced by "
                    f"{event['dir'].name}/tracks.json does not exist.",
                    file=sys.stderr,
                )
                sys.exit(1)

            relative_file = f"../../../by-date/{event['id']}/{track['file']}"
            racer_entries.setdefault(racer_id, []).append(
                {
                    "event_id": event["id"],
                    "event_label": event["label"],
                    "relative_file": relative_file,
                    "track": track,
                }
            )
            racer_sync_lines.setdefault(racer_id, event["manifest"]["syncLine"])

    manifests = {}
    for racer_id, entries in racer_entries.items():
        entries.sort(key=lambda entry: entry["event_id"], reverse=True)
        manifest_tracks = []
        used_colors = set()
        color_index = 0

        for entry in entries:
            while color_index < len(colors) and colors[color_index] in used_colors:
                color_index += 1
            if color_index >= len(colors):
                print(
                    f"update_tracks failed: not enough unique colors in colors.js for {racer_id}.",
                    file=sys.stderr,
                )
                sys.exit(1)

            source_track = entry["track"]
            color = colors[color_index].lower()
            used_colors.add(color)
            color_index += 1

            manifest_track = {
                "name": entry["event_label"],
                "discipline": source_track.get("discipline"),
                "file": entry["relative_file"],
                "color": color,
            }
            for optional_key in (
                "gear",
                "secondaryColor",
                "startTime",
                "startAtFirstRecordedPoint",
                "finishAtLastRecordedPoint",
                "timing",
                "finished",
                "completionTime",
                "stopTime",
            ):
                if optional_key in source_track:
                    manifest_track[optional_key] = source_track[optional_key]
            manifest_tracks.append(manifest_track)

        manifests[racer_id] = {
            "syncLine": racer_sync_lines[racer_id],
            "tracks": manifest_tracks,
            "entries": entries,
        }

    return manifests


def delta_encode(values):
    encoded = []
    previous = 0
    for value in values:
        encoded.append(value - previous)
        previous = value
    return encoded


def build_compact_track(gpx_path):
    """Encode a GPX file as delta-encoded integer arrays for app.js.

    Unusable files produce an error payload so playback can report the problem for that track.
    """
    try:
        points, point_times = read_gpx_points(gpx_path)
    except ValueError as error:
        return {"version": COMPACT_TRACK_VERSION, "error": str(error)}

    timed_count = sum(point_time is not None for point_time in point_times)
    time_ms = None
    if timed_count:
        if timed_count != len(point_times):
            return {
                "version": COMPACT_TRACK_VERSION,
                "error": (
                    "Only some track points have timestamps. Export a complete timed GPX "
                    "or use a file with no timestamps."
                ),
            }
        time_ms = [(point_time - UNIX_EPOCH) // timedelta(milliseconds=1) for point_time in point_times]
        if any(later < earlier for earlier, later in zip(time_ms, time_ms[1:])):
            return {"version": COMPACT_TRACK_VERSION, "error": "Track timestamps must be in chronological order."}
        if time_ms[-1] <= time_ms[0]:
            return {"version": COMPACT_TRACK_VERSION, "error": "Track timestamps must span a positive duration."}

    return {
        "version": COMPACT_TRACK_VERSION,
        "coordinateScale": COORDINATE_SCALE,
        "lat": delta_encode([round(latitude * COORDINATE_SCALE) for latitude, _ in points]),
        "lon": delta_encode([round(longitude * COORDINATE_SCALE) for _, longitude in points]),
        "timeMs": delta_encode(time_ms) if time_ms is not None else None,
    }


def build_compact_tracks(events):
    """Map each referenced GPX file to its compact payload, keyed by path relative to TRACKS_DIR."""
    compact_tracks = {}
    for event in events:
        manifest_path = event["dir"] / "tracks.json"
        for track in event["tracks"]:
            gpx_path = resolve_track_gpx_path(track.get("file"), manifest_path)
            if gpx_path is None or not gpx_path.is_file():
                continue
            relative_path = Path(gpx_path.parent.name) / f"{gpx_path.stem}.json"
            if relative_path not in compact_tracks:
                compact_tracks[relative_path] = build_compact_track(gpx_path)
    return compact_tracks


def compact_track_text(payload):
    return json.dumps(payload, separators=(",", ":")) + "\n"


def write_compact_tracks(compact_tracks):
    if TRACKS_DIR.exists():
        shutil.rmtree(TRACKS_DIR)
    for relative_path, payload in compact_tracks.items():
        path = TRACKS_DIR / relative_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(compact_track_text(payload), encoding="utf-8")


def write_catalog(catalog):
    CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CATALOG_PATH.write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf-8")


def write_by_racer(manifests):
    if BY_RACER_DIR.exists():
        shutil.rmtree(BY_RACER_DIR)
    BY_RACER_DIR.mkdir(parents=True)

    for racer_id, payload in sorted(manifests.items(), key=lambda item: item[0].casefold()):
        racer_dir = BY_RACER_DIR / racer_id
        racer_dir.mkdir(parents=True)
        manifest_path = racer_dir / "tracks.json"
        manifest_path.write_text(
            json.dumps({"syncLine": payload["syncLine"], "tracks": payload["tracks"]}, indent=2) + "\n",
            encoding="utf-8",
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit with status 1 if generated/catalog.json, generated/by-racer, or generated/tracks output is out of date.",
    )
    parser.add_argument(
        "--check-catalog-only",
        action="store_true",
        help="With --check, only verify generated/catalog.json (skip by-racer and compact track output).",
    )
    args = parser.parse_args()

    colors = load_colors()
    events = collect_events()
    racer_ids = sorted(
        {
            track_file_stem(track)
            for event in events
            for track in event["tracks"]
            if track_file_stem(track)
        },
        key=str.casefold,
    )
    catalog = build_catalog(events, racer_ids)
    manifests = build_by_racer_manifests(events, colors)
    compact_tracks = build_compact_tracks(events)

    if args.check:
        stale = False
        if not CATALOG_PATH.is_file():
            print("update_tracks check failed: generated/catalog.json is missing; run scripts/update_tracks.py.", file=sys.stderr)
            stale = True
        else:
            existing = load_manifest(CATALOG_PATH)
            if existing != catalog:
                print(
                    "update_tracks check failed: generated/catalog.json is stale; run scripts/update_tracks.py.",
                    file=sys.stderr,
                )
                stale = True

        if args.check_catalog_only:
            if stale:
                sys.exit(1)
            print(f"generated/catalog.json is up to date for {len(events)} events and {len(racer_ids)} racers.")
            return 0

        for racer_id, payload in manifests.items():
            racer_dir = BY_RACER_DIR / racer_id
            manifest_path = racer_dir / "tracks.json"
            expected = {"syncLine": payload["syncLine"], "tracks": payload["tracks"]}
            if not manifest_path.is_file():
                print(
                    f"update_tracks check failed: missing {manifest_path.relative_to(ROOT)}; run scripts/update_tracks.py.",
                    file=sys.stderr,
                )
                stale = True
                continue
            if load_manifest(manifest_path) != expected:
                print(
                    f"update_tracks check failed: {manifest_path.relative_to(ROOT)} is stale; run scripts/update_tracks.py.",
                    file=sys.stderr,
                )
                stale = True
            for track in payload["tracks"]:
                gpx_path = (racer_dir / track["file"]).resolve()
                if not gpx_path.is_file():
                    print(
                        f"update_tracks check failed: missing {gpx_path.relative_to(ROOT)}; run scripts/update_tracks.py.",
                        file=sys.stderr,
                    )
                    stale = True

        if BY_RACER_DIR.is_dir():
            expected_ids = set(manifests)
            on_disk = {path.name for path in BY_RACER_DIR.iterdir() if path.is_dir()}
            extra = on_disk - expected_ids
            if extra:
                print(
                    f"update_tracks check failed: unexpected by-racer folders: {', '.join(sorted(extra))}.",
                    file=sys.stderr,
                )
                stale = True

        for relative_path, payload in compact_tracks.items():
            path = TRACKS_DIR / relative_path
            if not path.is_file() or path.read_text(encoding="utf-8") != compact_track_text(payload):
                print(
                    f"update_tracks check failed: {path.relative_to(ROOT)} is missing or stale; "
                    "run scripts/update_tracks.py.",
                    file=sys.stderr,
                )
                stale = True
        if TRACKS_DIR.is_dir():
            extra = {
                path.relative_to(TRACKS_DIR) for path in TRACKS_DIR.rglob("*.json")
            } - set(compact_tracks)
            if extra:
                print(
                    "update_tracks check failed: unexpected compact track files: "
                    f"{', '.join(sorted(str(path) for path in extra))}.",
                    file=sys.stderr,
                )
                stale = True

        if stale:
            sys.exit(1)
        print(
            f"Catalog, by-racer, and compact track output are up to date for {len(events)} events "
            f"and {len(racer_ids)} racers.",
        )
        return 0

    write_catalog(catalog)
    write_by_racer(manifests)
    write_compact_tracks(compact_tracks)
    print(
        f"Wrote generated/catalog.json, {len(racer_ids)} generated/by-racer folders, and "
        f"{len(compact_tracks)} generated/tracks files for {len(events)} events.",
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())