/**
 * `electron_major` launch gate (spec §4.1 normative, §12.1): every app
 * declares a compatible-major range in `memogarden.app.yaml`; the shell
 * validates the running major against it BEFORE creating any window and
 * refuses to start (exit code 2) on mismatch, directing the user to their
 * package manager. All parsing fails closed and loudly.
 *
 * Zero dependencies: the manifest reader is a minimal top-level YAML line
 * scan — enough for `memogarden.app.yaml`, nothing more.
 */
import { readFile } from 'node:fs/promises';

const VERSION_RE = /^v?(\d+)(?:\.\d+)*(?:[-+][0-9A-Za-z.-]+)?$/;

/** Parse `"41.10.7"` → `41`. Throws on malformed input (fail closed). */
export function parseElectronMajor(version: string): number {
  if (typeof version !== 'string') {
    throw new Error(
      `parseElectronMajor: version must be a string, got ${typeof version}`,
    );
  }
  const match = VERSION_RE.exec(version.trim());
  if (!match) {
    throw new Error(
      `parseElectronMajor: malformed Electron version ${JSON.stringify(version)} — expected e.g. "41.10.7"`,
    );
  }
  return Number.parseInt(match[1], 10);
}

type ComparatorOp = '>=' | '<=' | '>' | '<' | '=' | '^';

interface Comparator {
  op: ComparatorOp;
  major: number;
}

const COMPARATOR_RE = /^(>=|<=|=|>|<)?(\d+)$/;
const CARET_RE = /^\^(\d+)$/;

function parseComparator(token: string): Comparator {
  const caret = CARET_RE.exec(token);
  if (caret) {
    // "^41" means >=41 <42 (one major of headroom, none backwards).
    return { op: '^', major: Number.parseInt(caret[1], 10) };
  }
  const cmp = COMPARATOR_RE.exec(token);
  if (!cmp) {
    throw new Error(
      `malformed electron_major comparator ${JSON.stringify(token)} — supported forms: ">=41 <43", ">=37 <=39", "=41", "41", "^41" (fail-closed)`,
    );
  }
  return { op: (cmp[1] ?? '=') as ComparatorOp, major: Number.parseInt(cmp[2], 10) };
}

/**
 * Space-separated comparators, all of which must hold (logical AND).
 * `"41"` and `"=41"` are exact pins; `"^41"` means `>=41 <42`. Malformed
 * ranges throw — the shell refuses to start rather than guess (§4.1).
 */
export function satisfiesMajorRange(major: number, rangeExpr: string): boolean {
  if (typeof rangeExpr !== 'string' || !rangeExpr.trim()) {
    throw new Error(
      'electron_major range is empty — declare one like ">=41 <43" in memogarden.app.yaml (§4.1)',
    );
  }
  if (!Number.isInteger(major) || major < 0) {
    throw new Error(`satisfiesMajorRange: invalid major ${String(major)}`);
  }
  return rangeExpr
    .trim()
    .split(/\s+/)
    .map(parseComparator)
    .every((c) => {
      switch (c.op) {
        case '>=':
          return major >= c.major;
        case '<=':
          return major <= c.major;
        case '>':
          return major > c.major;
        case '<':
          return major < c.major;
        case '=':
          return major === c.major;
        case '^':
          return major >= c.major && major < c.major + 1;
      }
    });
}

export type ElectronMajorVerdict =
  | { ok: true; runningMajor: number; range: string }
  | {
      ok: false;
      runningMajor: number | null;
      range: string;
      message: string;
    };

/**
 * Validate the running Electron major against the declared range.
 * - missing/unparseable running version → `ok: false` verdict (refuse).
 * - malformed RANGE → throws (fail closed loudly — a bad declaration must
 *   be fixed by the developer, never papered over).
 * The refusal message directs the user to install/update a compatible
 * system Electron via their package manager (Arch: pacman major-versioned
 * package; elsewhere: the Flatpak Electron BaseApp — spec §12.1).
 */
