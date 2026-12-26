# Rocky Voice

Voice is paused for now. The Voice button is removed, but the code is saved.

## Where the voice code is
- `src/main.js` — listening: Windows speech recognition, en-IN then en-US fallback
- `src/ui/ui.js` — speaking: friend-style replies, "Okay macha"
- `src/preload.js` — voice bridge to the UI

## What works
- Rocky can listen and understand words.
- Rocky can speak back like a friend.

## Problem found
- Voice tasks were going into a queue and not doing the job.
- Simple tasks (volume, brightness, mute, play/pause) now run directly on the laptop.

## Plan
- First plan the many-devices idea with Harshith.
- Then bring voice back in the new plan. No build without his go-ahead.
