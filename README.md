# Winduro race playback

[Open the Winduro race viewer](https://jpathome.github.io/WinduroPlayback/).

Explore participant GPX tracks around the island course with synchronized playback, an interactive map, and absolute or relative time.

## Run locally

From the project directory, start Python's static server:

```powershell
python -m http.server 8000
```

Open [http://localhost:8000](http://localhost:8000). Press `Ctrl+C` in the terminal to stop the server.

## Using the viewer

- Choose **Absolute** to follow event clock time or **Relative** to align riders at the sync-line crossing.
- Use **Play**, **Reset**, the race-position slider, and playback-speed control to navigate the race. Pan and zoom the map to inspect the course.
- The map leaderboard starts collapsed. It shows fixed completion-time order in **Absolute** mode and live counterclockwise two-center angle ranking in **Relative** mode, including checked participants; use its top-right button to expand or collapse the list.
- Expand **Advanced settings** to pin names, show full routes, hold position through detected GPS dropouts, or draw and adjust the relative-time sync line.
- Select participants in the list to show or hide their tracks. Use **Show all details** to view gear, start and finish times, and timing information for every participant.

## Track timing and overrides

Tracks with timestamps use their recorded times. For tracks without point timestamps, a `timing` object with `start` and `durationSeconds` estimates positions between recorded points. This timing is approximate and cannot reproduce exact pauses or synchronization.

An offline route audit detects race starts and finishes from line crossings when unambiguous. It uses the unique longest gap between crossings to avoid false starts and finishes. The catalog stores the resolved start and finish times and their audit sources; completion duration is calculated from their difference.

When line crossings do not identify a route's start or finish, use these overrides:

- `startTime`: Establishes a time within the track as the start point. ISO 8601 race-start time with a timezone.
- `startAtFirstRecordedPoint: true`: For tracks that start past the start line use the first GPX point as the start. Do not combine with `startTime`.
- `finishAtLastRecordedPoint: true`: For tracks that finished but did not cross the finish line or ended at the beach use the last GPX point as the finish. Do not combine with 'stopTime'
- `stopTime`: Used to set a specific end time for tracks which did not cross the finish line. ISO 8601 finish time with a timezone. Finish must be after the start.
- `completionTime`: positive, self-reported duration in seconds. Set if the track does not provide an accurate completion time; Ex: GPS paused or stopped recording. If provided, this value is used for record-keeping.
- `finished: false`: mark a DNF; omitted values default to `true`.

Use at most one finish field: `finishAtLastRecordedPoint`, `stopTime`, or `completionTime`. A DNF cannot have a finish field.

## Event data and manifests

Event data lives in `by-date/YYYY-MM-DD/` (`tracks.json` plus one GPX per racer). Generated playback artifacts live under the gitignored `generated/` directory: `catalog.json`, `by-racer/<racer_id>/` manifests that reference GPX files in `by-date/`, and `tracks/YYYY-MM-DD/<racer_id>.json` compact copies of each GPX track. The browser loads the compact copies instead of the GPX files. They hold only delta-encoded coordinates and timestamps, so they are much smaller and are served compressed. GPX files in `by-date/` remain the source of truth; add `?usegpx` to the URL to load them directly instead.

Use the **Event** dropdown to load one race day (`?date=YYYY-MM-DD` in the URL). Use **Racer** to compare the same person across events (`?racer=Racer_Id`). Only one of those parameters is used at a time; with no parameter, the most recent event loads. Run `python scripts/update_tracks.py` after checkout and after adding dated folders to generate `generated/catalog.json`, `generated/by-racer/` manifests, and `generated/tracks/` compact track data. Generated racer manifests assign unique primary colors from `colors.js`.

Each manifest contains participant details, gear, timing estimates, track colors, and the default sync line. Set `color` and optional `secondaryColor` to six-digit hex values in event manifests; secondary colors appear in participant swatches and marker outlines, while routes stay in the primary color.

## Contributing

- Add or update event source files under `by-date/YYYY-MM-DD/`. Do not edit or commit generated files in `generated/`.
- Give each participant a unique `color` in the event manifest; `secondaryColor` is optional.
- Before submitting, run:

  ```powershell
  python scripts/update_tracks.py
  python scripts/validate_tracks.py
  ```

Route validation is strict by default. Use `--non-strict` to inspect route findings without failing on them; manifest and GPX errors still fail validation. Pull requests regenerate artifacts and run strict validation. Deployment regenerates and validates artifacts before publishing.

## Map and data

The map uses [Leaflet 1.9.4](https://leafletjs.com/reference-1.9.4.html) and Esri World Imagery. Imagery attribution is shown on the map; review [Esri's World Imagery terms](https://goto.arcgisonline.com/maps/World_Imagery) and [data attribution guidance](https://www.esri.com/en-us/legal/terms/data-attributions).

This public site includes participant GPX tracks and precise route locations. The participants have approved their publication.

