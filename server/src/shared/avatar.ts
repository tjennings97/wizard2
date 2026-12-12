/**
 * The avatar option catalog (docs/architecture/avatar-system.md, "Option catalog").
 *
 * Shared by the server (validation, migration backfill, first admin) and the client (picker,
 * rendering): the client imports this file directly, so it must stay pure TypeScript with no
 * imports and no Node or DOM APIs.
 *
 * Adding options is safe. Removing or renaming a slug needs a migration that rewrites stored
 * configs, because the server rejects unknown slugs.
 */

export const AVATAR_KEYS = ['head', 'skin', 'face', 'hair'] as const;
export type AvatarKey = (typeof AVATAR_KEYS)[number];

/** One slug per key, each from that key's catalog. Stored in users.avatar_config. */
export interface AvatarConfig {
  head: string;
  skin: string;
  face: string;
  hair: string;
  /**
   * A slug from HAIR_COLOR_OPTIONS. Optional: configs saved before hair colors existed have
   * none, and are drawn in DEFAULT_HAIR_COLOR (the one color every avatar had then).
   */
  hairColor?: string;
}

/** The optional fifth key. Not in AVATAR_KEYS, which are the four every config must have. */
export const HAIR_COLOR_KEY = 'hairColor';

const slugs = (key: AvatarKey, count: number): readonly string[] =>
  Array.from({ length: count }, (_, i) => `${key}-${String(i + 1).padStart(2, '0')}`);

/** Valid slugs per key, in display order. */
export const AVATAR_OPTIONS: Readonly<Record<AvatarKey, readonly string[]>> = {
  head: slugs('head', 4),
  skin: slugs('skin', 6),
  face: slugs('face', 6),
  hair: slugs('hair', 8),
};

/** Fill colour of the head layer for each skin slug. */
export const SKIN_COLOURS: Readonly<Record<string, string>> = {
  'skin-01': '#f7dcc8',
  'skin-02': '#ecc19c',
  'skin-03': '#d6a077',
  'skin-04': '#b47c52',
  'skin-05': '#93613f',
  'skin-06': '#6e4630',
};

/** Hair colors, in display order: slug → name and fill. */
export const HAIR_COLORS: Readonly<Record<string, { name: string; hex: string }>> = {
  'hair-color-01': { name: 'Black', hex: '#1f1712' },
  'hair-color-02': { name: 'Dark brown', hex: '#4a2e1c' },
  'hair-color-03': { name: 'Brown', hex: '#7b4b2a' },
  'hair-color-04': { name: 'Auburn', hex: '#a0441f' },
  'hair-color-05': { name: 'Blonde', hex: '#d9b45f' },
  'hair-color-06': { name: 'Grey', hex: '#a3a3a6' },
};
export const HAIR_COLOR_OPTIONS: readonly string[] = Object.keys(HAIR_COLORS);
/** The color every avatar had before hair colors existed; drawn when a config has none. */
export const DEFAULT_HAIR_COLOR = 'hair-color-01';

/**
 * The fill for a config's hair: its hairColor, or the default for a missing or unknown slug. Own
 * keys only, so a slug such as "constructor" can never match an inherited property.
 */
export function hairColorHex(slug: string | undefined): string {
  const known = typeof slug === 'string' && Object.prototype.hasOwnProperty.call(HAIR_COLORS, slug);
  return HAIR_COLORS[known ? slug : DEFAULT_HAIR_COLOR].hex;
}

/** Drawn, layer by layer, in place of any slug the client does not know. */
export const DEFAULT_AVATAR: Readonly<AvatarConfig> = {
  head: 'head-01',
  skin: 'skin-01',
  face: 'face-01',
  hair: 'hair-01',
};

export const isAvatarSlug = (key: AvatarKey, value: unknown): value is string =>
  typeof value === 'string' && AVATAR_OPTIONS[key].includes(value);

/**
 * Why `value` is not a valid avatarConfig, or null if it is: an object with the four keys, each
 * a slug from that key's catalog (a valid slug under the wrong key is rejected), and optionally
 * hairColor, a slug from HAIR_COLOR_OPTIONS.
 */
export function avatarConfigError(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return 'Must be an object with head, skin, face and hair (and optionally hairColor).';
  }
  const obj = value as Record<string, unknown>;
  const allowed: readonly string[] = [...AVATAR_KEYS, HAIR_COLOR_KEY];
  const extra = Object.keys(obj).filter((k) => !allowed.includes(k));
  if (extra.length > 0) return `Unknown key: ${extra.join(', ')}. Use head, skin, face and hair, and optionally hairColor.`;
  const bad: string[] = AVATAR_KEYS.filter((k) => !isAvatarSlug(k, obj[k]));
  if (HAIR_COLOR_KEY in obj && !(typeof obj.hairColor === 'string' && HAIR_COLOR_OPTIONS.includes(obj.hairColor))) bad.push(HAIR_COLOR_KEY);
  if (bad.length > 0) return `Not a valid option: ${bad.join(', ')}.`;
  return null;
}

/** A uniformly random valid config. `random` returns a number in [0, 1), like Math.random. */
export function randomAvatarConfig(random: () => number = Math.random): AvatarConfig {
  const pick = (key: AvatarKey) => {
    const options = AVATAR_OPTIONS[key];
    return options[Math.min(options.length - 1, Math.floor(random() * options.length))];
  };
  const color = HAIR_COLOR_OPTIONS[Math.min(HAIR_COLOR_OPTIONS.length - 1, Math.floor(random() * HAIR_COLOR_OPTIONS.length))];
  return { head: pick('head'), skin: pick('skin'), face: pick('face'), hair: pick('hair'), hairColor: color };
}
