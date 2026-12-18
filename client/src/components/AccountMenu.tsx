import { useCallback, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { AVATAR_SIZE, Avatar } from './Avatar';
import { Menu } from './Menu';
import { BookIcon, RulesDialog } from './Rules';

/**
 * The account menu at the right of the lobby header: your avatar (and, from 480px, your name)
 * opens a list with Profile, Rules, Play the tutorial, Admin (admins only) and Log out, so the header stays on one
 * row on a phone (docs/product/ui-ux-flows.md, Flow 2). Same menu as the game's ⋯ (Menu).
 */
export function AccountMenu() {
  const { user, logout } = useAuth();
  const [rules, setRules] = useState(false);
  const button = useRef<HTMLButtonElement>(null);
  const closeRules = useCallback(() => {
    setRules(false);
    button.current?.focus();
  }, []);
  const name = user?.displayName ?? '';

  return (
    <>
      <Menu
        label={`Account menu: ${name}`}
        buttonRef={button}
        toggleClassName="account-toggle"
        toggle={
          <>
            <Avatar config={user?.avatarConfig} size={AVATAR_SIZE.header} />
            <span className="profile-name" aria-hidden="true">
              {name}
            </span>
          </>
        }
      >
        {(close) => (
          <>
            <p className="menu-info">Signed in as {name}</p>
            <Link to="/profile" className="button ghost" onClick={close}>
              Profile
            </Link>
            <button
              type="button"
              className="ghost"
              aria-haspopup="dialog"
              onClick={() => {
                close();
                setRules(true);
              }}
            >
              <BookIcon />
              Rules
            </button>
            <Link to="/demo" className="button ghost" onClick={close}>
              <CapIcon />
              Play the tutorial
            </Link>
            {user?.role === 'admin' && (
              <Link to="/admin" className="button ghost" onClick={close}>
                Admin
              </Link>
            )}
            <button
              type="button"
              className="ghost menu-split"
              onClick={() => {
                close();
                void logout();
              }}
            >
              Log out
            </button>
          </>
        )}
      </Menu>
      {rules && <RulesDialog onClose={closeRules} />}
    </>
  );
}

/** A graduation cap, for the tutorial. */
function CapIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true">
      <path d="M2 9l10-5 10 5-10 5L2 9z" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="M6 11v5c0 1.5 3 3 6 3s6-1.5 6-3v-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
    </svg>
  );
}
