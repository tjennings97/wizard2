import { useState } from 'react';
import { Link } from 'react-router';
import type { AvatarConfig } from '../api/types';
import { AVATAR_SIZE, Avatar } from '../components/Avatar';
import { AvatarPicker } from '../components/AvatarPicker';
import { DEFAULT_HAIR_COLOR } from '../../../server/src/shared/avatar';
import { CollapsiblePanel } from '../components/CollapsiblePanel';
import { Field } from '../components/Field';
import { PlayerStats } from '../components/PlayerStats';
import { useAuth } from '../context/AuthContext';
import { errorsOf, secretError, useSubmit } from '../hooks/useSubmit';
import { type ThemePreference, themeChoiceAvailable, useThemePreference } from '../theme';

/**
 * /profile: the player's stats and game history (components/PlayerStats.tsx), then avatar, the
 * light/dark theme for this device, display name, password and recovery passphrase
 * (PATCH /users/me). Changing a secret signs out every other device; this one keeps going on a new session.
 */
export function ProfilePage() {
  const { user } = useAuth();
  if (!user) return null;
  return (
    <main className="page narrow">
      <header className="bar">
        <h1>Profile</h1>
        <Link to="/" className="button">
          Back to lobby
        </Link>
      </header>
      <dl className="facts">
        <dt>Username</dt>
        <dd>{user.username}</dd>
      </dl>
      <PlayerStats />
      <AvatarForm current={user.avatarConfig} />
      {themeChoiceAvailable() && <AppearanceForm />}
      <DisplayNameForm current={user.displayName} />
      <PasswordForm />
      <PassphraseForm />
    </main>
  );
}

