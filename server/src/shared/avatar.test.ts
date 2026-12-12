import {
  AVATAR_KEYS,
  AVATAR_OPTIONS,
  DEFAULT_AVATAR,
  DEFAULT_HAIR_COLOR,
  HAIR_COLORS,
  HAIR_COLOR_OPTIONS,
  SKIN_COLOURS,
  avatarConfigError,
  hairColorHex,
  isAvatarSlug,
  randomAvatarConfig,
} from './avatar';

const valid = { head: 'head-02', skin: 'skin-04', face: 'face-01', hair: 'hair-07' };

describe('avatar catalog', () => {
  it('has the option counts and slug format from avatar-system.md', () => {
    expect(AVATAR_OPTIONS.head).toHaveLength(4);
    expect(AVATAR_OPTIONS.skin).toHaveLength(6);
    expect(AVATAR_OPTIONS.face).toHaveLength(6);
    expect(AVATAR_OPTIONS.hair).toHaveLength(8);
    for (const key of AVATAR_KEYS) {
      for (const slug of AVATAR_OPTIONS[key]) expect(slug).toMatch(new RegExp(`^${key}-\\d{2}$`));
    }
    expect(AVATAR_OPTIONS.hair[7]).toBe('hair-08');
  });

  it('defines a hex colour for every skin slug and every hair color', () => {
    expect(Object.keys(SKIN_COLOURS).sort()).toEqual([...AVATAR_OPTIONS.skin]);
    const hair = Object.values(HAIR_COLORS).map((c) => c.hex);
    for (const hex of [...Object.values(SKIN_COLOURS), ...hair]) expect(hex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('has six named hair colors; the default is the color every avatar had before', () => {
    expect(HAIR_COLOR_OPTIONS).toEqual(['hair-color-01', 'hair-color-02', 'hair-color-03', 'hair-color-04', 'hair-color-05', 'hair-color-06']);
    expect(HAIR_COLOR_OPTIONS.map((s) => HAIR_COLORS[s].name)).toEqual(['Black', 'Dark brown', 'Brown', 'Auburn', 'Blonde', 'Grey']);
    expect(HAIR_COLORS[DEFAULT_HAIR_COLOR].hex).toBe('#1f1712');
  });

  it('draws a missing or unknown hair color in the default', () => {
    expect(hairColorHex(undefined)).toBe('#1f1712');
    expect(hairColorHex('hair-color-99')).toBe('#1f1712');
    expect(hairColorHex('constructor')).toBe('#1f1712');
    expect(hairColorHex('__proto__')).toBe('#1f1712');
    expect(hairColorHex('hair-color-05')).toBe(HAIR_COLORS['hair-color-05'].hex);
  });

  it('has a valid default', () => {
    expect(avatarConfigError(DEFAULT_AVATAR)).toBeNull();
  });
});

describe('avatarConfigError', () => {
  it('accepts a valid config, with or without a hair color', () => {
    expect(avatarConfigError(valid)).toBeNull();
    expect(avatarConfigError({ ...valid, hairColor: 'hair-color-05' })).toBeNull();
  });

  it.each([
    ['null', null],
    ['an array', [valid]],
    ['a string', 'head-01'],
    ['a missing key', { head: 'head-01', skin: 'skin-01', face: 'face-01' }],
    ['an extra key', { ...valid, hat: 'hat-01' }],
    ['a valid slug under the wrong key', { ...valid, head: 'hair-01' }],
    ['a path', { ...valid, face: '../x' }],
    ['markup', { ...valid, hair: '<svg>' }],
    ['an old placeholder slug', { ...valid, head: 'Round' }],
    ['an out-of-range slug', { ...valid, head: 'head-05' }],
    ['a number', { ...valid, skin: 1 }],
    ['an unknown hair color', { ...valid, hairColor: 'hair-color-07' }],
    ['a hex hair color', { ...valid, hairColor: '#ff0000' }],
    ['a null hair color', { ...valid, hairColor: null }],
    ['a hair color under the wrong key', { ...valid, hair: 'hair-color-05' }],
  ])('rejects %s', (_label, value) => {
    expect(avatarConfigError(value)).not.toBeNull();
  });

  it('does not treat inherited properties as slugs', () => {
    expect(isAvatarSlug('head', 'constructor')).toBe(false);
  });
});

describe('randomAvatarConfig', () => {
  it('always returns a valid config, at both ends of the random range', () => {
    expect(randomAvatarConfig(() => 0)).toEqual({ ...DEFAULT_AVATAR, hairColor: DEFAULT_HAIR_COLOR });
    expect(randomAvatarConfig(() => 0.999999)).toEqual({ head: 'head-04', skin: 'skin-06', face: 'face-06', hair: 'hair-08', hairColor: 'hair-color-06' });
    for (let i = 0; i < 50; i++) expect(avatarConfigError(randomAvatarConfig())).toBeNull();
  });
});
