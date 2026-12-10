# Story Engine for SillyTavern

Story Engine keeps a long roleplay consistent. It keeps a per-chat record of who is in the
story and what the in-world date and time are, and it ties every piece of that record to the
message that caused it, so swipes, edits, deletes and branches keep it right automatically.
Before the narrator writes, it adds a few short factual lines to the prompt, under a hard token
cap.

**Version 0.1.0** is the foundation. What you get:

- **The in-world clock.** Your preset has the narrator start each in-scene reply with a HUD
  line. Story Engine reads it (with code, not an AI) and tells the narrator where the clock
  stands before the next reply. Out-of-character replies skip the HUD; the last values carry
  forward.
- **Your character and hand-written NPCs** as structured records, from a short block in your
  persona description and blocks you paste into the panel.
- **A state and log panel** (Extensions drawer > Story Engine): the cast, the HUD, what the
  narrator is being told, and a change log you can undo from. "Copy state + log" copies it all
  for a bug report.

Coming next, as separate modules: a dice roller that rolls characters from a cast file, a
per-turn reading of the story, character cards, scale and space for different body plans,
relationships, and faction timers.

## Requirements

SillyTavern **1.19.0** or later. No API keys; this version makes no AI calls of its own.

## Install

SillyTavern > Extensions (the stacked-blocks icon) > **Install extension**, paste

```
https://github.com/thotweiler/redesigned-train
```

and reload. "Story Engine" appears in the Extensions drawer.

## The HUD line

The first line of each in-scene reply, followed by a blank line:

```
[Mon, Sept 2, 2024 - 8:05 AM | Dorm lobby | Fall, morning | Sunny | 68°F]
```

Five parts separated by `|`: date and time (with ` - ` between them), location, season and
time of day, weather, temperature in °F. If you hide the HUD with a regex script, tick
"Alter Chat Display" or "Alter Outgoing Prompt" on it; a regex that edits the saved reply
hides the HUD from Story Engine too.

## Your character

Add a block anywhere in your persona description (Persona Management):

```
[story-engine]
format: 1
body plan: anthro
height: 5'11"
features: tattoo, left forearm; scar, right eyebrow
[/story-engine]
```

Without a block, your character is simply left out of size math.

## Hand-written NPCs

Paste blocks like this into the panel's **Hand-written NPCs** box and click **Add NPCs**:

```
[story-engine npc]
format: 1
name: Dean Harlow
body plan: human
height: 188 cm
outfit: charcoal suit
[/story-engine]
```

## Your data

Everything Story Engine records lives inside your chat files, on the messages that caused it.
Nothing is stored anywhere else and nothing is sent anywhere except the lines it adds to the
narrator's prompt.
