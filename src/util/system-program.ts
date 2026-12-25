import path from 'node:path';

/** A program of Windows by its full path: by its name alone it is looked for in the current folder first, and that folder is a project. */
export const systemProgram = (...parts: string[]): string => path.win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', ...parts);
