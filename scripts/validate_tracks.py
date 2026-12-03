import json
import math
import os
import re
import subprocess
import sys
import xml.etree.ElementTree as ET
from datetime import datetime
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
BY_DATE_DIR = ROOT / "by-date"
GENERATED_DIR = ROOT / "generated"
BY_RACER_DIR = GENERATED_DIR / "by-racer"
CATALOG_PATH = GENERATED_DIR / "catalog.json"
COLOR_PATTERN = re.compile(r"^#[0-9a-fA-F]{6}$")
DISCIPLINES = {"Windsurf", "Windfoil", "Wingfoil", "Parawing", "Formula"}
EARTH_RADIUS_METERS = 6_371_000
MIN_FINISH_AFTER_START_SECONDS = 30 * 60
DATE_FOLDER_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}$")
BY_RACER_GPX_PATTERN = re.compile(
    r"^\.\./\.\./\.\./by-date/(\d{4}-\d{2}-\d{2})/([^/\\]+\.gpx)$",
    re.IGNORECASE,
)


def is_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def parse_iso_datetime(value):
    if not isinstance(value, str) or not value.strip():
        return None
    try:
        parsed = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None and parsed.utcoffset() is not None else None


def local_name(tag):
    return tag.rsplit("}", 1)[-1]


def point_coordinate(point, key):
    try:
        value = float(point.attrib[key])
    except (KeyError, TypeError, ValueError):
        return None
    return value if math.isfinite(value) else None


def distance_meters(first, second):
    radians = math.pi / 180
    latitude_delta = (second[0] - first[0]) * radians
    longitude_delta = (second[1] - first[1]) * radians
    haversine = (
        math.sin(latitude_delta / 2) ** 2
        + math.cos(first[0] * radians)
        * math.cos(second[0] * radians)
        * math.sin(longitude_delta / 2) ** 2
    )
    return EARTH_RADIUS_METERS * 2 * math.atan2(math.sqrt(haversine), math.sqrt(1 - haversine))


def project_to_line(point, origin, latitude_scale):
    return (
        (point[1] - origin[1]) * latitude_scale,
        (point[0] - origin[0]) * 111_132,
    )


def cross_product(first, second):
    return first[0] * second[1] - first[1] * second[0]


def find_crossings(points, timestamps, sync_line):
    if len(points) < 2 or len(points) != len(timestamps):
        return []

    origin = (
        (sync_line[0][0] + sync_line[1][0]) / 2,
        (sync_line[0][1] + sync_line[1][1]) / 2,
    )
    latitude_scale = 111_320 * math.cos(math.radians(origin[0]))
    line_start = project_to_line(sync_line[0], origin, latitude_scale)
    line_end = project_to_line(sync_line[1], origin, latitude_scale)
    line_vector = (line_end[0] - line_start[0], line_end[1] - line_start[1])
    line_length_squared = line_vector[0] ** 2 + line_vector[1] ** 2
    projected_points = [project_to_line(point, origin, latitude_scale) for point in points]
    side_values = [
        cross_product(
            line_vector,
            (point[0] - line_start[0], point[1] - line_start[1]),
        )
        for point in projected_points
    ]
    crossings = []

    def append_crossing(point, crossing_time):
        offset = (point[0] - line_start[0], point[1] - line_start[1])
        line_fraction = (offset[0] * line_vector[0] + offset[1] * line_vector[1]) / line_length_squared
        if not -1e-8 <= line_fraction <= 1 + 1e-8:
            return
        if not crossings or abs(crossings[-1] - crossing_time) > 0.001:
            crossings.append(crossing_time)

    for index in range(len(points) - 1):
        first_side = side_values[index]
        second_side = side_values[index + 1]
        if first_side * second_side >= 0:
            continue
        fraction = first_side / (first_side - second_side)
        point = (
            projected_points[index][0]
            + (projected_points[index + 1][0] - projected_points[index][0]) * fraction,
            projected_points[index][1]
            + (projected_points[index + 1][1] - projected_points[index][1]) * fraction,
        )
        crossing_time = timestamps[index] + (timestamps[index + 1] - timestamps[index]) * fraction
        append_crossing(point, crossing_time)

    for index in range(1, len(points) - 1):
        if abs(side_values[index]) > 1e-8:
            continue
        previous_side = next((value for value in reversed(side_values[:index]) if abs(value) > 1e-8), None)
        next_side = next((value for value in side_values[index + 1 :] if abs(value) > 1e-8), None)
        if previous_side is None or next_side is None or previous_side * next_side >= 0:
            continue
        append_crossing(projected_points[index], timestamps[index])

    crossings.sort()
    return [
        crossing
        for index, crossing in enumerate(crossings)
        if index == 0 or crossing - crossings[index - 1] > 0.001
    ]


