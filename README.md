# Story Engine for SillyTavern

Story Engine keeps a long roleplay consistent. It keeps a per-chat record of who is in the
story and what the in-world date and time are, and it ties every piece of that record to the
message that caused it, so swipes, edits, deletes and branches keep it right automatically.
Before the narrator writes, it adds a few short factual lines to the prompt, under a hard token
cap.

**Version 0.3.0** adds casts and a dice roller to the foundation and the in-chat display. What
you get:

- **Casts and the dice.** A cast file is a setting's character generator: species, body plans,
  traits, word lists, variants and what you can ask for. It holds no characters; characters are
  what rolling it makes, kept per chat. Import one in the panel's **Cast file** section
  and use it in a chat. Ask for characters under **Ask for characters** (a kind, how many, and
  anything you want fixed, such as a breed, a year or a height limit). They are rolled when you
  send your next message, offline and at no token cost, and the narrator gets a short arrival
  note to introduce them. Swiping the reply re-rolls them; swiping back restores the first roll.
  Extras can be promoted to full characters; any rolled character can be re-rolled, with one
  undo.
- **Body sizes.** Each character's sizes (height, length, shoulder width, tail and so on) are
  worked out from their weight and body plan using the cast's numbers. Nothing is stored, so a
  change of weight updates everything.
- **Characters keep their own copy of the cast.** Editing a cast never changes characters you
  already have; each has an "update to current cast" link when you want it to.

- **A HUD bar at the top of each reply**, drawn from the HUD line: date and time, location, a
  weather icon with the weather and temperature, and the season. The sun icon becomes a moon at
  night.
- **A character strip** under the bar: a chip for each known character named in that reply.
  Hover or tap a chip to see their details.
- **Dialogue hover.** The narrator tags emotionally significant lines with who is speaking, what
  they are thinking and what they are feeling. The tag is hidden; hover or tap the line to see
  it. Older tags are left out of the prompt to save tokens.
- **The in-world clock.** Your preset has the narrator start each in-scene reply with a HUD
  line. Story Engine reads it (with code, not an AI) and tells the narrator where the clock
  stands before the next reply. Out-of-character replies skip the HUD; the last values carry
  forward.
- **Your character and hand-written NPCs** as structured records, from a short block in your
  persona description and blocks you paste into the panel.
- **A state and log panel** (Extensions drawer > Story Engine): the cast, the HUD, what the
  narrator is being told, and a change log you can undo from. "Copy state + log" copies it all
  for a bug report.

Coming next, as separate modules: a per-turn reading of the story (asking for characters in
plain English, who is present), character cards, scale and space for different body plans,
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

This is HUD format v1. Story Engine reads each reply's HUD once, when it arrives or is edited,
and keeps the values with that reply. Five parts separated by `|`: date and time (with ` - ` between them), location, season and
time of day, weather, temperature in °F. Story Engine draws it as the HUD bar, so you don't need
a regex script to style or hide it. If you keep one anyway, tick only "Alter Chat Display" or
"Alter Outgoing Prompt" on it; a regex that edits the saved reply hides the HUD from Story Engine.

## Dialogue tags

Right after the closing quote of an emotionally significant NPC line:

```
"I'm fine." [[Mara | thinks: she is not fine | feels: embarrassed, defensive]]
```

Speaker first, then a short thought and a short feeling. Ordinary dialogue gets no tag, and your
own character is never tagged.

## In-chat display switches

The panel's **In-chat display** section has a switch for each part: HUD bar, character strip and
dialogue hover. Switched off, messages are drawn exactly as written.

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

Without a block, your character is simply left out of size math. With a cast in the chat, the
rest of your sizes follow from what you wrote (give a weight, or a height, or both).

## Hand-written NPCs

Paste blocks like this into the panel's **Hand-written NPCs** box and click **Add NPCs**, or keep
them in a characters file (a `.txt` of these blocks, such as a setting's named NPCs) and click
**Load a characters file**:

```
[story-engine npc]
format: 1
name: Dean Harlow
body plan: human
height: 188 cm
outfit: charcoal suit
[/story-engine]
```

## Cast files

A cast is a generator definition, not a list of characters: a JSON file with
`"storyEngineCast": 2` at the top (cast format 2). Named NPCs go in a characters file, never in the
cast. Story Engine checks
it when you import it and refuses a cast with a different format number, or with errors, with a
message saying what to fix. Imported casts are kept in SillyTavern's user files folder
(`data/<user>/user/files/`, named `story-engine-cast-…json`); the panel's **Remove** button
deletes one. Characters already made from a cast keep everything they have.

## Your data

Everything Story Engine records lives inside your chat files, on the messages that caused it.
Casts you import are kept in SillyTavern's user files folder. Nothing is sent anywhere except
the lines Story Engine adds to the narrator's prompt.
