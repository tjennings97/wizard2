import {
  AVATAR_KEYS,
  AVATAR_OPTIONS,
  DEFAULT_AVATAR,
  DEFAULT_HAIR_COLOUR,
  HAIR_COLOURS,
  HAIR_COLOUR_OPTIONS,
  SKIN_COLOURS,
  avatarConfigError,
  hairColourHex,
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

  it('defines a hex colour for every skin slug and every hair colour', () => {
    expect(Object.keys(SKIN_COLOURS).sort()).toEqual([...AVATAR_OPTIONS.skin]);
    const hair = Object.values(HAIR_COLOURS).map((c) => c.hex);
    for (const hex of [...Object.values(SKIN_COLOURS), ...hair]) expect(hex).toMatch(/^#[0-9a-f]{6}$/);
  });

  it('has six named hair colours; the default is the colour every avatar had before', () => {
    expect(HAIR_COLOUR_OPTIONS).toEqual(['hair-colour-01', 'hair-colour-02', 'hair-colour-03', 'hair-colour-04', 'hair-colour-05', 'hair-colour-06']);
    expect(HAIR_COLOUR_OPTIONS.map((s) => HAIR_COLOURS[s].name)).toEqual(['Black', 'Dark brown', 'Brown', 'Auburn', 'Blonde', 'Grey']);
    expect(HAIR_COLOURS[DEFAULT_HAIR_COLOUR].hex).toBe('#1f1712');
  });

  it('draws a missing or unknown hair colour in the default', () => {
    expect(hairColourHex(undefined)).toBe('#1f1712');
    expect(hairColourHex('hair-colour-99')).toBe('#1f1712');
    expect(hairColourHex('hair-colour-05')).toBe(HAIR_COLOURS['hair-colour-05'].hex);
  });

  it('has a valid default', () => {
    expect(avatarConfigError(DEFAULT_AVATAR)).toBeNull();
  });
});

describe('avatarConfigError', () => {
  it('accepts a valid config, with or without a hair colour', () => {
    expect(avatarConfigError(valid)).toBeNull();
    expect(avatarConfigError({ ...valid, hairColour: 'hair-colour-05' })).toBeNull();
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
    ['an unknown hair colour', { ...valid, hairColour: 'hair-colour-07' }],
    ['a hex hair colour', { ...valid, hairColour: '#ff0000' }],
    ['a null hair colour', { ...valid, hairColour: null }],
    ['a hair colour under the wrong key', { ...valid, hair: 'hair-colour-05' }],
  ])('rejects %s', (_label, value) => {
    expect(avatarConfigError(value)).not.toBeNull();
  });

  it('does not treat inherited properties as slugs', () => {
    expect(isAvatarSlug('head', 'constructor')).toBe(false);
  });
});

describe('randomAvatarConfig', () => {
  it('always returns a valid config, at both ends of the random range', () => {
    expect(randomAvatarConfig(() => 0)).toEqual({ ...DEFAULT_AVATAR, hairColour: DEFAULT_HAIR_COLOUR });
    expect(randomAvatarConfig(() => 0.999999)).toEqual({ head: 'head-04', skin: 'skin-06', face: 'face-06', hair: 'hair-08', hairColour: 'hair-colour-06' });
    for (let i = 0; i < 50; i++) expect(avatarConfigError(randomAvatarConfig())).toBeNull();
  });
});
