import * as fs from 'node:fs';
import * as path from 'node:path';

/** Whether `target` is `folder` or lies below it, by the paths alone. */
export function within(folder: string, target: string): boolean {
  const rel = path.relative(folder, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Whether a file lies in `folder` once every link on its way is followed. It may not exist yet: then the nearest part that does decides
 * where it would be made. A link that leads nowhere is out: a write through it makes the file where it points.
 */
export function landsInside(folder: string, file: string): boolean {
  const target = path.resolve(file);
  // To look at `\\host\share` is already to talk to the host, so that is judged by its name.
  if (/^[\\/]{2}/.test(target) && !within(path.resolve(folder), target)) return false;
  try {
    let there = target;
    while (fs.lstatSync(there, { throwIfNoEntry: false }) === undefined) {
      if (path.dirname(there) === there) return false;
      there = path.dirname(there);
    }
    return within(fs.realpathSync.native(folder), fs.realpathSync.native(there));
  } catch {
    return false;
  }
}
