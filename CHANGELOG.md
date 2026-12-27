# Changelog

What changed for the people using Amble. Versions follow [Semantic Versioning](https://semver.org).

## [1.1.0] - 2026-12-27

**If you run a household server, update it before the phones.** This version changes the database, and sync pauses while the two are on different versions. `deploy/setup.sh --update` makes a backup first.

### Added

- Start a list right from the + button, or add straight to one with quick add
- Join a household someone shared with you from the first screen
- See where you're signed in on your server, and sign out a phone you lost
- Allow on-time reminders on Android, with a note on how late they can be without it
- Undo a tick on a list, and restore a removed task from its page
- Find lists from the Backlog search

### Changed

- Smart add keeps your words the way you typed them
- Quick add understands "tonight at 8", "tomorrow evening" and "in 20 minutes"
- Repeating tasks keep their usual dates when you move, skip, pause or undo one
- Amble opens from the copy on your device when your server doesn't answer
- A long Backlog opens faster, and the calendar week starts from today
- The briefing keeps the tabs at the bottom and doesn't open over what you're doing
- Large text and narrow screens have room

### Fixed

- Half-typed tasks, notes and steps are still there when you come back
- Changes are kept when you stop and restart sync, join or move a household, or lose the connection partway
- Sync waits when a device's date is more than a day off, so an old change can't replace a newer one
- Android shows a reminder that came due while the phone was off, and drops one for a task that's already done
- A renamed list keeps its new name, and an archived one closes

### Security

- Private tasks stay private when their group is archived or their person is removed
- A household server lets only the owner's devices open up a private group or get its files
- Someone taken out of a household can't get back in with the old invite to its server
- Only an admin can add a new sign-in address
- The server limits how much it takes from anyone it doesn't know, and signing in only leads back to its own pages

## [1.0.0] - 2026-12-04

The first version in the closed test on Google Play.

[1.1.0]: https://github.com/jonmartin-dev/amble/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/jonmartin-dev/amble/releases/tag/v1.0.0