export function validateElectronMajor(
  runtimeVersion: string | undefined,
  rangeExpr: string,
): ElectronMajorVerdict {
  if (typeof rangeExpr !== 'string' || !rangeExpr.trim()) {
    throw new Error(
      'electron_major range is empty — declare one like ">=41 <43" in memogarden.app.yaml (§4.1)',
    );
  }
  const range = rangeExpr.trim();
  const guidance =
    `This app requires system Electron ${range} (declared electron_major, spec §4.1). ` +
    'Install or update a compatible system Electron via your package manager — ' +
    'on Arch: `sudo pacman -S electron41` (major-versioned system package); ' +
    'on distros that do not package Electron: the Flatpak Electron BaseApp ' +
    '(org.electronjs.Electron2.BaseApp). No download or self-updater is used (§12.1: updates = package manager only).';
  if (typeof runtimeVersion !== 'string' || !runtimeVersion.trim()) {
    return {
      ok: false,
      runningMajor: null,
      range,
      message: `could not determine the running Electron version (wanted ${range}). ${guidance}`,
    };
  }
  let runningMajor: number;
  try {
    runningMajor = parseElectronMajor(runtimeVersion);
  } catch {
    return {
      ok: false,
      runningMajor: null,
      range,
      message: `the running Electron version ${JSON.stringify(runtimeVersion)} could not be parsed (wanted ${range}). ${guidance}`,
    };
  }
  if (!satisfiesMajorRange(runningMajor, range)) {
    return {
      ok: false,
      runningMajor,
      range,
      message: `running Electron major ${runningMajor} is outside the declared electron_major range ${range} (running version ${runtimeVersion}). ${guidance}`,
    };
  }
  return { ok: true, runningMajor, range };
}

export interface ManifestElectronMajor {
  slug: string;
  electronMajor: string;
  localOrigin?: string;
}

/**
 * Minimal zero-dependency reader for the fields the shell needs from
 * `memogarden.app.yaml`: `slug`, `electron_major`, optional `local_origin`.
 * Reads TOP-LEVEL scalar keys only (nested lines are indented and ignored);
 * strips surrounding quotes and trailing `# comments` on unquoted values.
 * This is deliberately NOT a full YAML parser.
 */
export async function readManifestElectronMajor(
  manifestPath: string,
): Promise<ManifestElectronMajor> {
  const text = await readFile(manifestPath, 'utf8');
  const fields = readTopLevelYamlScalars(text, ['slug', 'electron_major', 'local_origin']);
  if (!fields['slug']) {
    throw new Error(`${manifestPath}: missing top-level 'slug'`);
  }
  if (!fields['electron_major']) {
    throw new Error(
      `${manifestPath}: missing top-level 'electron_major' (required when modes includes electron, §4.1)`,
    );
  }
  return {
    slug: fields['slug'],
    electronMajor: fields['electron_major'],
    localOrigin: fields['local_origin'],
  };
}

function readTopLevelYamlScalars(
  text: string,
  keys: readonly string[],
): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const line of text.split(/\r?\n/)) {
    if (line.length === 0 || /^\s/.test(line) || line.startsWith('#')) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*):(?:\s+(.*))?$/.exec(line);
    if (!match) continue;
    const key = match[1];
    if (!keys.includes(key)) continue;
    out[key] = stripYamlScalar(match[2] ?? '');
  }
  return out;
}

function stripYamlScalar(raw: string): string | undefined {
  let value = raw.trim();
  if (!value || value === '~' || value === 'null') return undefined;
  const isQuoted = (v: string) =>
    (v.startsWith('"') && v.endsWith('"') && v.length >= 2) ||
    (v.startsWith("'") && v.endsWith("'") && v.length >= 2);
  // A quoted value may be followed by a trailing comment: `"a b"  # note`.
  if (!isQuoted(value)) {
    const comment = value.indexOf(' #');
    if (comment >= 0) value = value.slice(0, comment).trim();
  }
  if (isQuoted(value)) value = value.slice(1, -1);
  return value || undefined;
}