def load_route_data(track, manifest_path):
    path = resolve_track_gpx_path(track.get("file"), manifest_path)
    if path is None or not path.is_file():
        return None
    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError):
        return None
    if local_name(root.tag) != "gpx":
        return None

    point_elements = [element for element in root.iter() if local_name(element.tag) == "trkpt"]
    if len(point_elements) < 2:
        return None
    points = []
    point_times = []
    for element in point_elements:
        latitude = point_coordinate(element, "lat")
        longitude = point_coordinate(element, "lon")
        if (
            latitude is None
            or longitude is None
            or not -90 <= latitude <= 90
            or not -180 <= longitude <= 180
        ):
            return None
        points.append((latitude, longitude))
        time_element = next((child for child in element if local_name(child.tag) == "time"), None)
        parsed_time = parse_iso_datetime(time_element.text if time_element is not None else None)
        point_times.append(parsed_time.timestamp() if parsed_time else None)

    timed_count = sum(value is not None for value in point_times)
    if timed_count == len(points):
        if any(later < earlier for earlier, later in zip(point_times, point_times[1:])):
            return None
        return points, point_times
    if timed_count:
        return None

    timing = track.get("timing")
    if not isinstance(timing, dict):
        return None
    start = parse_iso_datetime(timing.get("start"))
    duration = timing.get("durationSeconds")
    if start is None or not is_number(duration) or duration <= 0:
        return None
    distances = [0.0]
    for first, second in zip(points, points[1:]):
        distances.append(distances[-1] + distance_meters(first, second))
    total_distance = distances[-1]
    timestamps = [
        start.timestamp()
        + duration * (distance / total_distance if total_distance else index / (len(distances) - 1))
        for index, distance in enumerate(distances)
    ]
    return points, timestamps


