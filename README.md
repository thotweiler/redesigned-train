# Story Engine for SillyTavern

Story Engine keeps a long roleplay consistent. It keeps a per-chat record of who is in the
story and what the in-world date and time are, and it ties every piece of that record to the
message that caused it, so swipes, edits, deletes and branches keep it right automatically.
Before the narrator writes, it adds a few short factual lines to the prompt, under a hard token
cap.

**Version 0.5.13.** Since 0.5.0, an optional second model, picked from your Connection Profiles (the
utility call), reads each message you send before the narrator writes, so you can ask for characters
in plain English; 0.5.1 to 0.5.4 make its instructions clearer, turn its thinking off, show it
only the setting words you actually use, and let a setting file mark places built for their owner.
0.5.5 tracks who is where: who is in the scene, each character's status and whereabouts, changes the
story makes to characters, names the story gives to unnamed people, and SillyTavern group chats; 0.5.6
to 0.5.12 make its instructions about those clearer. 0.5.13 adds time skips, scene mode, changes the
story makes to places, contradiction flags, and a gate that keeps lorebook memories about absent
characters out of the prompt. A setting can use any mix of three files, or none:

- **Dice cast** (character generator): species, body plans, traits, word lists, variants and what
  you can ask for. It holds no characters; characters are what rolling it makes, kept per chat.
- **Setting file** (everything setting-wide): the calendar and seasons, times of day, size
  classes, space kinds, regions, factions, secrets, relationship settings, conditions and plot.
  Optional: without one, Story Engine uses a built-in default setting.
- **Profiles file** (hand-written records): character profiles, space profiles for permanent
  places, and item profiles, as `.txt` blocks.

What you get:

