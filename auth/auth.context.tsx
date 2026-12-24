import { use, createContext, PropsWithChildren, useState, useSyncExternalStore } from 'react';

import { Creator } from '../types/creator-list.interface';
import { Subscription } from '../types/subscriptions.interface';
import { User } from '../types/user.interface';
import { getStorageItemAsync, setStorageItemAsync } from '../storage/useStorageState';
import { fetchSubscriptions } from './useGetSubscription';
import { fetchCreatorList } from './useGetCreatorList';
import { refreshAccessToken, isTokenExpiringSoon } from './tokenRefresh';
import { ApiStatusError, registerRefreshCallback, unregisterRefreshCallback } from './apiClient';

interface SignInParams {
  token: string;
  user: User;
  refreshToken?: string;
  tokenExpiration?: Date | string;
}

export interface AuthState {
  user?: User;
  subscriptions?: Subscription[];
  subscription?: Subscription;
  creators?: Creator[];
  creator?: Creator;
  token?: string | null;
  tokenExpiration?: string | null;
  refreshToken?: string | null;
  signIn: (params: SignInParams) => void;
  signOut: () => void;
  setSubscription: (subscription: Subscription) => void;
  setCreator: (creator: Creator) => void;
  isLoading: boolean;
  refreshSession: () => Promise<string | null>;
  /** Signed in, but the session couldn't be checked for lack of network (it is kept). */
  offline: boolean;
  /** Loads the subscriptions and creators again (clears `offline` when it works). */
  retry: () => Promise<void>;
}

const REFRESH_CHECK_INTERVAL_MS = 60 * 1000;
const REFRESH_BUFFER_MINUTES = 5;

const AuthContext = createContext<AuthState>({
  signIn: () => null,
  signOut: () => null,
  setSubscription: () => null,
  setCreator: () => null,
  isLoading: false,
  refreshSession: async () => null,
  offline: false,
  retry: async () => undefined,
});

/**
 * Whether the server rejected the session: it said no (400 / 401 / 403), or the account has no
 * subscriptions or creators. Anything else (no network: React Native's fetch throws a TypeError, Expo's
 * a FetchError; timeouts; 5xx) leaves the session as is.
 */
const rejectsSession = (err: unknown): boolean =>
  typeof err === 'string' || (err instanceof ApiStatusError && err.rejectsSession);

// Only a known, passed expiration counts (password-login sessions have none).
const hasExpired = (tokenExpiration: string | null | undefined): boolean =>
  !!tokenExpiration && new Date(tokenExpiration).getTime() <= Date.now();

function normalizeExpiration(tokenExpiration?: Date | string): string | null {
  if (typeof tokenExpiration === 'string') {
    return tokenExpiration;
  }
  if (tokenExpiration instanceof Date) {
    return tokenExpiration.toISOString();
  }
  return null;
}

function parseStoredUser(raw: unknown): User | undefined {
  if (!raw) {
    return undefined;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as User;
    } catch {
      return undefined;
    }
  }
  if (typeof raw === 'object') {
    return raw as User;
  }
  return undefined;
}

interface SessionStore {
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => AuthState;
}

