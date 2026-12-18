import { useEffect, useRef, useSyncExternalStore } from 'react';
import { io, type Socket } from 'socket.io-client';

/** One socket.io connection per signed-in tab; the session cookie authenticates it (same origin). */
let socket: Socket | null = null;
const statusListeners = new Set<() => void>();
const notify = () => statusListeners.forEach((f) => f());

export function connectSocket(): Socket {
  if (socket) return socket;
  socket = io({ path: '/socket.io', transports: ['websocket'], withCredentials: true });
  socket.on('connect', notify);
  socket.on('disconnect', notify);
  socket.io.on('reconnect_attempt', notify);
  return socket;
}

export function disconnectSocket(): void {
  socket?.disconnect();
  socket = null;
  notify();
}

export function getSocket(): Socket | null {
  return socket;
}

/** Live-connection state for the live pill (design-lock §8.3 "Reconnecting"). */
export function useConnected(): boolean {
  return useSyncExternalStore(
    (cb) => {
      statusListeners.add(cb);
      return () => statusListeners.delete(cb);
    },
    () => socket?.connected ?? false,
  );
}

/** Subscribes to a server event while the component is mounted. The handler may change between renders. */
export function useSocketEvent<T>(event: string, handler: (payload: T) => void): void {
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => {
    const s = connectSocket();
    const fn = (p: T) => ref.current(p);
    s.on(event, fn);
    return () => {
      s.off(event, fn);
    };
  }, [event]);
}

/** Runs `fn` on every (re)connect, so a page re-fetches its snapshot after the live connection returns (§8.3). */
export function useOnReconnect(fn: () => void): void {
  const ref = useRef(fn);
  ref.current = fn;
  useEffect(() => {
    const s = connectSocket();
    const h = () => ref.current();
    s.on('connect', h);
    return () => {
      s.off('connect', h);
    };
  }, []);
}
