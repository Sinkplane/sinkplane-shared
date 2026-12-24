import { useState, useSyncExternalStore } from 'react';
import * as SecureStore from 'expo-secure-store';

type AsyncState<T> = [boolean, T | null];
type UseStateHook<T> = [AsyncState<T>, (value: T | null) => void];

interface StorageStore<T> {
  readonly key: string;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => AsyncState<T>;
  set: (value: T | null) => void;
}

export async function setStorageItemAsync<T>(key: string, value: T | null) {
  if (value == null) {
    await SecureStore.deleteItemAsync(key);
  } else {
    await SecureStore.setItemAsync(key, JSON.stringify(value));
  }
}

export async function getStorageItemAsync<T>(key: string): Promise<T | null> {
  try {
    const value = await SecureStore.getItemAsync(key);
    if (!value) {
      return null;
    }
    try {
      return JSON.parse(value) as T;
    } catch {
      return value as T;
    }
  } catch {
    return null;
  }
}

function createStorageStore<T>(key: string): StorageStore<T> {
  let state: AsyncState<T> = [true, null];
  let generation = 0;
  let started = false;
  const listeners = new Set<() => void>();

  const emit = (next: AsyncState<T>) => {
    state = next;
    listeners.forEach((listener) => listener());
  };

  const load = () => {
    const current = ++generation;
    void getStorageItemAsync<T>(key).then((value) => {
      if (generation === current && state[0]) {
        emit([false, value]);
      }
    });
  };

  return {
    key,
    subscribe(listener) {
      listeners.add(listener);
      if (!started) {
        started = true;
        load();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          generation += 1;
          started = false;
        }
      };
    },
    getSnapshot() {
      return state;
    },
    set(value) {
      generation += 1;
      emit([false, value]);
      void setStorageItemAsync(key, value);
    },
  };
}

export function useStorageState<T = string | null | undefined>(key: string): UseStateHook<T> {
  const [store, setStore] = useState<StorageStore<T>>(() => createStorageStore<T>(key));
  let activeStore = store;
  if (activeStore.key !== key) {
    activeStore = createStorageStore<T>(key);
    setStore(activeStore);
  }
  const state = useSyncExternalStore(
    activeStore.subscribe,
    activeStore.getSnapshot,
    activeStore.getSnapshot,
  );
  return [state, activeStore.set];
}
