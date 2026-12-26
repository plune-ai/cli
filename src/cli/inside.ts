import * as fs from 'node:fs';
import { homedir } from 'node:os';
import * as path from 'node:path';
import { KEYS } from '../importers/attachments.js';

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

const SECRET_FILE = /^\.(env(\..*)?|envrc|dev\.vars(\..*)?|npmrc|yarnrc(\.yml)?|netrc|git-credentials|pypirc|pgpass|dockercfg)$|^_netrc$|\.env$/i;
const SECRET_FOLDER = /^\.(git|ssh|aws|azure|kube|docker|gnupg|cargo|m2|auth)$/i;

/**
 * Whether a file a config names lies in the config's folder or in the current one, links followed: what the file holds goes to the model
 * and into the report, and the config may be somebody else's. Where secrets are kept is no place for a prompt, in the project too: the
 * checkout's token is in `.git/config`. Other hidden folders are fine (`.github/prompts`).
 */
export function inProject(baseDir: string, file: string): boolean {
  const root = [baseDir, process.cwd()].find((folder) => landsInside(folder, file));
  if (root === undefined) return false;
  // By where it really is: a harmless name may be a link to one of these.
  const real = fs.existsSync(file) ? fs.realpathSync.native(file) : path.resolve(file);
  // Below that folder only: the project itself may live in `~/.config`.
  const [name, ...folders] = path.relative(fs.realpathSync.native(root), real).split(path.sep).reverse() as [string, ...string[]];
  // A project may keep its tools' files in `.config`; in the home folder that is where programs keep their logins.
  if (folders.at(-1) === '.config' && within(fs.realpathSync.native(root), homedir())) return false;
  return !SECRET_FILE.test(name) && !KEYS.test(name) && !folders.some((f) => SECRET_FOLDER.test(f));
}