def audit_crossings(track, crossings, label, first_recorded_time=None, last_recorded_time=None):
    errors = []
    recommendations = []
    check_issues = {"start": [], "stop": [], "completionTime": []}
    crossings = sorted(crossings)
    start_override = parse_iso_datetime(track.get("startTime"))
    start_at_first_point = track.get("startAtFirstRecordedPoint") is True
    finish_at_last_point = track.get("finishAtLastRecordedPoint") is True
    stop_time_value = track.get("stopTime")
    stop_time_override = parse_iso_datetime(stop_time_value)

    def add_issue(message, *checks):
        errors.append(message)
        for check in checks:
            check_issues[check].append(message)

    def result(
        status,
        start_time=None,
        finish_time=None,
        duration=None,
        start_source=None,
        completion_source=None,
    ):
        is_dnf = track.get("finished", True) is False

        def check_status(name, resolved, applicable=True):
            if check_issues[name]:
                return "needs-review"
            if not applicable:
                return "not-applicable"
            if resolved:
                return "passed"
            return "blocked" if start_time is None and name != "start" else "missing"

        return {
            "label": label,
            "status": status,
            "startEpochSeconds": start_time,
            "finishEpochSeconds": finish_time,
            "startSource": start_source,
            "completionSource": completion_source,
            "errors": errors,
            "recommendations": recommendations,
            "checks": {
                "start": {
                    "status": check_status("start", start_time is not None),
                    "source": start_source,
                    "timeEpochSeconds": start_time,
                    "issues": check_issues["start"],
                },
                "stop": {
                    "status": check_status(
                        "stop",
                        finish_time is not None,
                        applicable=not is_dnf,
                    ),
                    "source": completion_source,
                    "timeEpochSeconds": finish_time,
                    "issues": check_issues["stop"],
                },
                "completionTime": {
                    "status": check_status(
                        "completionTime",
                        duration is not None,
                        applicable=not is_dnf,
                    ),
                    "source": completion_source,
                    "issues": check_issues["completionTime"],
                },
            },
        }

    if start_override and start_at_first_point:
        add_issue(
            f"{label}: startTime cannot be combined with startAtFirstRecordedPoint.",
            "start",
        )
        return result("unverified")
    if finish_at_last_point and track.get("completionTime") is not None:
        add_issue(
            f"{label}: finishAtLastRecordedPoint cannot be combined with completionTime.",
            "stop",
            "completionTime",
        )
        return result("unverified")
    if finish_at_last_point and track.get("finished", True) is False:
        add_issue(
            f"{label}: finishAtLastRecordedPoint cannot be used when finished is false.",
            "stop",
        )
        return result("unverified")
    if stop_time_value is not None and track.get("completionTime") is not None:
        add_issue(
            f"{label}: stopTime cannot be combined with completionTime.",
            "stop",
            "completionTime",
        )
        return result("unverified")
    if stop_time_value is not None and finish_at_last_point:
        add_issue(
            f"{label}: stopTime cannot be combined with finishAtLastRecordedPoint.",
            "stop",
        )
        return result("unverified")
    if stop_time_value is not None and track.get("finished", True) is False:
        add_issue(
            f"{label}: stopTime cannot be used when finished is false.",
            "stop",
        )
        return result("unverified")
    if stop_time_value is not None and stop_time_override is None:
        add_issue(
            f"{label}: stopTime must be an ISO 8601 date-time with a timezone.",
            "stop",
        )
        return result("unverified")

    if track.get("finished", True) is False:
        if start_override:
            start_time = start_override.timestamp()
            start_source = "manual-start-time"
        elif start_at_first_point and first_recorded_time is not None:
            start_time = first_recorded_time
            start_source = "first-recorded-point"
        elif crossings:
            start_time = crossings[0]
            start_source = "verified-crossing"
        else:
            start_time = None
            start_source = None
        if start_time is None:
            add_issue(
                f"{label}: no start-line crossing, startTime override, or first-point start declaration.",
                "start",
            )
            recommendations.append(
                f'{label}: add "startAtFirstRecordedPoint": true if the first sample is the race start, or '
                '"startTime": "<intended ISO 8601 timestamp>".'
            )
        elif start_source == "verified-crossing" and not start_override and any(
            0 < value - start_time < MIN_FINISH_AFTER_START_SECONDS for value in crossings
        ):
            add_issue(
                f"{label}: ambiguous start: multiple crossings occur before the minimum start/finish separation.",
                "start",
            )
            recommendations.append(
                f'{label}: add "startTime": "<intended ISO 8601 timestamp>" to resolve the false start.'
            )
        return result("DNF", start_time=start_time, start_source=start_source)

    start_time = start_override.timestamp() if start_override else None
    start_source = "manual-start-time" if start_override else None
    finish_time = None
    if start_at_first_point:
        start_time = first_recorded_time
        start_source = "first-recorded-point" if start_time is not None else None
        if start_time is None:
            add_issue(f"{label}: first recorded point has no usable timestamp.", "start")
            recommendations.append(
                f'{label}: provide GPX point timestamps or timing metadata before using "startAtFirstRecordedPoint".'
            )
        later_crossings = [
            value for value in crossings
            if start_time is not None and value - start_time > MIN_FINISH_AFTER_START_SECONDS
        ]
    elif start_override:
        later_crossings = [
            value for value in crossings
            if value - start_time > MIN_FINISH_AFTER_START_SECONDS
        ]
    elif len(crossings) == 1:
        start_time = crossings[0]
        start_source = "verified-crossing"
        later_crossings = []
    else:
        gaps = [
            (finish - start, start, finish)
            for start, finish in zip(crossings, crossings[1:])
            if finish - start > MIN_FINISH_AFTER_START_SECONDS
        ]
        if gaps:
            longest_gap = max(gap[0] for gap in gaps)
            longest_pairs = [gap for gap in gaps if gap[0] == longest_gap]
            if len(longest_pairs) == 1:
                _, start_time, finish_time = longest_pairs[0]
                start_source = "verified-crossing"
            else:
                add_issue(f"{label}: multiple equally long crossing gaps could be the race.", "start")
                recommendations.append(
                    f'{label}: add "startTime": "<intended ISO 8601 timestamp>" to identify the race start.'
                )
        elif crossings:
            add_issue(
                f"{label}: no pair of start-line crossings is separated by more than 30 minutes.",
                "start",
            )
            recommendations.append(
                f'{label}: add "startTime": "<intended ISO 8601 timestamp>" to identify the race start.'
            )
        else:
            add_issue(
                f"{label}: no start-line crossing, startTime override, or first-point start declaration.",
                "start",
            )
            recommendations.append(
                f'{label}: add "startAtFirstRecordedPoint": true if the first sample is the race start, or '
                '"startTime": "<intended ISO 8601 timestamp>".'
            )
        later_crossings = []

    if stop_time_override is not None:
        stop_epoch_seconds = stop_time_override.timestamp()
        if start_time is None:
            return result("unverified", start_time=start_time, start_source=start_source)
        if stop_epoch_seconds <= start_time:
            add_issue(f"{label}: stopTime must be after the audited race start.", "stop")
            return result("unverified", start_time=start_time, start_source=start_source)
        return result(
            "finished",
            start_time=start_time,
            finish_time=stop_epoch_seconds,
            duration=stop_epoch_seconds - start_time,
            start_source=start_source,
            completion_source="manual-stop-time",
        )

    completion_time = track.get("completionTime")
    if completion_time is not None:
        if not is_number(completion_time) or completion_time <= 0:
            add_issue(f"{label}: completionTime must be a positive number of seconds.", "completionTime")
            return result("unverified", start_time=start_time, start_source=start_source)
        if start_time is None:
            return result("unverified", start_time=start_time, start_source=start_source)
        return result(
            "finished",
            start_time=start_time,
            finish_time=start_time + completion_time,
            duration=completion_time,
            start_source=start_source,
            completion_source="self-reported",
        )

    if start_time is None:
        return result("unverified", start_source=start_source)

    if finish_at_last_point:
        if last_recorded_time is None or last_recorded_time <= start_time:
            add_issue(
                f"{label}: last recorded point must have a timestamp after the race start.",
                "stop",
                "completionTime",
            )
            return result("unverified", start_time=start_time, start_source=start_source)
        if last_recorded_time - start_time <= MIN_FINISH_AFTER_START_SECONDS:
            add_issue(
                f"{label}: last recorded point is less than 30 minutes after the selected start; verify the start before accepting this finish.",
                "start",
                "stop",
                "completionTime",
            )
            recommendations.append(
                f'{label}: verify the race start; use "startAtFirstRecordedPoint": true or an intended "startTime" if appropriate.'
            )
            return result("unverified", start_time=start_time, start_source=start_source)
        return result(
            "finished",
            start_time=start_time,
            finish_time=last_recorded_time,
            duration=last_recorded_time - start_time,
            start_source=start_source,
            completion_source="last-recorded-point",
        )

    if not later_crossings:
        if finish_time is None:
            add_issue(
                f"{label}: no finish-line crossing or explicit result.",
                "stop",
                "completionTime",
            )
            recommendations.append(
                f'{label}: add "finishAtLastRecordedPoint": true if the last sample is the race end, '
                '"completionTime": <positive seconds> or "stopTime": "<ISO 8601 date-time with timezone>" '
                "for a self-reported finish, or \"finished\": false for a DNF."
            )
            return result("unverified", start_time=start_time, start_source=start_source)
    if len(later_crossings) > 1:
        add_issue(
            f"{label}: multiple possible finish crossings.",
            "stop",
            "completionTime",
        )
        recommendations.append(
            f'{label}: add "completionTime": <positive seconds> or '
            '"stopTime": "<ISO 8601 date-time with timezone>" to record the official result.'
        )
        return result("unverified", start_time=start_time, start_source=start_source)

    if later_crossings:
        finish_time = later_crossings[0]
        return result(
            "finished",
            start_time=start_time,
            finish_time=finish_time,
            duration=finish_time - start_time,
            start_source=start_source,
            completion_source="verified-crossing",
        )
    return result(
        "finished",
        start_time=start_time,
        finish_time=finish_time,
        duration=finish_time - start_time,
        start_source=start_source,
        completion_source="verified-crossing",
    )


