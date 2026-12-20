import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { apiClient } from '../api/client';
import {
  login as apiLogin,
  logout as apiLogout,
  type AuthUser,
} from '../api/auth';

// Auth is session based on the server, but the SPA still needs to remember
// "am I logged in" across reloads. The session cookie is HttpOnly and not
// readable from JS, so we persist a lightweight copy of the user object in
// localStorage purely as a UI hint. The API client renews an expired access
// session; a rejected refresh clears this hint and returns the UI to login.

const STORAGE_KEY = 'hmdm.admin.user';

interface AuthContextValue {
  user: AuthUser | null;
  isAuthenticated: boolean;
  signIn: (username: string, password: string) => Promise<AuthUser>;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function loadStoredUser(): AuthUser | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as AuthUser) : null;
  } catch {
    return null;
  }
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<AuthUser | null>(loadStoredUser);

  useEffect(() => {
    const expired = () => {
      setUser(null);
      try { localStorage.removeItem(STORAGE_KEY); } catch { /* non-fatal */ }
    };
    window.addEventListener('mdmesh-session-expired', expired);
    return () => window.removeEventListener('mdmesh-session-expired', expired);
  }, []);

  const userId = user?.passwordReset || user?.twoFactor ? undefined : user?.id;
  useEffect(() => {
    if (userId == null) return;
    let active = true;
    const refreshUser = () => {
      void apiClient.get<AuthUser>('/private/users/current').then((current) => {
        if (!active || !current || current.id !== userId) return;
        setUser(current);
        try { localStorage.setItem(STORAGE_KEY, JSON.stringify(current)); } catch { /* non-fatal */ }
      }).catch(() => undefined);
    };
    refreshUser();
    window.addEventListener('focus', refreshUser);
    return () => {
      active = false;
      window.removeEventListener('focus', refreshUser);
    };
  }, [userId]);

  const signIn = useCallback(async (username: string, password: string) => {
    const u = await apiLogin(username, password);
    setUser(u);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(u));
    } catch {
      /* storage may be unavailable; non-fatal */
    }
    return u;
  }, []);

  const signOut = useCallback(async () => {
    await apiLogout();
    setUser(null);
    try {
      localStorage.removeItem(STORAGE_KEY);
    } catch {
      /* non-fatal */
    }
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({ user, isAuthenticated: user !== null, signIn, signOut }),
    [user, signIn, signOut],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return ctx;
}
