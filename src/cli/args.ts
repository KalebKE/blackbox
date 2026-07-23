/** Tiny argv helpers shared by CLI commands (plain process.argv style). */

export function hasFlag(argv: string[], name: string): boolean {
  return argv.includes(name);
}

export function argValue(argv: string[], name: string): string | null {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] !== undefined ? argv[i + 1] : null;
}

export function printJson(obj: unknown): void {
  console.log(JSON.stringify(obj, null, 2));
}