def unavailable_route_audit(label, message):
    unavailable_check = {
        "status": "blocked",
        "source": None,
        "issues": [message],
    }
    return {
        "label": label,
        "status": "unverified",
        "startEpochSeconds": None,
        "finishEpochSeconds": None,
        "startSource": None,
        "completionSource": None,
        "errors": [message],
        "recommendations": [],
        "checks": {
            "start": {**unavailable_check, "timeEpochSeconds": None},
            "stop": {**unavailable_check, "timeEpochSeconds": None},
            "completionTime": unavailable_check,
        },
    }


def audit_track_route(track, manifest_path, sync_line, label):
    if (
        not isinstance(sync_line, (list, tuple))
        or len(sync_line) != 2
        or any(
            not isinstance(point, (list, tuple))
            or len(point) != 2
            or not all(is_number(coordinate) for coordinate in point)
            or not -90 <= point[0] <= 90
            or not -180 <= point[1] <= 180
            for point in sync_line
        )
        or distance_meters(sync_line[0], sync_line[1]) < 1
    ):
        return unavailable_route_audit(
            label,
            f"{label}: route could not be audited because the syncLine is invalid.",
        )
    route = load_route_data(track, manifest_path)
    if route is None:
        return unavailable_route_audit(
            label,
            f"{label}: route could not be audited; check its GPX coordinates and timestamps.",
        )
    crossings = find_crossings(route[0], route[1], sync_line)
    result = audit_crossings(track, crossings, label, route[1][0], route[1][-1])
    if result["status"] == "finished" and result["completionSource"] is None:
        result["completionSource"] = (
            "self-reported" if track.get("completionTime") is not None else "verified-crossing"
        )
    return result


