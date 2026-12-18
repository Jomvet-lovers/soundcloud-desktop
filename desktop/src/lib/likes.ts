import type { QueryClient } from '@tanstack/react-query';
import { useCallback, useSyncExternalStore } from 'react';
import { useAuthStore } from '../stores/auth';
import type { Track } from '../stores/player';
import { recordEvent } from './events';

interface PagedTracks {
  collection: Track[];
  page: number;
  page_size: number;
  has_more: boolean;
}

/* ── Global liked URNs store ─────────────────────────────── */

const _likedUrns = new Map<string, boolean>();
/** Per-URN listeners: toggling one track's like only wakes its own buttons
 *  instead of every LikeButton mounted on the page. */
const _urnListeners = new Map<string, Set<() => void>>();
/** Listeners that need any change (kept for whole-map resets). */
const _globalListeners = new Set<() => void>();

function notifyUrn(urn: string) {
  const set = _urnListeners.get(urn);
  if (set) for (const l of set) l();
  for (const l of _globalListeners) l();
}

function notifyAll() {
  for (const set of _urnListeners.values()) for (const l of set) l();
  for (const l of _globalListeners) l();
}

/** Sync liked URNs from loaded liked tracks (called on every useLikedTracks data change) */
export function initLikedUrns(tracks: Track[]) {
  const changed: string[] = [];
  for (const t of tracks) {
    if (!_likedUrns.has(t.urn)) {
      _likedUrns.set(t.urn, true);
      changed.push(t.urn);
    }
  }
  if (changed.length === 0) return;
  for (const urn of changed) {
    const set = _urnListeners.get(urn);
    if (set) for (const l of set) l();
  }
  for (const l of _globalListeners) l();
}

/** Forget the current account's like state (account switch / sign-out). */
export function resetLikedUrns() {
  _likedUrns.clear();
  notifyAll();
}

/** Set like status for a track URN. No-op (and no listeners woken) when the
 *  state already matches — every LikeButton seeds itself on mount, so without
 *  this a page of liked rows triggered an O(n²) notify storm. */
export function setLikedUrn(urn: string, liked: boolean) {
  if (liked) {
    if (_likedUrns.has(urn)) return;
    _likedUrns.set(urn, true);
  } else {
    if (!_likedUrns.has(urn)) return;
    _likedUrns.delete(urn);
  }
  notifyUrn(urn);
}

/** Check if a track URN is liked */
export function isUrnLiked(urn: string): boolean {
  return _likedUrns.has(urn);
}

/** Subscribe a listener to like-status changes for one URN (and global resets). */
export function subscribeLikedUrn(urn: string, cb: () => void): () => void {
  let set = _urnListeners.get(urn);
  if (!set) {
    set = new Set();
    _urnListeners.set(urn, set);
  }
  set.add(cb);
  _globalListeners.add(cb);
  return () => {
    set.delete(cb);
    if (set.size === 0) _urnListeners.delete(urn);
    _globalListeners.delete(cb);
  };
}

/** React hook — subscribes to like status for a specific URN */
export function useLiked(urn: string): boolean {
  const subscribe = useCallback((cb: () => void) => subscribeLikedUrn(urn, cb), [urn]);
  return useSyncExternalStore(subscribe, () => _likedUrns.has(urn));
}

/* ── Liked-tracks counter ───────────────────────────────── */

interface UserLikeCounters {
  likes_count?: number | null;
  public_favorites_count?: number | null;
}

export function likedTracksCount(user: UserLikeCounters | null | undefined): number | undefined {
  return user?.likes_count ?? user?.public_favorites_count ?? undefined;
}

/* ── Optimistic toggle (TanStack Query cache) ───────────── */

export function optimisticToggleLike(qc: QueryClient, track: Track, nowLiked: boolean) {
  // Update global liked URNs
  setLikedUrn(track.urn, nowLiked);

  // Record like event for SoundWave taste model (only on positive transition)
  if (nowLiked) recordEvent('like', track.urn);

  // Update favorites count in auth store
  const { user } = useAuthStore.getState();
  if (user) {
    const delta = nowLiked ? 1 : -1;
    useAuthStore.setState({
      user:
        user.likes_count != null
          ? { ...user, likes_count: user.likes_count + delta }
          : { ...user, public_favorites_count: (user.public_favorites_count ?? 0) + delta },
    });
  }

  // Update all liked tracks infinite queries
  qc.setQueriesData<{ pages: PagedTracks[]; pageParams: unknown[] }>(
    { queryKey: ['me', 'likes', 'tracks'] },
    (old) => {
      if (!old?.pages) return old;
      if (nowLiked) {
        const pages = [...old.pages];
        pages[0] = {
          ...pages[0],
          collection: [track, ...pages[0].collection.filter((t) => t.urn !== track.urn)],
        };
        return { ...old, pages };
      }
      return {
        ...old,
        pages: old.pages.map((page) => ({
          ...page,
          collection: page.collection.filter((t) => t.urn !== track.urn),
        })),
      };
    },
  );

  // Update single track query
  qc.setQueryData<Track>(['track', track.urn], (old) => {
    if (!old) return old;
    return { ...old, user_favorite: nowLiked };
  });

  // Delayed refetch for single track (eventual consistency).
  // Liked tracks list is NOT invalidated — the optimistic cache update above
  // is already correct, and SC API is eventually consistent so early refetch
  // would overwrite optimistic data with stale results.
  setTimeout(() => {
    qc.invalidateQueries({ queryKey: ['track', track.urn], exact: true });
  }, 5000);
}
