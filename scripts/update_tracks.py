#!/usr/bin/env python3
"""Generate playback artifacts from by-date event folders."""

import argparse
import gzip
import json
import re
import shutil
import struct
import sys
from pathlib import Path

from validate_tracks import audit_track_route, parse_gpx_file


ROOT = Path(__file__).resolve().parents[1]
BY_DATE_DIR = ROOT / "by-date"
GENERATED_DIR = ROOT / "generated"
GENERATED_BY_DATE_DIR = GENERATED_DIR / "by-date"
BY_RACER_DIR = GENERATED_DIR / "by-racer"
CATALOG_PATH = GENERATED_DIR / "catalog.json"
COLORS_PATH = ROOT / "colors.js"
DATE_FOLDER_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
BUNDLE_MAGIC = b"WTRB"
BUNDLE_VERSION = 1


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


def encode_signed_varint(buf, value):
    unsigned = (value << 1) if value >= 0 else ((-value) << 1) - 1
    while unsigned >= 0x80:
        buf.append((unsigned & 0x7F) | 0x80)
        unsigned >>= 7
    buf.append(unsigned)


def encode_track_bundle(track_specs, gpx_cache=None):
    """Encode a list of (file_key, gpx_path) pairs into a deterministic gzipped WTRB v1 bundle."""
    encoded_tracks = []
    for file_key, gpx_path in track_specs:
        parsed = parse_gpx_file(gpx_path.resolve(), cache=gpx_cache)
        if parsed.get("parse_error") is not None or parsed.get("bad_root"):
            continue
        points = parsed["points"]
        timestamps = parsed["timestamps"]
        if len(points) < 2 or parsed["has_invalid_coord"] or parsed["has_invalid_time"]:
            continue
        timed_count = sum(value is not None for value in timestamps)
        if timed_count not in (0, len(points)):
            continue
        has_timestamps = timed_count == len(points)
        if has_timestamps:
            if any(later < earlier for earlier, later in zip(timestamps, timestamps[1:])):
                continue
            if timestamps[-1] <= timestamps[0]:
                continue
        encoded_tracks.append((file_key, points, timestamps if has_timestamps else None))

    payload = bytearray()
    payload.extend(BUNDLE_MAGIC)
    payload.extend(struct.pack("<BH", BUNDLE_VERSION, len(encoded_tracks)))

    for file_key, points, timestamps in encoded_tracks:
        key_bytes = file_key.encode("utf-8")
        has_timestamps = timestamps is not None
        payload.extend(struct.pack("<H", len(key_bytes)))
        payload.extend(key_bytes)
        payload.extend(struct.pack("<BI", 1 if has_timestamps else 0, len(points)))

        prev_lat = round(points[0][0] * 1e7)
        prev_lon = round(points[0][1] * 1e7)
        payload.extend(struct.pack("<ii", prev_lat, prev_lon))
        for lat, lon in points[1:]:
            cur_lat = round(lat * 1e7)
            cur_lon = round(lon * 1e7)
            encode_signed_varint(payload, cur_lat - prev_lat)
            encode_signed_varint(payload, cur_lon - prev_lon)
            prev_lat = cur_lat
            prev_lon = cur_lon

        if has_timestamps:
            prev_ts = round(timestamps[0] * 1000)
            payload.extend(struct.pack("<d", float(prev_ts)))
            for ts in timestamps[1:]:
                cur_ts = round(ts * 1000)
                encode_signed_varint(payload, cur_ts - prev_ts)
                prev_ts = cur_ts

    return gzip.compress(bytes(payload), compresslevel=6, mtime=0)


def build_catalog(events, racer_ids, gpx_cache=None):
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
                gpx_cache=gpx_cache,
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


def write_catalog(catalog):
    CATALOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    CATALOG_PATH.write_text(json.dumps(catalog, indent=2) + "\n", encoding="utf-8")


def write_by_date_bundles(events, gpx_cache=None):
    if GENERATED_BY_DATE_DIR.exists():
        shutil.rmtree(GENERATED_BY_DATE_DIR)
    GENERATED_BY_DATE_DIR.mkdir(parents=True)

    for event in events:
        event_out_dir = GENERATED_BY_DATE_DIR / event["id"]
        event_out_dir.mkdir(parents=True)
        specs = [
            (track["file"], event["dir"] / track["file"])
            for track in event["tracks"]
            if isinstance(track.get("file"), str)
        ]
        (event_out_dir / "tracks.wtrb").write_bytes(encode_track_bundle(specs, gpx_cache=gpx_cache))


def write_by_racer(manifests, gpx_cache=None):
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
        specs = [
            (entry["relative_file"], BY_DATE_DIR / entry["event_id"] / entry["track"]["file"])
            for entry in payload["entries"]
        ]
        (racer_dir / "tracks.wtrb").write_bytes(encode_track_bundle(specs, gpx_cache=gpx_cache))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Exit with status 1 if generated/catalog.json, bundles, or generated/by-racer output is out of date.",
    )
    parser.add_argument(
        "--check-catalog-only",
        action="store_true",
        help="With --check, only verify generated/catalog.json (skip by-racer output).",
    )
    args = parser.parse_args()

    gpx_cache = {}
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
    catalog = build_catalog(events, racer_ids, gpx_cache=gpx_cache)
    manifests = build_by_racer_manifests(events, colors)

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

        for event in events:
            bundle_path = GENERATED_BY_DATE_DIR / event["id"] / "tracks.wtrb"
            specs = [
                (track["file"], event["dir"] / track["file"])
                for track in event["tracks"]
                if isinstance(track.get("file"), str)
            ]
            expected_bundle = encode_track_bundle(specs, gpx_cache=gpx_cache)
            if not bundle_path.is_file() or bundle_path.read_bytes() != expected_bundle:
                print(
                    f"update_tracks check failed: {bundle_path.relative_to(ROOT)} is missing or stale; run scripts/update_tracks.py.",
                    file=sys.stderr,
                )
                stale = True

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
            bundle_path = racer_dir / "tracks.wtrb"
            specs = [
                (entry["relative_file"], BY_DATE_DIR / entry["event_id"] / entry["track"]["file"])
                for entry in payload["entries"]
            ]
            expected_bundle = encode_track_bundle(specs, gpx_cache=gpx_cache)
            if not bundle_path.is_file() or bundle_path.read_bytes() != expected_bundle:
                print(
                    f"update_tracks check failed: {bundle_path.relative_to(ROOT)} is missing or stale; run scripts/update_tracks.py.",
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

        if GENERATED_BY_DATE_DIR.is_dir():
            expected_dates = {event["id"] for event in events}
            on_disk_dates = {path.name for path in GENERATED_BY_DATE_DIR.iterdir() if path.is_dir()}
            extra_dates = on_disk_dates - expected_dates
            if extra_dates:
                print(
                    f"update_tracks check failed: unexpected generated/by-date folders: {', '.join(sorted(extra_dates))}.",
                    file=sys.stderr,
                )
                stale = True

        if stale:
            sys.exit(1)
        print(
            f"Catalog, track bundles, and by-racer output are up to date for {len(events)} events and {len(racer_ids)} racers.",
        )
        return 0

    write_catalog(catalog)
    write_by_date_bundles(events, gpx_cache=gpx_cache)
    write_by_racer(manifests, gpx_cache=gpx_cache)
    print(
        f"Wrote generated/catalog.json, {len(events)} event bundles, and {len(racer_ids)} generated/by-racer folders.",
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())