def format_route_audit_issue(report, issue):
    checks = report.get("checks", {})
    summary = "; ".join(
        f"{label}: {checks.get(key, {}).get('status', 'unavailable')}"
        for key, label in (
            ("start", "Start"),
            ("stop", "Stop"),
            ("completionTime", "Completion time"),
        )
    )
    return f"{report.get('label', 'Route')} [{summary}]: {issue}"


def resolve_track_gpx_path(filename, manifest_path):
    if not isinstance(filename, str) or not filename.lower().endswith(".gpx"):
        return None
    if "\\" in filename or filename.startswith("/"):
        return None
    normalized = filename.replace("\\", "/")
    if ".." in normalized and not normalized.startswith("../../../by-date/"):
        return None
    if "/" not in normalized:
        path = (manifest_path.parent / normalized).resolve()
        if path.parent != manifest_path.parent.resolve():
            return None
        return path

    if not BY_RACER_GPX_PATTERN.fullmatch(normalized):
        return None
    path = (manifest_path.parent / normalized).resolve()
    try:
        path.relative_to(BY_DATE_DIR.resolve())
    except ValueError:
        return None
    return path


def validate_track_file(track, label, timing, has_timing_metadata, manifest_path, errors):
    filename = track.get("file")
    path = resolve_track_gpx_path(filename, manifest_path)
    if path is None:
        errors.append(
            f"{label}: file must be a GPX filename in the manifest folder or ../../../by-date/YYYY-MM-DD/name.gpx.",
        )
        return
    if not path.is_file():
        errors.append(f"{label}: {filename} does not exist.")
        return

    try:
        root = ET.parse(path).getroot()
    except (OSError, ET.ParseError) as error:
        errors.append(f"{label}: {filename} is not valid XML ({error}).")
        return

    if local_name(root.tag) != "gpx":
        errors.append(f"{label}: {filename} must have a GPX root element.")
        return

    points = [element for element in root.iter() if local_name(element.tag) == "trkpt"]
    if len(points) < 2:
        errors.append(f"{label}: {filename} must contain at least two track points.")
        return

    timestamps = []
    for index, point in enumerate(points, start=1):
        latitude = point_coordinate(point, "lat")
        longitude = point_coordinate(point, "lon")
        if latitude is None or not -90 <= latitude <= 90:
            errors.append(f"{label}: {filename} point {index} has an invalid latitude.")
        if longitude is None or not -180 <= longitude <= 180:
            errors.append(f"{label}: {filename} point {index} has an invalid longitude.")

        time_element = next((child for child in point if local_name(child.tag) == "time"), None)
        if time_element is None:
            timestamps.append(None)
            continue
        timestamp = parse_iso_datetime(time_element.text)
        if timestamp is None:
            errors.append(f"{label}: {filename} point {index} has an invalid or timezone-free timestamp.")
            timestamps.append(None)
        else:
            timestamps.append(timestamp)

    timed_count = sum(timestamp is not None for timestamp in timestamps)
    if timed_count not in (0, len(points)):
        errors.append(f"{label}: {filename} must have timestamps on every point or none.")
    elif timed_count == len(points):
        if timing is not None:
            errors.append(f"{label}: timing is only for tracks without point timestamps.")
        if any(later < earlier for earlier, later in zip(timestamps, timestamps[1:])):
            errors.append(f"{label}: {filename} timestamps must be chronological.")
        if timestamps[-1] <= timestamps[0]:
            errors.append(f"{label}: {filename} timestamps must span a positive duration.")
    elif timed_count == 0:
        if not has_timing_metadata:
            errors.append(f"{label}: {filename} has no point timestamps and needs timing.start and timing.durationSeconds.")


