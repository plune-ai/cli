/**
 * One command line for `cmd.exe`, what a `.cmd` shim (`npx`, `pnpm`: what npm installs on Windows) runs through. Node joins the parts with
 * spaces and quotes none, so an argument with `&` or `|` would be a second command.
 *
 * - A plain word stays as it is. Found through PATH by a quoted name, a shim takes the current folder for its own and looks there for the
 *   program it starts; and `cmd /c "…"` reads its own switches only bare.
 * - `%` leaves the quotes, behind a caret: `%NAME%` inside them would be filled in, whatever the value holds.
 * - `cmd.exe` ends a command at a line break, so an argument with one is refused, not cut.
 */
export function cmdLine(parts: readonly string[]): string {
  return parts
    .map((part) => {
      if (/[\r\n]/.test(part)) throw new Error('On Windows an argument cannot hold a line break.');
      if (/^[\w.:/-]+$/.test(part)) return part;
      return `"${part.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1').replace(/(\\*)%/g, '$1$1"^%"')}"`;
    })
    .join(' ');
}