- **Asking for characters in chat** (new in 0.5.0). Pick a Connection Profile under **Utility
  model**. Once per message you send, before the narrator writes, it reads your message and the
  narrator's last reply and reports the characters or encounter groups you ask for, in the story
  ("my three roommates, all anthro dog freshmen") or out of character ("OOC: generate 4 roommates,
  all freshman dogs"), the new people the narrator introduced (kept as extras), promotions you ask
  for, and where your message goes. Story Engine checks every item against your files, then rolls
  and tells the narrator as usual. It never switches your active connection. If the call fails or
  times out, the narrator writes as normal and the log says why. The call sends its own max tokens,
  temperature and reasoning effort (none, so the model answers without thinking first), over the
  profile's preset. **Run prompt evals** checks how
  well your utility model reads 24 stored test messages, sending each 3 times. With no utility profile, everything else
  works and you ask for characters in the panel.
- **Who is where** (new in 0.5.5). The utility call also reports who is in the scene, how each of
  them feels (a strong feeling, or calm), each character's status (active, away, missing, captured, dead) and whereabouts, changes
  to characters (a new outfit, a transformation), how a character is moving, and the name the story
  gives someone known only as "the bartender". The narrator gets a `[Present]` line naming everyone in
  the scene, and an `[Absent]` line for a character you mention who is not there. A dead character
  stays dead unless you change it in the panel. Each character in the panel can be marked present or
  not, and given a status and whereabouts by hand. Group chats work: each member card is a character,
  muted members are not in the scene, and only the first reply with a HUD after your message sets the
  time and place.
- **Time skips, scene mode and places that change** (new in 0.5.13). The utility call reports a
  time skip ("three hours later"), so the clock's jump is not flagged as a time problem; the kind of
  scene (intimate, personal, social, active, transition), which later modules use; and a change the
  story makes to a place: damaged or destroyed, the lights out, a window smashed open. Number changes
  to a place (its size, its doors) are made by hand in the panel. **Save to setting** copies a changed
  place back to the setting's library only when you click it.
- **Contradiction flags** (new in 0.5.13). When a reply disagrees with the record (a dead or absent
  character acts, someone turns up where their whereabouts or schedule says they are not, a major
  character walks in with no reason, someone is in two places, a stated height or weight is more than
  10% off), the panel shows a flag with **Update the state** or **Keep the state**. Nothing changes
  until you choose, and a dead character is never brought back by a flag. A reason in your message,
  the character's schedule, or the character's `home` key raises no flag.
- **The lorebook gate** (new in 0.5.13). A lorebook entry about a character (a MemoryBooks memory
  from this chat, or any entry with a `[with:Name]` or `[at:Place]` marker in its title) is kept out
  of the prompt unless one of its characters is in the scene or named, or its place is the current
  space. Story Engine never makes an entry fire and never writes into a lorebook.

- **Files and features.** The panel lists which files the chat has and, for each feature,
  whether it works or which file it still needs.
- **Setting files** are imported in the panel's **Setting file** section, checked, kept in
  SillyTavern's user files folder and chosen per chat. Spaces are in play: each reply's HUD
  location finds the scene's place, from the setting's library or built from a space kind.
- **Profiles files** are loaded under **Profiles file (characters, spaces, items)**. Hand-written
  characters join the chat. Loading a new edition of the file lists each character whose profile
  changed, and you choose **Update this chat** or **Keep** for each. A character whose profile is
  removed stays in the chat as it is.
- **The dice.** Import a dice cast under **Dice cast file** and use it in a chat. Ask for
  characters under **Ask for characters** (a character kind, how many, and anything you want
  fixed, such as a breed, a year or a height limit). They are rolled when you send your next
  message, offline and at no token cost, and the narrator gets a short arrival note to introduce
  them. Swiping the reply re-rolls them; swiping back restores the first roll. Extras can be
  promoted to major characters; any rolled character can be re-rolled, with one undo.
- **Body sizes.** Each character's sizes (height, length, shoulder width, tail and so on) are
  worked out from their weight and body plan. Nothing is stored, so a change of weight updates
  everything.
- **Characters keep their own copy of the dice cast.** Editing a dice cast never changes
  characters you already have; each has an "update to current cast" link when you want it to.

- **A HUD bar at the top of each reply**, drawn from the HUD line: date and time, location, a
  weather icon with the weather and temperature, and the season. The sun icon becomes a moon at
  night.
- **A character strip** under the bar: a chip for each character in the scene for that reply (once
  Story Engine tracks who is present), or else for each known character named in it.
  Hover or tap a chip to see their details.
- **Dialogue hover.** The narrator tags emotionally significant lines with who is speaking, what
  they are thinking and what they are feeling. The tag is hidden; hover or tap the line to see
  it. Older tags are left out of the prompt to save tokens.
- **The in-world clock.** Your preset has the narrator start each in-scene reply with a HUD
  line. Story Engine reads it (with code, not an AI) and tells the narrator where the clock
  stands before the next reply. Out-of-character replies skip the HUD; the last values carry
  forward.
- **Your character and hand-written characters** as structured records, from a short block in
  your persona description and from profiles files.
- **A state and log panel** (Extensions drawer > Story Engine): the files, the HUD, what the
  narrator is being told, and a change log you can undo from. "Copy state + log" copies it all
  for a bug report.

Coming next: character profiles (outfits, gear, conditions, items) and secrets; then scale and space
for different body plans, relationships, and plot.

## Requirements

SillyTavern **1.19.0** or later, with Chat Completion. Story Engine needs no API keys of its own:
the optional utility call uses one of your Connection Profiles (SillyTavern's built-in Connection
Manager extension must be on).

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

This is HUD format v2: the date like `Mon, Sept 2, 2024` or `September 2, 2024`, the time like
`8:05 AM` or `20:05`. Story Engine reads each reply's HUD once, when it arrives or is edited,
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

Without a block, your character is simply left out of size math. With a dice cast in the chat, the
rest of your sizes follow from what you wrote (give a weight, or a height, or both).

## Profiles files

A profiles file is a `.txt` of blocks. Paste blocks into the panel's **Profiles file** box and
click **Load profiles**, or load the file:

```
[story-engine npc]
format: 1
name: Dean Harlow
body plan: human
height: 188 cm
outfit: charcoal suit (torso, legs)
[/story-engine]

[story-engine space]
format: 1
name: Oak House Common Room
space kind: dorm-room
floor length: 30 ft
floor width: 24 ft
ceiling height: 10 ft
[/story-engine]
```

`[story-engine item]` blocks hold significant items. The author's guide that ships with each
release of the format lists every key.

## Dice casts and setting files

A dice cast is a generator definition, not a list of characters: a JSON file with
`"storyEngineCast": 2` at the top (dice cast format 2). A setting file is a JSON file with
`"storyEngineSetting": 1` at the top (setting file format 1); it holds no characters and no
finished spaces. Named characters and places go in a profiles file. Story Engine checks each
file when you import it and refuses one with a different format number, or with errors, with a
message saying what to fix. Imported files are kept in SillyTavern's user files folder
(`data/<user>/user/files/`, named `story-engine-cast-…json` and `story-engine-setting-…json`);
the panel's **Remove** buttons delete them. Characters already made from a dice cast keep
everything they have.

## Your data

Everything Story Engine records lives inside your chat files, on the messages that caused it.
Dice casts and setting files you import are kept in SillyTavern's user files folder. Nothing is sent anywhere except
the lines Story Engine adds to the narrator's prompt and, when you pick a utility profile, the utility
call: your new message, the narrator's recent replies and the names in your files, sent to that
profile's model.