function createSessionStore(): SessionStore {
  const listeners = new Set<() => void>();
  let active = false;
  let session = 0;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let isRefreshing = false;

  const clearRefreshTimer = () => {
    if (refreshTimer !== null) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
  };

  const emit = (patch: Partial<AuthState>) => {
    snapshot = { ...snapshot, ...patch };
    listeners.forEach((listener) => listener());
  };

  const clearCredentials = () => {
    session += 1;
    clearRefreshTimer();
    emit({
      isLoading: false,
      offline: false,
      token: undefined,
      user: undefined,
      refreshToken: undefined,
      tokenExpiration: undefined,
      subscriptions: undefined,
      subscription: undefined,
      creators: undefined,
      creator: undefined,
    });
    void setStorageItemAsync('fptoken', null);
    void setStorageItemAsync('fpuser', null);
    void setStorageItemAsync('fprefreshToken', null);
    void setStorageItemAsync('fptokenExpiration', null);
  };

  const handleFetchErr = (err?: unknown) => {
    console.error('[Auth] Error during data fetch:', err);
    // Offline is not signed out: keep the stored session unless it was rejected or has expired.
    if (!rejectsSession(err) && !hasExpired(snapshot.tokenExpiration)) {
      emit({ offline: true });
      return err;
    }
    clearCredentials();
    return err;
  };

  const fetchSubscriptionCreators = async (
    t: string,
    te?: string,
    isStale: () => boolean = () => false,
  ) => {
    const subscriptionsResult = await fetchSubscriptions(t, te);
    if (isStale()) return;
    if (!subscriptionsResult || subscriptionsResult.length === 0) {
      return handleFetchErr('No subscriptions found');
    }

    emit({
      subscriptions: subscriptionsResult,
      subscription: subscriptionsResult[0],
    });

    const creatorIds = subscriptionsResult.map((sub) => sub.creator);
    const creatorsListResult = await fetchCreatorList(t, te, creatorIds);
    if (isStale()) return;
    if (!creatorsListResult || creatorsListResult.length === 0) {
      return handleFetchErr('No creators found');
    }

    emit({
      creators: creatorsListResult,
      creator: creatorsListResult[0],
      offline: false,
    });
  };

  const startRefreshTimer = () => {
    clearRefreshTimer();
    if (!snapshot.token || !snapshot.refreshToken) {
      return;
    }
    refreshTimer = setInterval(() => {
      if (isTokenExpiringSoon(snapshot.tokenExpiration, REFRESH_BUFFER_MINUTES)) {
        console.info('[Auth] Token expiring soon, triggering proactive refresh');
        void refreshSession().catch((error) => {
          console.error('[Auth] Proactive refresh failed:', error);
        });
      }
    }, REFRESH_CHECK_INTERVAL_MS);
  };

  const refreshSession = async (): Promise<string | null> => {
    const currentRefreshToken = snapshot.refreshToken;
    if (!currentRefreshToken) {
      // eslint-disable-next-line no-console
      console.warn('[Auth] No refresh token available');
      return null;
    }

    if (isRefreshing) {
      console.info('[Auth] Refresh already in progress');
      return snapshot.token ?? null;
    }

    const currentSession = session;
    const isStale = () => session !== currentSession;
    isRefreshing = true;
    console.info('[Auth] Refreshing access token...');

    try {
      const result = await refreshAccessToken(currentRefreshToken);
      if (isStale()) return null;

      const newExpiration = new Date(Date.now() + result.expiresIn * 1000).toISOString();
      const nextRefreshToken =
        result.refreshToken && result.refreshToken !== currentRefreshToken
          ? result.refreshToken
          : currentRefreshToken;

      emit({
        token: result.accessToken,
        tokenExpiration: newExpiration,
        refreshToken: nextRefreshToken,
      });
      void setStorageItemAsync('fptoken', result.accessToken);
      void setStorageItemAsync('fptokenExpiration', newExpiration);
      if (nextRefreshToken !== currentRefreshToken) {
        void setStorageItemAsync('fprefreshToken', nextRefreshToken);
      }

      startRefreshTimer();
      console.info('[Auth] Token refreshed successfully, expires at:', newExpiration);
      return result.accessToken;
    } catch (error) {
      if (!isStale()) {
        console.error('[Auth] Token refresh failed:', error);
        handleFetchErr(error);
      }
      return null;
    } finally {
      isRefreshing = false;
    }
  };

  const retry = async () => {
    const currentToken = snapshot.token;
    if (!currentToken) return;
    const currentSession = session;
    const isStale = () => session !== currentSession;
    try {
      await fetchSubscriptionCreators(currentToken, snapshot.tokenExpiration || undefined, isStale);
    } catch (error) {
      if (!isStale()) handleFetchErr(error);
    }
  };

  const signIn = async ({ token: t, user: u, tokenExpiration: tE, refreshToken: rT }: SignInParams) => {
    const currentSession = ++session;
    const isStale = () => session !== currentSession;
    const safeExpiration = normalizeExpiration(tE);

    console.info('[Auth] Signing in user:', u);
    emit({
      token: t,
      user: u,
      tokenExpiration: safeExpiration ?? undefined,
      ...(rT ? { refreshToken: rT } : {}),
      offline: false,
    });
    void setStorageItemAsync('fptoken', t);
    void setStorageItemAsync('fpuser', JSON.stringify(u));
    void setStorageItemAsync('fptokenExpiration', safeExpiration);
    if (rT) {
      void setStorageItemAsync('fprefreshToken', rT);
    }
    startRefreshTimer();

    try {
      await fetchSubscriptionCreators(t, safeExpiration ?? undefined, isStale);
    } catch (error) {
      if (!isStale()) {
        console.error('[Auth] Error during sign-in:', error);
        handleFetchErr(error);
      }
    } finally {
      if (!isStale()) {
        emit({ isLoading: false });
      }
    }
  };

  const signOut = () => {
    clearCredentials();
  };

  const setSubscription = (next: Subscription) => {
    emit({ subscription: next });
  };

  const setCreator = (next: Creator) => {
    emit({ creator: next });
  };

  const bootstrap = async () => {
    const currentSession = ++session;
    const isStale = () => session !== currentSession;
    registerRefreshCallback(refreshSession);

    const [token, tokenExpiration, refreshToken, rawUser] = await Promise.all([
      getStorageItemAsync<string>('fptoken'),
      getStorageItemAsync<string>('fptokenExpiration'),
      getStorageItemAsync<string>('fprefreshToken'),
      getStorageItemAsync<unknown>('fpuser'),
    ]);
    if (isStale()) return;

    if (!token) {
      emit({
        user: undefined,
        subscriptions: undefined,
        subscription: undefined,
        creators: undefined,
        creator: undefined,
        token: null,
        tokenExpiration: null,
        refreshToken: null,
        isLoading: false,
      });
      return;
    }

    emit({
      token,
      tokenExpiration,
      refreshToken,
      user: parseStoredUser(rawUser),
    });
    startRefreshTimer();

    let activeToken = token;
    let activeExpiration = tokenExpiration ?? undefined;

    if (refreshToken && isTokenExpiringSoon(tokenExpiration, REFRESH_BUFFER_MINUTES)) {
      console.info('[Auth] Token already expiring soon on load, refreshing immediately');
      await refreshSession();
      if (isStale()) return;
      if (!snapshot.token) {
        emit({ isLoading: false });
        return;
      }
      activeToken = snapshot.token;
      activeExpiration = snapshot.tokenExpiration ?? undefined;
    }

    try {
      console.info('[Auth] Starting to fetch data...');
      await fetchSubscriptionCreators(activeToken, activeExpiration, isStale);
    } catch (error) {
      if (!isStale()) handleFetchErr(error);
    } finally {
      if (!isStale()) {
        emit({ isLoading: false });
      }
    }
  };

  let snapshot: AuthState = {
    signIn,
    signOut,
    setSubscription,
    setCreator,
    isLoading: true,
    refreshSession,
    offline: false,
    retry,
  };

  return {
    subscribe(listener) {
      listeners.add(listener);
      if (!active) {
        active = true;
        void bootstrap();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          active = false;
          session += 1;
          clearRefreshTimer();
          unregisterRefreshCallback();
        }
      };
    },
    getSnapshot() {
      return snapshot;
    },
  };
}

// This hook can be used to access the user info.
export function useSession() {
  const value = use(AuthContext);
  if (!value) {
    throw new Error('useSession must be wrapped in a <SessionProvider />');
  }

  return value;
}

export function SessionProvider({ children }: PropsWithChildren) {
  const [store] = useState(createSessionStore);
  const auth = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);

  return <AuthContext value={auth}>{children}</AuthContext>;
}
