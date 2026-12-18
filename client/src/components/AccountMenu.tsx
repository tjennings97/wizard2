import { useCallback, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useAuth } from '../context/AuthContext';
import { AVATAR_SIZE, Avatar } from './Avatar';
import { Menu } from './Menu';
import { BookIcon, RulesDialog } from './Rules';

/**
 * The account menu at the right of the lobby header: your avatar (and, from 480px, your name)
 * opens a list with Profile, Rules, Admin (admins only) and Log out, so the header stays on one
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