const THEMES: { value: ThemePreference; label: string }[] = [
  { value: 'system', label: 'Device' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

/**
 * Light or dark for this device only (localStorage, not the account). Applies at once. Only shown
 * when theme-init.js has loaded, since that script applies and saves the choice.
 */
function AppearanceForm() {
  const [theme, setTheme] = useThemePreference();
  return (
    <CollapsiblePanel storageId="profile-appearance" title="Appearance">
      <fieldset className="toggle">
        <legend>Theme</legend>
        {THEMES.map(({ value, label }) => (
          <button
            key={value}
            type="button"
            aria-pressed={theme === value}
            className={theme === value ? 'selected' : undefined}
            onClick={() => setTheme(value)}
          >
            {label}
          </button>
        ))}
      </fieldset>
      <p className="hint">
        {theme === 'system'
          ? "Device: follows your phone or computer's light or dark setting."
          : 'Saved on this device only. Other devices keep their own setting.'}
      </p>
    </CollapsiblePanel>
  );
}

function Saved({ text }: { text: string | null }) {
  return text ? (
    <p className="notice" role="status">
      {text}
    </p>
  ) : null;
}

function FormError({ error }: { error: string | null }) {
  return error ? (
    <p className="error" role="alert">
      {error}
    </p>
  ) : null;
}

const sameAvatar = (a: AvatarConfig, b: AvatarConfig) =>
  a.head === b.head &&
  a.skin === b.skin &&
  a.face === b.face &&
  a.hair === b.hair &&
  (a.hairColor ?? DEFAULT_HAIR_COLOR) === (b.hairColor ?? DEFAULT_HAIR_COLOR);

/**
 * The current avatar, and the picker behind "Change avatar". Saving sends the whole config; the
 * new avatar shows here straight away, and to others on their next snapshot (no broadcast).
 */
function AvatarForm({ current }: { current: AvatarConfig }) {
  const [editing, setEditing] = useState(false);
  const [saved, setSaved] = useState<string | null>(null);

  return (
    <CollapsiblePanel storageId="profile-avatar" title="Avatar">
      {editing ? (
        <AvatarEditor
          current={current}
          onCancel={() => setEditing(false)}
          onSaved={() => {
            setEditing(false);
            setSaved('Avatar saved. Other players see it the next time their lobby or room refreshes.');
          }}
        />
      ) : (
        <div className="stack">
          <Avatar config={current} size={AVATAR_SIZE.profile} label="Your avatar" />
          <Saved text={saved} />
          <button
            type="button"
            onClick={() => {
              setSaved(null);
              setEditing(true);
            }}
          >
            Change avatar
          </button>
        </div>
      )}
    </CollapsiblePanel>
  );
}

/**
 * Mounted afresh each time the picker opens, so a draft or an error from an earlier attempt
 * never carries over. If saving fails, the saved avatar stays as it was and the draft is kept
 * so the player can retry.
 */
function AvatarEditor({ current, onCancel, onSaved }: { current: AvatarConfig; onCancel(): void; onSaved(): void }) {
  const { updateProfile } = useAuth();
  const [draft, setDraft] = useState<AvatarConfig>(() => ({ ...current }));
  const { busy, error, fields, onSubmit } = useSubmit(async () => {
    await updateProfile({ avatarConfig: draft });
    onSaved();
  });

  return (
    <form onSubmit={onSubmit} className="stack" noValidate>
      <AvatarPicker value={draft} onChange={setDraft} disabled={busy} error={fields.avatarConfig} />
      <FormError error={error} />
      <div className="actions">
        <button type="button" onClick={onCancel} disabled={busy}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={busy || sameAvatar(draft, current)}>
          {busy ? 'Saving…' : 'Save avatar'}
        </button>
      </div>
    </form>
  );
}

function DisplayNameForm({ current }: { current: string }) {
  const { updateProfile } = useAuth();
  const [displayName, setDisplayName] = useState(current);
  const [saved, setSaved] = useState<string | null>(null);
  const { busy, error, fields, onSubmit } = useSubmit(
    async () => {
      setSaved(null);
      const me = await updateProfile({ displayName: displayName.trim() });
      setDisplayName(me.displayName);
      setSaved('Display name saved.');
    },
    () => errorsOf({ displayName: (!displayName.trim() || displayName.trim().length > 64) && 'Must be 1–64 characters.' }),
  );

  return (
    <CollapsiblePanel storageId="profile-display-name" title="Display name">
      <form onSubmit={onSubmit} className="stack" noValidate>
        <Field
          label="Display name"
          value={displayName}
          onChange={(v) => {
            setDisplayName(v);
            setSaved(null);
          }}
          error={fields.displayName}
          hint="What other players see."
          autoComplete="nickname"
          maxLength={64}
          required
        />
        <FormError error={error} />
        <Saved text={saved} />
        <button type="submit" className="primary" disabled={busy || displayName.trim() === current}>
          {busy ? 'Saving…' : 'Save display name'}
        </button>
      </form>
    </CollapsiblePanel>
  );
}

const SIGNED_OUT_ELSEWHERE = 'Any other devices have been signed out.';

function PasswordForm() {
  const { updateProfile } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saved, setSaved] = useState<string | null>(null);
  const { busy, error, fields, onSubmit } = useSubmit(
    async () => {
      setSaved(null);
      await updateProfile({ currentPassword, password });
      setCurrentPassword('');
      setPassword('');
      setConfirm('');
      setSaved(`Password changed. ${SIGNED_OUT_ELSEWHERE}`);
    },
    () =>
      errorsOf({
        currentPassword: !currentPassword && 'Required.',
        password: secretError(password) || (password === currentPassword && 'Must differ from your current password.'),
        confirm: confirm !== password && 'Passwords do not match.',
      }),
  );

  return (
    <CollapsiblePanel storageId="profile-password" title="Password">
      <form onSubmit={onSubmit} className="stack" noValidate>
        <Field
          label="Current password"
          type="password"
          value={currentPassword}
          onChange={setCurrentPassword}
          error={fields.currentPassword}
          autoComplete="current-password"
          required
        />
        <Field
          label="New password"
          type="password"
          value={password}
          onChange={setPassword}
          error={fields.password}
          hint="At least 8 characters."
          autoComplete="new-password"
          required
        />
        <Field
          label="Confirm new password"
          type="password"
          value={confirm}
          onChange={setConfirm}
          error={fields.confirm}
          autoComplete="new-password"
          required
        />
        <FormError error={error} />
        <Saved text={saved} />
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Change password'}
        </button>
      </form>
    </CollapsiblePanel>
  );
}

function PassphraseForm() {
  const { updateProfile } = useAuth();
  const [currentPassword, setCurrentPassword] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [saved, setSaved] = useState<string | null>(null);
  const { busy, error, fields, onSubmit } = useSubmit(
    async () => {
      setSaved(null);
      await updateProfile({ currentPassword, recoveryPassphrase: passphrase });
      setCurrentPassword('');
      setPassphrase('');
      setConfirm('');
      setSaved(`Recovery passphrase changed. ${SIGNED_OUT_ELSEWHERE}`);
    },
    () =>
      errorsOf({
        currentPassword: !currentPassword && 'Required.',
        recoveryPassphrase:
          secretError(passphrase) || (passphrase === currentPassword && 'Must be different from your password.'),
        confirm: confirm !== passphrase && 'Passphrases do not match.',
      }),
  );

  return (
    <CollapsiblePanel storageId="profile-recovery-passphrase" title="Recovery passphrase">
      <p className="muted">Used to reset your password if you forget it. There is no email reset.</p>
      <form onSubmit={onSubmit} className="stack" noValidate>
        <Field
          label="Current password"
          type="password"
          value={currentPassword}
          onChange={setCurrentPassword}
          error={fields.currentPassword}
          autoComplete="current-password"
          required
        />
        <Field
          label="New recovery passphrase"
          type="password"
          value={passphrase}
          onChange={setPassphrase}
          error={fields.recoveryPassphrase}
          hint="At least 8 characters."
          autoComplete="off"
          required
        />
        <Field
          label="Confirm new recovery passphrase"
          type="password"
          value={confirm}
          onChange={setConfirm}
          error={fields.confirm}
          autoComplete="off"
          required
        />
        <FormError error={error} />
        <Saved text={saved} />
        <button type="submit" className="primary" disabled={busy}>
          {busy ? 'Saving…' : 'Change recovery passphrase'}
        </button>
      </form>
    </CollapsiblePanel>
  );
}