def validate_manifest(manifest_path, strict=True, strict_files=None, audit_reports=None):
    errors = []
    label_prefix = str(manifest_path.relative_to(ROOT))
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        return [f"{label_prefix}: cannot read manifest ({error})."]

    entries = manifest.get("tracks") if isinstance(manifest, dict) else None
    if not isinstance(entries, list) or not entries:
        errors.append(f"{label_prefix}: manifest must contain a non-empty tracks array.")
        return errors

    sync_line = manifest.get("syncLine")
    parsed_sync_line = None
    if not isinstance(sync_line, dict):
        errors.append(f"{label_prefix}: syncLine must define start and end points.")
    else:
        endpoints = []
        for endpoint in ("start", "end"):
            value = sync_line.get(endpoint)
            if (
                not isinstance(value, list)
                or len(value) != 2
                or not all(is_number(coordinate) for coordinate in value)
                or not -90 <= value[0] <= 90
                or not -180 <= value[1] <= 180
            ):
                errors.append(f"{label_prefix}: syncLine.{endpoint} must be [latitude, longitude] within valid bounds.")
                endpoints.append(None)
            else:
                endpoints.append((value[0], value[1]))
        if all(endpoint is not None for endpoint in endpoints):
            if distance_meters(*endpoints) < 1:
                errors.append(f"{label_prefix}: syncLine endpoints must be at least one meter apart.")
            else:
                parsed_sync_line = endpoints

    names = set()
    filenames = set()
    colors = set()
    for index, track in enumerate(entries, start=1):
        track_error_count = len(errors)
        if not isinstance(track, dict):
            errors.append(f"{label_prefix}: track {index} must be an object.")
            continue

        name = track.get("name")
        if not isinstance(name, str) or not name.strip():
            track_label = f"{label_prefix} track {index}"
            errors.append(f"{track_label}: name must be a non-empty string.")
        else:
            track_label = f"{label_prefix} {name.strip()}"
            name_key = track_label.casefold()
            if name_key in names:
                errors.append(f"{track_label}: participant names must be unique.")
            names.add(name_key)

        discipline = track.get("discipline")
        if not isinstance(discipline, str) or discipline not in DISCIPLINES:
            errors.append(
                f"{track_label}: discipline is required and must be Windsurf, Windfoil, Wingfoil, Parawing, or Formula if you are super special.",
            )

        filename = track.get("file")
        if isinstance(filename, str):
            file_key = filename.casefold()
            if file_key in filenames:
                errors.append(f"{track_label}: GPX filenames must be unique.")
            filenames.add(file_key)

        color = track.get("color")
        if not isinstance(color, str) or not COLOR_PATTERN.fullmatch(color):
            errors.append(f"{track_label}: color is required and must be a six-digit hex value such as #59d5ff.")
        else:
            color_key = color.lower()
            if color_key in colors:
                errors.append(f"{track_label}: primary colors must be unique.")
            colors.add(color_key)

        secondary_color = track.get("secondaryColor")
        if secondary_color is not None:
            if not isinstance(secondary_color, str) or not COLOR_PATTERN.fullmatch(secondary_color):
                errors.append(f"{track_label}: secondaryColor must be a six-digit hex value.")
            elif isinstance(color, str) and secondary_color.lower() == color.lower():
                errors.append(f"{track_label}: color and secondaryColor must be different.")

        gear = track.get("gear")
        if gear is not None and (not isinstance(gear, str) or not gear.strip()):
            errors.append(f"{track_label}: gear must be a non-empty string when provided.")

        if "finished" in track and not isinstance(track["finished"], bool):
            errors.append(f"{track_label}: finished must be a boolean when provided.")
        for boundary_flag in ("startAtFirstRecordedPoint", "finishAtLastRecordedPoint"):
            if boundary_flag in track and not isinstance(track[boundary_flag], bool):
                errors.append(f"{track_label}: {boundary_flag} must be a boolean when provided.")
        stop_time = track.get("stopTime")
        if stop_time is not None and parse_iso_datetime(stop_time) is None:
            errors.append(f"{track_label}: stopTime must be an ISO 8601 date-time with a timezone.")
        if track.get("startAtFirstRecordedPoint") is True and track.get("startTime") is not None:
            errors.append(f"{track_label}: startAtFirstRecordedPoint cannot be combined with startTime.")
        if track.get("finishAtLastRecordedPoint") is True and track.get("completionTime") is not None:
            errors.append(f"{track_label}: finishAtLastRecordedPoint cannot be combined with completionTime.")
        if track.get("finishAtLastRecordedPoint") is True and track.get("finished") is False:
            errors.append(f"{track_label}: finishAtLastRecordedPoint cannot be used when finished is false.")
        if stop_time is not None and track.get("completionTime") is not None:
            errors.append(f"{track_label}: stopTime cannot be combined with completionTime.")
        if stop_time is not None and track.get("finishAtLastRecordedPoint") is True:
            errors.append(f"{track_label}: stopTime cannot be combined with finishAtLastRecordedPoint.")
        if stop_time is not None and track.get("finished") is False:
            errors.append(f"{track_label}: stopTime cannot be used when finished is false.")
        completion_time = track.get("completionTime")
        if completion_time is not None and (
            not is_number(completion_time) or completion_time <= 0
        ):
            errors.append(f"{track_label}: completionTime must be a positive number of seconds.")
        if completion_time is not None and track.get("finished") is False:
            errors.append(f"{track_label}: completionTime cannot be set when finished is false.")

        if track.get("syncTime") is not None:
            errors.append(f"{track_label}: syncTime is no longer supported; use top-level startTime.")
        if "syncAtStart" in track:
            errors.append(f"{track_label}: syncAtStart is no longer supported; use top-level startTime.")
        if track.get("durationSeconds") is not None:
            errors.append(f"{track_label}: durationSeconds must be provided inside timing.")

        start_time = None
        if track.get("startTime") is not None:
            start_time = parse_iso_datetime(track["startTime"])
            if start_time is None:
                errors.append(f"{track_label}: startTime must be an ISO 8601 date-time with a timezone.")

        timing = track.get("timing")
        has_timing_metadata = False
        if timing is not None:
            if not isinstance(timing, dict):
                errors.append(f"{track_label}: timing must be an object.")
                timing = None
            else:
                has_timing_start = timing.get("start") is not None
                has_timing_duration = timing.get("durationSeconds") is not None
                if not has_timing_start or not has_timing_duration:
                    errors.append(f"{track_label}: timing must contain both startTime and durationSeconds.")
                else:
                    has_timing_metadata = True
                if has_timing_start and parse_iso_datetime(timing.get("start")) is None:
                    errors.append(f"{track_label}: timing.start must be an ISO 8601 date-time with a timezone.")
                if has_timing_duration and (
                    not is_number(timing.get("durationSeconds")) or timing["durationSeconds"] <= 0
                ):
                    errors.append(f"{track_label}: timing.durationSeconds must be a positive number.")

        if len(errors) == track_error_count:
            validate_track_file(track, track_label, timing, has_timing_metadata, manifest_path, errors)

        if parsed_sync_line is not None:
            route_audit = audit_track_route(track, manifest_path, parsed_sync_line, track_label)
            if audit_reports is not None:
                audit_reports.append(route_audit)
            if strict and (strict_files is None or track.get("file") in strict_files):
                errors.extend(
                    format_route_audit_issue(route_audit, issue)
                    for issue in route_audit["errors"]
                )

    return errors


