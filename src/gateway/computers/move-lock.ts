/**
 * One project moves at a time, and no other project settles in the folder it goes to.
 * The lock is one the system holds, so it ends with the program, however that ends;
 * a Prometheus that restarts can still be finishing a move while the next one runs.
 */
import fs from 'fs';
import path from 'path';
import { getConfig } from '../../config/config';
import { ComputerError } from './protocol';

/** A folder on a computer. Empty `computer` is this one. */
export type Spot = { computer: string; folder: string };

/** Where a path really leads, also when its last parts are not there. */
function real(folder: string): string {
  const rest: string[] = [];
  for (let at = path.resolve(folder); ; at = path.dirname(at)) {
    try { return path.join(fs.realpathSync.native(at), ...rest); } catch { /* one up */ }
    if (path.dirname(at) === at) return folder;
    rest.unshift(path.basename(at));
  }
}
const spelled = ({ computer, folder }: Spot): string => {
  const value = computer ? folder : real(folder);
  const plain = value.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  return /^[a-z]:|^[\\/]{2}/i.test(value) ? plain.toLowerCase() : plain;
};
export const sameSpot = (a: Spot, b: Spot): boolean => a.computer === b.computer && spelled(a) === spelled(b);
export const within = (outer: Spot, inner: Spot): boolean => outer.computer === inner.computer && `${spelled(inner)}/`.startsWith(`${spelled(outer)}/`);

const place = (name: string): string => path.join(getConfig().getConfigDir(), 'computers', 'moves', name);

/** A connection nobody refers to is closed at some moment, and its lock with it. */
const held = new Set<object>();
function hold(): (() => void) | null {
  fs.mkdirSync(place(''), { recursive: true });
  const Database = require('better-sqlite3') as typeof import('better-sqlite3');
  const db = new Database(place('lock.db'), { timeout: 0 });
  try { db.exec('BEGIN EXCLUSIVE'); } catch (error: any) {
    db.close();
    if (/^SQLITE_(BUSY|LOCKED)/.test(String(error?.code))) return null;
    throw error;
  }
  held.add(db);
  return () => { held.delete(db); try { db.exec('ROLLBACK'); } finally { db.close(); } };
}

export type MoveLock = {
  /** The folder that is being filled. Null right before the project gets it. */
  reserve: (spot: Spot | null) => void;
  release: () => void;
};
export function takeMoveLock(): MoveLock {
  const free = hold();
  if (!free) throw new ComputerError('busy', 'Another move is going on right now. Try again when it is done.');
  const reserve = (spot: Spot | null): void => { if (spot) fs.writeFileSync(place('moving.json'), JSON.stringify(spot)); else fs.rmSync(place('moving.json'), { force: true }); };
  return { reserve, release: () => { try { reserve(null); } finally { free(); } } };
}

/** Asked before a project gets a folder. */
export function mustNotBeMoving(folder: string | Spot | undefined): void {
  if (!folder) return;
  let moving: Spot;
  try { moving = JSON.parse(fs.readFileSync(place('moving.json'), 'utf8')); } catch { return; }
  const wanted = typeof folder === 'string' ? { computer: '', folder } : folder;
  if (!within(moving, wanted) && !within(wanted, moving)) return;
  // Nobody holds the lock: that move died.
  const free = hold();
  if (free) { free(); return; }
  throw new ComputerError('busy', 'A project is being moved into that folder right now. Try again when it is done.');
}
