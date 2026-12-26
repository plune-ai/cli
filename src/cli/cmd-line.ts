/**
 * One command line for `cmd.exe`, what a `.cmd` shim (`npx`, `pnpm`: what npm installs on Windows) runs through. Every part is quoted, so
 * nothing in an argument is a pipe, a redirect or a second command; Node joins the parts with spaces and quotes none.
 */
export const cmdLine = (parts: readonly string[]): string => parts.map((s) => `"${s.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`).join(' ');
