// Stands in for Node-only modules (better-sqlite3, server key sealing) that server code imports
// but the device worker never runs.
export default class NoNativeSqlite {
  constructor() {
    throw new Error('Native SQLite is not available on a device.');
  }
}

export const seal = (_secret: string, _purpose: string, value: string) => value;
export const unseal = (_secret: string, _purpose: string, value: string) => value;
export const serverSecret = () => '';
