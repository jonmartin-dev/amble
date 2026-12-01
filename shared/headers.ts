// HTTP headers shared between the app, its service worker mailbox, and the device API.
// Legacy Almanac-* names are still accepted on the server so in-flight requests don't break.
export const HEADER_MEMBER = 'Amble-Member';
export const HEADER_AGE = 'Amble-Age';
export const LEGACY_HEADER_MEMBER = 'Almanac-Member';
export const LEGACY_HEADER_AGE = 'Almanac-Age';
