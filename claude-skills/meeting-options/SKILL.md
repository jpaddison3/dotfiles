---
name: meeting-options
description: Present candidate meeting times to JP as a rendered Google-Calendar-style week view (like typing guests into "Meet with…"), with every guest's events overlaid in their own color and the options marked A/B/C, shown inline in a bb thread (or opened in Preview elsewhere). Use whenever you propose times for a meeting, ask JP to pick a slot, or recommend when to book something with other people.
---
# meeting-options

JP picks times faster from a picture than from a list of slots. Whenever you put meeting options in front of him, render them over the guests' calendars and show him the image. Then give your recommendation in text as usual.

## Steps

1. **Pull calendars.** For JP and each guest, follow the **google-calendar** skill. Run `jp-google work calendar list_events` over the week you're showing with the intended `--timeZone` and each guest's email as `--calendarId`. Use personal for personal requests. Keep the calling account fixed while changing calendars. Colleagues' 80k calendars are usually readable. Check `80k-org-chart` if you aren't sure who someone is.
2. **Pick the options yourself.** Choose 2–4 slots that are free for everyone and sensible in each person's local hours (JP's day starts at 9:30am ET). Mark your pick with `"recommended": true`, and give every option a short `note` saying why it's there or what it costs.
   - **Free means free.** Don't count a slot as open just because the meeting in it looks movable, optional, or overlaps the same people. If an option does sit on top of an existing event, it displaces that event. Say so in the option's `note` (for example "moves Luca 1:1 → Wed 12pm"), and in your text name each displaced meeting, who owns it, and where it would go. Prefer rescheduling over canceling, and treat 1:1s and other people's own blocks as costly to move unless you have evidence otherwise.
3. **Write a spec** to your scratchpad. In bb, that's `$BB_THREAD_STORAGE`, so the PNG lands there too. The full schema is in the docstring of `render.py`. For each person, pass either:
   - `gcal_json`: the path to the JSON result of `list_events` redirected to private scratch. If paginated, combine all pages into one `{"events": [...]}` object first.
   - `events`: a compact list of `{title, start, end, status}`, transcribed from a result that came back inline.

   Times are ISO 8601. A time without an offset is read in `tz`. Status is `accepted` (default), `needsAction`/`tentative` (drawn as an outline), or `free` (drawn as a light tint). Leave out declined events. Use a bare date for all-day events. Set `secondary_tz` when a guest is in another time zone, for example `Europe/London` for Huon, so the second gutter shows their local time.
4. **Render:**
   ```bash
   python3 ~/.claude/skills/meeting-options/render.py <spec.json> --open
   ```
   It prints the PNG's path, then a line saying where the image is.
   - **In bb** (`BB_THREAD_ID` is set), `--open` opens nothing. After step 5, put the image in your reply with a `ui` block, copying the `Image("$BB_THREAD_STORAGE/…")` path `render.py` printed (keep the literal `$BB_THREAD_STORAGE`). If it says the PNG is outside `$BB_THREAD_STORAGE`, render again with `-o "$BB_THREAD_STORAGE/<name>.png"`.
     For example:
     ````
     ```ui
     Card("Huon / JP options", [Image("$BB_THREAD_STORAGE/huon-jp.png", alt: "Week view with options A–C")])
     ```
     ````
   - **Elsewhere**, `--open` opens it in Preview.
5. **Check the PNG yourself** with Read before showing it to JP. Look for clipped or mislabeled options and events at the wrong times.
   - **Check every option for overlap.** For each option, list the events from every person's calendar that intersect it, working from the data rather than the picture. Then confirm in the PNG that each of those events' titles is still readable under the option box and its label. If a label collides with an event title, or titles are truncated past recognition, fix it before showing JP: shorten the event titles in the spec, or put the displaced meetings in the option's `note` so the legend spells them out. Your text should never mention a displaced meeting that the picture hides.
   - **Say where the image is only as `render.py` reported it.** Never claim it's open somewhere the output didn't name.

## Notes

- Your own calendar's event times come back with the calendar's offset (often `+01:00` London). Convert carefully when transcribing, or pass the offset through unchanged.
- Shared meetings appear once per attendee, side by side, the same way Google's Meet-with view shows them.
- Use `"busy_only": true` on a person to hide their titles, for example when the image might be shared.
- Rendering needs Google Chrome at its default path. It runs headless.
- In Codex and in bb, run `render.py` with escalated (unsandboxed) execution from the start. Headless Chrome fails inside their sandboxes.