def validate_catalog():
    errors = []
    if not CATALOG_PATH.is_file():
        return ["generated/catalog.json is missing; run scripts/update_tracks.py."]
    try:
        catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        return [f"generated/catalog.json cannot be read ({error})."]

    dates = catalog.get("dates")
    racers = catalog.get("racers")
    if not isinstance(dates, list) or not dates:
        errors.append("generated/catalog.json must contain a non-empty dates array.")
    if not isinstance(racers, list):
        errors.append("generated/catalog.json must contain a racers array.")

    expected_dates = sorted(
        [
            path.name
            for path in BY_DATE_DIR.iterdir()
            if path.is_dir() and DATE_FOLDER_PATTERN.fullmatch(path.name) and (path / "tracks.json").is_file()
        ],
        reverse=True,
    )
    catalog_dates = [entry.get("id") for entry in dates if isinstance(entry, dict)] if isinstance(dates, list) else []
    if catalog_dates != expected_dates:
        errors.append("generated/catalog.json dates are stale; run scripts/update_tracks.py.")

    return errors


def changed_route_files(base_ref):
    if not base_ref:
        raise ValueError("--changed-only requires GITHUB_BASE_REF or --base-ref.")
    base = f"origin/{base_ref}"
    diff = subprocess.run(
        ["git", "diff", "--name-only", f"{base}...HEAD"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    )
    changed = {}
    date_path = re.compile(r"^by-date/(\d{4}-\d{2}-\d{2})/(.+)$")
    for changed_path in diff.stdout.splitlines():
        match = date_path.fullmatch(changed_path.replace("\\", "/"))
        if not match:
            continue
        event_id, filename = match.groups()
        if filename.lower().endswith(".gpx"):
            changed.setdefault(event_id, set()).add(filename)
            continue
        if filename != "tracks.json":
            continue

        manifest_path = BY_DATE_DIR / event_id / "tracks.json"
        try:
            current = json.loads(manifest_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            continue
        if not isinstance(current, dict):
            continue
        previous_result = subprocess.run(
            ["git", "show", f"{base}:{changed_path}"],
            cwd=ROOT,
            capture_output=True,
            text=True,
        )
        try:
            previous = json.loads(previous_result.stdout) if previous_result.returncode == 0 else {}
        except json.JSONDecodeError:
            previous = {}
        if not isinstance(previous, dict):
            previous = {}
        previous_entries = previous.get("tracks")
        current_entries = current.get("tracks")
        if not isinstance(previous_entries, list):
            previous_entries = []
        if not isinstance(current_entries, list):
            current_entries = []
        old_tracks = {
            track.get("file"): track
            for track in previous_entries
            if isinstance(track, dict) and isinstance(track.get("file"), str)
        }
        new_tracks = {
            track.get("file"): track
            for track in current_entries
            if isinstance(track, dict) and isinstance(track.get("file"), str)
        }
        if previous.get("syncLine") != current.get("syncLine"):
            changed.setdefault(event_id, set()).update(new_tracks)
        else:
            changed.setdefault(event_id, set()).update(
                filename
                for filename in old_tracks.keys() | new_tracks.keys()
                if old_tracks.get(filename) != new_tracks.get(filename)
            )
    return changed


def validate(by_date_only=False, strict=True, changed_only=False, base_ref=None):
    strict_targets = changed_route_files(base_ref or os.environ.get("GITHUB_BASE_REF")) if changed_only else None
    errors = []
    audit_reports = []
    errors.extend(validate_catalog())

    for event_dir in sorted(BY_DATE_DIR.iterdir()):
        if not event_dir.is_dir() or not DATE_FOLDER_PATTERN.fullmatch(event_dir.name):
            continue
        manifest_path = event_dir / "tracks.json"
        if manifest_path.is_file():
            errors.extend(
                validate_manifest(
                    manifest_path,
                    strict=strict,
                    strict_files=strict_targets.get(event_dir.name, set()) if changed_only else None,
                    audit_reports=audit_reports,
                )
            )

    if not by_date_only and BY_RACER_DIR.is_dir():
        for racer_dir in sorted(BY_RACER_DIR.iterdir()):
            if not racer_dir.is_dir():
                continue
            manifest_path = racer_dir / "tracks.json"
            if manifest_path.is_file():
                errors.extend(validate_manifest(manifest_path, strict=False))

    if not strict:
        audit_issue_count = sum(len(report["errors"]) for report in audit_reports)
        if audit_issue_count:
            print(f"Route audit found {audit_issue_count} issue(s):")
            for report in audit_reports:
                for issue in report["errors"]:
                    print(f"- {format_route_audit_issue(report, issue)}")
                for recommendation in report["recommendations"]:
                    print(f"  Recommendation: {recommendation}")

    if errors:
        print("Track-data validation failed:")
        for error in errors:
            print(f"- {error}")
        return 1

    manifest_count = sum(1 for _ in BY_DATE_DIR.glob("*/tracks.json"))
    racer_count = 0 if by_date_only else sum(1 for _ in BY_RACER_DIR.glob("*/tracks.json")) if BY_RACER_DIR.is_dir() else 0
    if by_date_only:
        print(
            f"Validated catalog, {manifest_count} event manifests, sync lines, colors, and GPX data.",
        )
    else:
        print(
            f"Validated catalog, {manifest_count} event manifests, {racer_count} racer manifests, "
            "sync lines, colors, and GPX data.",
        )
    return 0


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser(description="Validate track manifests and GPX files.")
    parser.add_argument(
        "--by-date-only",
        action="store_true",
        help="Validate only by-date event folders (skip by-racer manifests).",
    )
    strict_group = parser.add_mutually_exclusive_group()
    strict_group.add_argument(
        "--strict",
        dest="strict",
        action="store_true",
        help="Fail when route timing cannot be resolved from crossings or explicit declarations (default).",
    )
    strict_group.add_argument(
        "--non-strict",
        dest="strict",
        action="store_false",
        help="Report route audit issues without failing on them.",
    )
    parser.set_defaults(strict=True)
    parser.add_argument(
        "--changed-only",
        action="store_true",
        help="In strict mode, audit only routes changed relative to the pull request base branch.",
    )
    parser.add_argument("--base-ref", help="Pull request base branch name used with --changed-only.")
    args = parser.parse_args()
    if args.changed_only and not args.strict:
        parser.error("--changed-only requires --strict.")
    sys.exit(
        validate(
            by_date_only=args.by_date_only,
            strict=args.strict,
            changed_only=args.changed_only,
            base_ref=args.base_ref,
        )
    )