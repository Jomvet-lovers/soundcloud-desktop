import {
  type DefaultError,
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  type QueryKey,
  type UseInfiniteQueryResult,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { listen } from '@tauri-apps/api/event';
import { useEffect, useMemo, useRef } from 'react';
import type { Track } from '../stores/player';
import type { SearchSort } from '../stores/searchPrefs';
import { getAllLikesPromise, setAllLikesPromise } from './all-likes-cache';
import { api } from './api';
import { confirmHistory, mergeHistory, scTrackIdSet, usePendingHistory } from './history-pending';
import { initLikedUrns } from './likes';
import { offlineGeneration, rememberLikedTracks, rememberTracks } from './offline-index';
import { fetchRelatedTracks } from './related';
import { toastWriteError } from './write-error';

/* ── Types ─────────────────────────────────────────────────────── */

export type FeedOrigin = Track & {
  track_count?: number;
  set_type?: string;
  /** SoundCloud names the set type (`album`, `ep`, `single`, …) in `set_type`
   *  on `/stream` payloads but `playlist_type` on `/playlists` ones — the feed
   *  card wants the latter, so callers fall through to `set_type`. */
  playlist_type?: string;
  tracks?: Track[];
};

export interface PagedResponse<T> {
  collection: T[];
  page: number;
  page_size: number;
  has_more: boolean;
}

/** Page envelope with an opaque cursor for the next page. */
export interface CursorPage<T> extends PagedResponse<T> {
  next_cursor?: string | null;
}

export interface CatalogArtist {
  id: string;
  name: string;
  avatar_url?: string;
  [key: string]: unknown;
}

export interface CatalogAlbum {
  id: string;
  title: string;
  cover_url?: string;
  /** SC albums are playlists: they carry their own artwork, an embedded
   *  tracks array and the owner, used for the cover fallback chain. */
  artwork_url?: string | null;
  tracks?: { artwork_url?: string | null }[];
  user?: { avatar_url?: string | null } | null;
  [key: string]: unknown;
}

type TrackPage = PagedResponse<Track>;

export interface Comment {
  id: number;
  urn: string;
  body: string;
  created_at: string;
  timestamp: number | null;
  track_id: number;
  user: {
    id: number;
    urn: string;
    username: string;
    avatar_url: string | null;
    permalink_url: string;
  };
  /** Local write state while it is being synced to SoundCloud. */
  sync?: 'pending' | 'failed' | 'synced';
}

export interface Playlist {
  kind?: 'playlist' | 'album' | 'ep' | 'single' | 'compilation';
  id: number;
  urn: string;
  title: string;
  permalink_url?: string;
  description: string | null;
  duration: number;
  artwork_url: string | null;
  genre: string;
  tag_list: string;
  track_count: number;
  likes_count?: number;
  repost_count?: number;
  release_year?: number;
  release_date?: string;
  label_name?: string;
  created_at: string;
  last_modified: string;
  sharing: string;
  playlist_type: string;
  user_favorite?: boolean;
  tracks: Track[];
  user: {
    id: number;
    urn: string;
    username: string;
    avatar_url: string;
    permalink_url?: string;
    followers_count?: number;
    track_count?: number;
  };
}

export interface SCUser {
  id: number;
  urn: string;
  username: string;
  avatar_url: string;
  permalink_url?: string;
  followers_count?: number;
  followings_count?: number;
  track_count?: number;
  city?: string | null;
  /// Backend now emits `country_code` (ISO-2). We keep legacy `country`
  /// for compatibility with old SC payloads.
  country_code?: string | null;
  country?: string | null;
}

export interface UserProfile extends SCUser {
  permalink: string;
  created_at: string;
  last_modified: string;
  first_name: string;
  last_name: string;
  full_name: string;
  description: string | null;
  country: string | null;
  public_favorites_count: number;
  reposts_count: number;
  plan: string;
  website_title: string | null;
  website: string | null;
  comments_count: number;
  online: boolean;
  likes_count: number;
  playlist_count: number;
}

export interface WebProfile {
  id: number;
  kind: string;
  service: string;
  title: string;
  url: string;
  username?: string;
}

const SHORT_CACHE_MS = 1000 * 60 * 2;
const MEDIUM_CACHE_MS = 1000 * 60 * 5;
const SEARCH_CACHE_MS = 1000 * 60 * 2;
const INFINITE_GC_MS = 1000 * 60 * 3;

/**
 * Cold endpoints (tracks/playlists/likes/user followings, /me/*) live in our
 * DB and are refreshed by the backend's SWR cron without frontend involvement.
 * tanstack-query must not fire a refetch on every mount — the backend will hand
 * out the cold copy instantly anyway. We rely on explicit invalidates from
 * mutations (like/unlike/follow/playlist updates).
 */
const COLD_CACHE_MS = Number.POSITIVE_INFINITY;

/** Page size for the profile likes pagination (page-based, not infinite). */
const USER_LIKES_PAGE_SIZE = 30;

/* ── Helpers ───────────────────────────────────────────────────── */

function flattenCollectionPages<T>(pages: Array<{ collection: T[] }> | undefined): T[] {
  if (!pages) return [];
  const items: T[] = [];
  for (const page of pages) {
    if (!page?.collection) continue;
    items.push(...page.collection);
  }
  return items;
}

export function dedupeByKey<T, K>(items: T[], getKey: (item: T) => K): T[] {
  const seen = new Set<K>();
  const unique: T[] = [];
  for (const item of items) {
    const key = getKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(item);
  }
  return unique;
}

export function dedupeByUrn<T extends { urn: string }>(items: T[]): T[] {
  return dedupeByKey(items, (item) => item.urn);
}

interface PagedQueryOptions<T> {
  queryKey: QueryKey;
  /** Builds the URL for a given page index. limit and page are appended automatically. */
  url: (page: number, limit: number) => string;
  limit?: number;
  staleTime?: number;
  gcTime?: number;
  enabled?: boolean;
  maxPages?: number;
  /** Auto-fetch all pages until exhausted. Use sparingly. */
  autoFetchAll?: boolean;
  dedupe?: (item: T) => string;
  /** Refetch when a mounted component subscribes (default false: lists only
   *  refresh on explicit invalidates from mutations). */
  refetchOnMount?: boolean | 'always';
}

type PagedQueryResult<T> = UseInfiniteQueryResult<
  InfiniteData<PagedResponse<T>, number>,
  DefaultError
> & { items: T[] };

/**
 * Unified page-based useInfiniteQuery helper. The backend returns
 * { collection, page, page_size, has_more } — enough for pagination.
 */
function usePagedQuery<T>(opts: PagedQueryOptions<T>): PagedQueryResult<T> {
  const limit = opts.limit ?? 30;
  const query = useInfiniteQuery<
    PagedResponse<T>,
    DefaultError,
    InfiniteData<PagedResponse<T>, number>,
    QueryKey,
    number
  >({
    queryKey: opts.queryKey,
    queryFn: ({ pageParam }) => api<PagedResponse<T>>(opts.url(pageParam, limit)),
    initialPageParam: 0,
    getNextPageParam: (last) => (last.has_more ? last.page + 1 : undefined),
    staleTime: opts.staleTime,
    gcTime: opts.gcTime ?? INFINITE_GC_MS,
    maxPages: opts.maxPages,
    enabled: opts.enabled,
    // Lists refresh only on explicit invalidates from mutations. Remount/
    // reconnect must not re-pull the whole infinite query: for SC cursor feeds
    // it re-walks a shifted cursor and shuffles the results. Focus refetch is
    // already off globally in query-client. A few cold lists (playlist tracks)
    // may ask for refetchOnMount — their staleTime is infinite, so no invalidate
    // means no extra requests.
    refetchOnMount: opts.refetchOnMount ?? false,
    refetchOnReconnect: false,
  });

  // biome-ignore lint/correctness/useExhaustiveDependencies: opts.autoFetchAll is stable, query is captured
  useEffect(() => {
    if (!opts.autoFetchAll) return;
    if (query.hasNextPage && !query.isFetchingNextPage) {
      query.fetchNextPage();
    }
  }, [opts.autoFetchAll, query.hasNextPage, query.isFetchingNextPage, query.data]);

  const items = useMemo(() => {
    const flat = flattenCollectionPages(query.data?.pages);
    return opts.dedupe ? dedupeByKey(flat, opts.dedupe) : flat;
  }, [query.data, opts.dedupe]);

  return Object.assign(query, { items }) as PagedQueryResult<T>;
}

function pagedUrl(base: string, page: number, limit: number, extra?: string): string {
  const sep = base.includes('?') ? '&' : '?';
  const params = `limit=${limit}&page=${page}${extra ? `&${extra}` : ''}`;
  return `${base}${sep}${params}`;
}

/* ── History ───────────────────────────────────────────────────── */

export interface HistoryEntry {
  id: string;
  scTrackId: string;
  title: string;
  artistName: string;
  artistUrn: string | null;
  artworkUrl: string | null;
  duration: number;
  playedAt: string;
}

export function useHistory(limit = 50) {
  const query = useInfiniteQuery({
    queryKey: ['history'],
    queryFn: async ({ pageParam }) => {
      const cursor = pageParam ? `&cursor=${encodeURIComponent(pageParam)}` : '';
      return api<{ collection: HistoryEntry[]; next_cursor: string | null }>(
        `/history?limit=${limit}${cursor}`,
      );
    },
    initialPageParam: undefined as string | undefined,
    gcTime: INFINITE_GC_MS,
    maxPages: 8,
    // SoundCloud paging hands back the next page's query string (from/offset);
    // the local offline fallback returns null and stops here.
    getNextPageParam: (last) => last.next_cursor ?? undefined,
    // The tab merges tracks that were just played from usePendingHistory, so a
    // short cache only removes the refetch (and the loading flash) per open.
    staleTime: 60_000,
  });

  const scEntries = useMemo(() => flattenCollectionPages(query.data?.pages), [query.data]);
  const pending = usePendingHistory();
  // Drop provisional entries once SC confirms them.
  useEffect(() => {
    confirmHistory(scTrackIdSet(scEntries));
  }, [scEntries]);
  const entries = useMemo(() => mergeHistory(scEntries, pending), [scEntries, pending]);

  return { entries, ...query };
}

/* ── Liked tracks ──────────────────────────────────────────────── */

/** Page size of the liked-tracks walk. */
const LIKED_PAGE_SIZE = 30;

/**
 * One page of the signed-in user's liked tracks.
 *
 * SoundCloud's `track_likes` is cursor-paged: a numeric `offset` is rejected
 * past the first page ("invalid cursor format"), so the next page is addressed
 * by the `next_cursor` the backend echoes from `next_href` — the same contract
 * the profile likes tab uses.
 */
export function fetchLikedTracksPage(
  cursor: string | null,
  limit = LIKED_PAGE_SIZE,
): Promise<CursorPage<Track>> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return api<CursorPage<Track>>(`/me/likes/tracks?${params.toString()}`);
}

/** One cursor page of the signed-in user's liked playlists (`playlist_likes`). */
export function fetchLikedPlaylistsPage(
  cursor: string | null,
  limit = LIKED_PAGE_SIZE,
): Promise<CursorPage<Playlist>> {
  const params = new URLSearchParams({ limit: String(limit) });
  if (cursor) params.set('cursor', cursor);
  return api<CursorPage<Playlist>>(`/me/likes/playlists?${params.toString()}`);
}

export function useLikedTracks(limit = LIKED_PAGE_SIZE) {
  const query = useInfiniteQuery<
    CursorPage<Track>,
    DefaultError,
    InfiniteData<CursorPage<Track>, string | null>,
    QueryKey,
    string | null
  >({
    queryKey: ['me', 'likes', 'tracks', limit],
    queryFn: ({ pageParam }) => fetchLikedTracksPage(pageParam, limit),
    initialPageParam: null,
    // SoundCloud keeps a `next_href` on the last page and following it yields an
    // empty page, so an empty page ends the walk — otherwise the sentinel would
    // re-request that cursor forever.
    getNextPageParam: (last) =>
      (last.collection ?? []).length > 0 ? (last.next_cursor ?? undefined) : undefined,
    staleTime: COLD_CACHE_MS,
    gcTime: INFINITE_GC_MS,
    refetchOnMount: false,
    refetchOnReconnect: false,
  });

  const tracks = useMemo(
    // A like recorded while the walk runs shifts the cursor's window, so pages
    // can overlap; the list is keyed by urn and duplicates would double-render.
    () => dedupeByUrn(query.data?.pages.flatMap((p) => p.collection ?? []) ?? []),
    [query.data],
  );

  useEffect(() => {
    if (tracks.length > 0) initLikedUrns(tracks);
  }, [tracks]);

  useEffect(() => {
    if (!query.data) return;
    void rememberLikedTracks(tracks);
  }, [query.data, tracks]);

  return { tracks, ...query };
}

export { invalidateAllLikesCache } from './all-likes-cache';

/**
 * Fetch ALL liked tracks, one cursor page at a time. Shared promise.
 * Optional onPage callback fires per page during the fetch.
 */
const MAX_ALL_LIKES_PAGES = 200;

export function fetchAllLikedTracks(
  pageSize = 200,
  onPage?: (tracks: Track[]) => void,
): Promise<Track[]> {
  const shared = getAllLikesPromise();
  if (shared && !onPage) return shared;

  const promise = (async () => {
    // A walk can outlive an account switch: the remaining pages are then signed
    // with the new session, and the snapshot below would be written into the new
    // account's offline index. Bail out instead of storing a spliced list.
    const startedAt = offlineGeneration();
    const all: Track[] = [];
    const seen = new Set<string>();
    let cursor: string | null = null;
    for (let page = 0; page < MAX_ALL_LIKES_PAGES; page++) {
      const data = await fetchLikedTracksPage(cursor, pageSize);
      if (offlineGeneration() !== startedAt) return [];
      const pageTracks = data.collection ?? [];
      // A like added mid-walk shifts the cursor's window, so pages can overlap.
      for (const t of pageTracks) {
        if (seen.has(t.urn)) continue;
        seen.add(t.urn);
        all.push(t);
      }
      void rememberTracks(pageTracks);
      onPage?.(pageTracks);
      // An empty page ends the walk (SoundCloud keeps a cursor on the last
      // page), and the cap keeps a stuck cursor from spinning forever.
      cursor = data.next_cursor ?? null;
      if (!cursor || pageTracks.length === 0) break;
    }
    if (offlineGeneration() !== startedAt) return [];
    void rememberLikedTracks(all, { replace: true });
    return all;
  })();

  if (!onPage) {
    setAllLikesPromise(promise);
    promise.catch(() => {
      setAllLikesPromise(null);
    });
  }

  return promise;
}

/** All playlist tracks, page by page to the end — for shuffle-continuation. */
export function fetchAllPlaylistTracks(playlistUrn: string, pageSize = 200): Promise<Track[]> {
  return (async () => {
    const all: Track[] = [];
    const base = `/playlists/${encodeURIComponent(playlistUrn)}/tracks`;
    // Same guard as the likes walk: a route that keeps claiming `has_more` must
    // not spin forever, and an empty page ends the walk.
    for (let page = 0; page < MAX_ALL_LIKES_PAGES; page++) {
      const data = await api<TrackPage>(pagedUrl(base, page, pageSize));
      const pageTracks = data.collection ?? [];
      for (const t of pageTracks) all.push(t);
      void rememberTracks(pageTracks);
      if (!data.has_more || pageTracks.length === 0) break;
    }
    return all;
  })();
}

/* ── Feed (upstream-style activity) ──────────────────────────────── */

/** One `/stream` row: the SoundCloud `type` (`track`, `playlist`,
 *  `track-repost`, `playlist-repost`) plus the object it points at. `origin`
 *  is a track or a playlist — `kind` says which, so the row can branch without
 *  sniffing `origin`'s shape. `user` is the reposter on `*-repost` rows and the
 *  uploader otherwise. */
export interface FeedItem {
  id: string;
  type: string;
  kind: 'track' | 'playlist';
  created_at: string;
  user: {
    id: number;
    urn: string;
    username: string;
    avatar_url: string | null;
  } | null;
  origin: FeedOrigin;
}

/** SoundCloud's own following feed (`/me/feed`, backed by `/stream`): what
 *  the people you follow uploaded and reposted, newest first. Tracks and
 *  playlists share one list, so the row branches on `item.kind`.
 *
 *  The feed is short (a few dozen entries even for an active account), so every
 *  page is pulled in and the caller renders the whole thing — no paging UI.
 *  `limit` is only the request batch size, not a ceiling on what is shown:
 *  SoundCloud under-fills pages (a 25-request answers with 23), so a fixed
 *  single-page limit would silently hide the tail. */
export function useFeed(limit = 50) {
  return usePagedQuery<FeedItem>({
    queryKey: ['me', 'feed', limit],
    url: (page, l) => pagedUrl('/me/feed', page, l),
    limit,
    staleTime: SHORT_CACHE_MS,
    autoFetchAll: true,
    // Same object can surface as an upload and again as a repost; the SC type
    // prefix in `id` keeps those apart, this only guards duplicate pages.
    dedupe: (item) => item.id,
  });
}

/* ── Track Comments (infinite) ─────────────────────────────────── */

export function useTrackComments(trackUrn: string | undefined) {
  const query = usePagedQuery<Comment>({
    queryKey: ['track', trackUrn, 'comments'],
    url: (page, limit) =>
      pagedUrl(`/tracks/${encodeURIComponent(trackUrn!)}/comments`, page, limit),
    limit: 20,
    staleTime: SHORT_CACHE_MS,
    maxPages: 6,
    enabled: !!trackUrn,
  });

  return { comments: query.items, ...query };
}

/* ── Post Comment ─────────────────────────────────────────────── */

export function usePostComment(trackUrn: string | undefined) {
  const qc = useQueryClient();

  // The SC write runs in the Rust writer webview in the background; when it
  // lands, refresh the list so the pending local copy becomes the real one.
  useEffect(() => {
    if (!trackUrn) return;
    const unlisten = listen<{ track_urn: string }>('direct:comments-synced', (event) => {
      if (event.payload?.track_urn === trackUrn) {
        qc.refetchQueries({ queryKey: ['track', trackUrn, 'comments'] });
      }
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [trackUrn, qc]);

  return useMutation({
    mutationFn: async ({ body, timestamp }: { body: string; timestamp?: number }) => {
      return api<Comment>(`/tracks/${encodeURIComponent(trackUrn!)}/comments`, {
        method: 'POST',
        body: JSON.stringify({
          comment: { body, timestamp: timestamp ?? 0 },
        }),
      });
    },
    onSuccess: () => {
      qc.refetchQueries({ queryKey: ['track', trackUrn, 'comments'] });
      qc.refetchQueries({ queryKey: ['track', trackUrn], exact: true });
    },
  });
}

/* ── Tag tracks ───────────────────────────────────────────────── */

export type TagSort = 'newest' | 'plays' | 'likes';

/** Tracks carrying a SoundCloud tag, numbered-paged + sorted like search. */
export function useTagTracksPage(tag: string | undefined, page: number, sort: TagSort = 'newest') {
  const query = useQuery<PagedResponse<Track>>({
    queryKey: ['tag', tag, 'tracks', sort, page],
    queryFn: () =>
      api<PagedResponse<Track>>(
        `/tags/${encodeURIComponent(tag!)}/tracks?limit=30&page=${page}&sort=${sort}`,
      ),
    staleTime: SEARCH_CACHE_MS,
    placeholderData: keepPreviousData,
    enabled: !!tag,
  });
  return {
    tracks: query.data?.collection ?? [],
    hasMore: query.data?.has_more === true,
    ...query,
  };
}

/* ── Related Tracks ───────────────────────────────────────────── */

export function useRelatedTracks(trackUrn: string | undefined, limit = 10) {
  return useQuery({
    queryKey: ['track', trackUrn, 'related', limit],
    queryFn: () => fetchRelatedTracks(trackUrn!, limit),
    enabled: !!trackUrn,
    staleTime: SHORT_CACHE_MS,
    gcTime: INFINITE_GC_MS,
  });
}

/* ── Track Favoriters ─────────────────────────────────────────── */

export function useTrackFavoriters(trackUrn: string | undefined, limit = 12) {
  return useQuery({
    queryKey: ['track', trackUrn, 'favoriters', limit],
    queryFn: () =>
      api<PagedResponse<SCUser>>(
        `/tracks/${encodeURIComponent(trackUrn!)}/favoriters?limit=${limit}&page=0`,
      ),
    enabled: !!trackUrn,
    staleTime: SHORT_CACHE_MS,
    gcTime: INFINITE_GC_MS,
  });
}

/* ── Playlist Detail (cold) ───────────────────────────────────── */

export function usePlaylist(playlistUrn: string | undefined) {
  return useQuery({
    queryKey: ['playlist', playlistUrn],
    queryFn: () => api<Playlist>(`/playlists/${encodeURIComponent(playlistUrn!)}`),
    enabled: !!playlistUrn,
    staleTime: COLD_CACHE_MS,
    gcTime: INFINITE_GC_MS,
  });
}

/* ── Playlist Tracks (cold) ───────────────────────────────────── */

export function usePlaylistTracks(playlistUrn: string | undefined) {
  const query = usePagedQuery<Track>({
    queryKey: ['playlist', playlistUrn, 'tracks'],
    url: (page, limit) =>
      pagedUrl(`/playlists/${encodeURIComponent(playlistUrn!)}/tracks`, page, limit),
    limit: 200,
    staleTime: COLD_CACHE_MS,
    enabled: !!playlistUrn,
    autoFetchAll: true,
    // staleTime is infinite, so this only refetches on mount after an
    // invalidate (e.g. right after adding a track elsewhere).
    refetchOnMount: true,
  });

  return { tracks: query.items, ...query };
}

/* ── User Profile (cold) ──────────────────────────────────────── */

export function useUser(userUrn: string | undefined) {
  return useQuery({
    queryKey: ['user', userUrn],
    queryFn: () => api<UserProfile>(`/users/${encodeURIComponent(userUrn!)}`),
    enabled: !!userUrn,
    staleTime: COLD_CACHE_MS,
    gcTime: INFINITE_GC_MS,
  });
}

export function useUserTracks(userUrn: string | undefined) {
  const query = usePagedQuery<Track>({
    queryKey: ['user', userUrn, 'tracks'],
    url: (page, limit) => pagedUrl(`/users/${encodeURIComponent(userUrn!)}/tracks`, page, limit),
    limit: 30,
    // NOT cold-infinite: owned tracks get reordered on new artist uploads, and
    // there is no client mutation (as with like/follow) here — nobody to send an
    // invalidate. Finite stale → a remount pulls the fresh order from the backend.
    staleTime: MEDIUM_CACHE_MS,
    maxPages: 8,
    enabled: !!userUrn,
    dedupe: (t) => t.urn,
  });

  return { tracks: query.items, ...query };
}

export function useUserPopularTracks(userUrn: string | undefined) {
  return useQuery({
    queryKey: ['user', userUrn, 'tracks', 'popular'],
    queryFn: async () => {
      const all: Track[] = [];
      const pageSize = 100;
      for (let page = 0; ; page++) {
        const data = await api<TrackPage>(
          pagedUrl(`/users/${encodeURIComponent(userUrn!)}/tracks`, page, pageSize),
        );
        for (const t of data.collection) all.push(t);
        if (!data.has_more) break;
      }
      all.sort((a, b) => (b.playback_count ?? 0) - (a.playback_count ?? 0));
      return all;
    },
    enabled: !!userUrn,
    staleTime: COLD_CACHE_MS,
    gcTime: INFINITE_GC_MS,
  });
}

export function useUserPlaylists(userUrn: string | undefined) {
  const query = usePagedQuery<Playlist>({
    queryKey: ['user', userUrn, 'playlists'],
    url: (page, limit) => pagedUrl(`/users/${encodeURIComponent(userUrn!)}/playlists`, page, limit),
    limit: 30,
    staleTime: COLD_CACHE_MS,
    maxPages: 8,
    enabled: !!userUrn,
    dedupe: (p) => p.urn,
  });

  return { playlists: query.items, ...query };
}

/**
 * Liked tracks of a profile, one cursor page (30) at a time. SoundCloud's
 * track_likes is cursor-paged — a numeric offset is rejected — so each page is
 * addressed by the previous page's `next_cursor`.
 */
export function userLikedTracksQueryKey(userUrn: string, cursor: string | null) {
  return ['user', userUrn, 'likes', 'tracks', cursor ?? 'first'] as const;
}

export function fetchUserLikedTracksPage(userUrn: string, cursor: string | null) {
  const params = new URLSearchParams({ limit: String(USER_LIKES_PAGE_SIZE) });
  if (cursor) params.set('cursor', cursor);
  return api<CursorPage<Track>>(
    `/users/${encodeURIComponent(userUrn)}/likes/tracks?${params.toString()}`,
  );
}

export function useUserLikedTracksPage(
  userUrn: string | undefined,
  cursor: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: userLikedTracksQueryKey(userUrn ?? '', cursor),
    queryFn: () => fetchUserLikedTracksPage(userUrn!, cursor),
    enabled: !!userUrn && enabled,
    staleTime: COLD_CACHE_MS,
    // Keep the previous page on screen while the next one arrives.
    placeholderData: keepPreviousData,
  });
}

/** Warm the cache for an adjacent likes page so paging feels instant. */
export function prefetchUserLikedTracksPage(
  queryClient: QueryClient,
  userUrn: string,
  cursor: string | null,
) {
  return queryClient.prefetchQuery({
    queryKey: userLikedTracksQueryKey(userUrn, cursor),
    queryFn: () => fetchUserLikedTracksPage(userUrn, cursor),
    staleTime: COLD_CACHE_MS,
  });
}

/**
 * Walk a profile's liked tracks to the end (cursor-paged, 30 per page).
 * An empty page ends the walk — SoundCloud keeps reporting a next cursor on
 * the last page. Deduped and capped so a huge collection can't loop forever.
 */
export async function fetchAllUserLikedTracks(userUrn: string): Promise<Track[]> {
  const out: Track[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let page = 0; page < 20; page++) {
    const data = await fetchUserLikedTracksPage(userUrn, cursor);
    const items = data.collection ?? [];
    if (items.length === 0) break;
    for (const t of items) {
      if (!seen.has(t.urn)) {
        seen.add(t.urn);
        out.push(t);
      }
    }
    cursor = data.next_cursor ?? null;
    if (!cursor) break;
  }
  return out;
}

export function useUserFollowings(userUrn: string | undefined) {
  const query = usePagedQuery<SCUser>({
    queryKey: ['user', userUrn, 'followings'],
    url: (page, limit) =>
      pagedUrl(`/users/${encodeURIComponent(userUrn!)}/followings`, page, limit),
    limit: 30,
    staleTime: COLD_CACHE_MS,
    maxPages: 8,
    enabled: !!userUrn,
    dedupe: (u) => u.urn,
  });

  return { users: query.items, ...query };
}

/* `/users/{urn}/followers` stayed hot on the backend (we don't store incoming
 * followers as an entity) — short staleTime, as before. */
export function useUserFollowers(userUrn: string | undefined) {
  const query = usePagedQuery<SCUser>({
    queryKey: ['user', userUrn, 'followers'],
    url: (page, limit) => pagedUrl(`/users/${encodeURIComponent(userUrn!)}/followers`, page, limit),
    limit: 30,
    staleTime: SHORT_CACHE_MS,
    maxPages: 8,
    enabled: !!userUrn,
    dedupe: (u) => u.urn,
  });

  return { users: query.items, ...query };
}

export function useUserWebProfiles(userUrn: string | undefined) {
  return useQuery({
    queryKey: ['user', userUrn, 'web-profiles'],
    queryFn: () => api<WebProfile[]>(`/users/${encodeURIComponent(userUrn!)}/web-profiles`),
    enabled: !!userUrn,
    staleTime: MEDIUM_CACHE_MS,
    gcTime: INFINITE_GC_MS,
  });
}

export function useUserSubscription(userUrn: string | undefined) {
  return useQuery({
    queryKey: ['user', userUrn, 'subscription'],
    queryFn: () => api<{ premium: boolean }>(`/users/${encodeURIComponent(userUrn!)}/subscription`),
    enabled: !!userUrn,
    staleTime: MEDIUM_CACHE_MS,
    gcTime: INFINITE_GC_MS,
    select: (d) => d.premium,
  });
}

/* ── My Library (cold) ─────────────────────────────────────────── */

export function useMyFollowings(limit = 30) {
  const query = usePagedQuery<SCUser>({
    queryKey: ['me', 'followings', limit],
    url: (page, l) => pagedUrl('/me/followings', page, l),
    limit,
    staleTime: COLD_CACHE_MS,
  });

  return { users: query.items, ...query };
}

export function useMyLikedPlaylists(limit = LIKED_PAGE_SIZE) {
  const query = useInfiniteQuery<
    CursorPage<Playlist>,
    DefaultError,
    InfiniteData<CursorPage<Playlist>, string | null>,
    QueryKey,
    string | null
  >({
    queryKey: ['me', 'likes', 'playlists', limit],
    queryFn: ({ pageParam }) => fetchLikedPlaylistsPage(pageParam, limit),
    initialPageParam: null,
    // Same contract as liked tracks: a short page still has a successor, and the
    // cursor SoundCloud leaves on the last page leads to an empty one.
    getNextPageParam: (last) =>
      (last.collection ?? []).length > 0 ? (last.next_cursor ?? undefined) : undefined,
    staleTime: COLD_CACHE_MS,
    gcTime: INFINITE_GC_MS,
    refetchOnMount: false,
    refetchOnReconnect: false,
  });

  const playlists = useMemo(
    () => dedupeByUrn(query.data?.pages.flatMap((p) => p.collection ?? []) ?? []),
    [query.data],
  );

  return { playlists, ...query };
}

export function useMyPlaylists(limit = 30) {
  const query = usePagedQuery<Playlist>({
    queryKey: ['me', 'playlists', limit],
    url: (page, l) => pagedUrl('/me/playlists', page, l),
    limit,
    staleTime: COLD_CACHE_MS,
  });

  return { playlists: query.items, ...query };
}

/* ── Playlist Mutations ────────────────────────────────────────── */

// Full reorder/removal from a freshly loaded view — send an `{order}` delta
// (not a full-list PUT): the backend applies it to desired-state and pushes to SC in the background.
export function useUpdatePlaylistTracks(playlistUrn: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (trackUrns: string[]) =>
      api(`/playlists/${encodeURIComponent(playlistUrn!)}/tracks`, {
        method: 'POST',
        body: JSON.stringify({ order: trackUrns }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['playlist', playlistUrn] });
      qc.invalidateQueries({ queryKey: ['playlist', playlistUrn, 'tracks'] });
      qc.invalidateQueries({ queryKey: ['me', 'playlists'] });
    },
  });
}

// Addition — `{add}` deltas (one per track). The backend dedupes and computes
// the delta against the stored desired-state, so a stale client view can NOT
// drop tracks that are already there (the old full-list PUT could).
export function useAddToPlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      playlistUrn,
      trackUrns,
    }: {
      playlistUrn: string;
      trackUrns: string[];
    }) => {
      let last: unknown;
      for (const urn of trackUrns) {
        // 502 (incomplete base, see routes/playlists.rs) is handled by the
        // caller's onError with the server message — no global toast.
        last = await api(`/playlists/${encodeURIComponent(playlistUrn)}/tracks`, {
          method: 'POST',
          body: JSON.stringify({ add: urn }),
          silentStatuses: [502],
        });
      }
      return last;
    },
    onSuccess: (_data, vars) => {
      qc.invalidateQueries({ queryKey: ['playlist', vars.playlistUrn] });
      qc.invalidateQueries({ queryKey: ['playlist', vars.playlistUrn, 'tracks'] });
      qc.invalidateQueries({ queryKey: ['me', 'playlists'] });
    },
  });
}

export function useCreatePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (params: { title: string; sharing?: 'public' | 'private'; trackUrns?: string[] }) =>
      api<Playlist>('/playlists', {
        method: 'POST',
        body: JSON.stringify({
          playlist: {
            title: params.title,
            sharing: params.sharing ?? 'public',
            ...(params.trackUrns?.length
              ? { tracks: params.trackUrns.map((urn) => ({ urn })) }
              : {}),
          },
        }),
      }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['me', 'playlists'] });
    },
    // SoundCloud refuses before the local store changes, so the dialog has to
    // explain why instead of closing as if it worked.
    onError: (e) => toastWriteError(e, "Couldn't create the playlist"),
  });
}

/* ── Sharing (privacy) ─────────────────────────────────────────── */

/** Toggles privacy of the user's playlist. For SC playlists the backend first
 *  pushes `sharing` through the writer WebView to SoundCloud, and only on success
 *  updates the local copy; if SC refuses, the mutation fails, local state stays
 *  unchanged, and the toast shows the reason from the backend. */
export function useSetPlaylistSharing(playlistUrn: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sharing: 'public' | 'private') =>
      api(`/playlists/${encodeURIComponent(playlistUrn!)}/sharing`, {
        method: 'PUT',
        body: JSON.stringify({ sharing }),
        // 502 carries the server's reason; the toast below shows it instead
        // of the generic "Server error".
        silentStatuses: [502],
      }),
    onError: (e) => toastWriteError(e, "Couldn't change the playlist's privacy"),
    onSuccess: (_data, sharing) => {
      qc.setQueryData<Playlist>(['playlist', playlistUrn], (old) =>
        old ? { ...old, sharing } : old,
      );
      qc.invalidateQueries({ queryKey: ['playlist', playlistUrn] });
      qc.invalidateQueries({ queryKey: ['me', 'playlists'] });
      // The user's playlists on the profile — ['user', urn, 'playlists'].
      qc.invalidateQueries({ queryKey: ['user'] });
    },
  });
}

/** Toggles privacy of the user's track: the backend writes `sharing` to SoundCloud
 *  through the writer WebView and fails with 502 on refusal, changing no state. */
export function useSetTrackSharing(trackUrn: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (sharing: 'public' | 'private') =>
      api(`/tracks/${encodeURIComponent(trackUrn!)}/sharing`, {
        method: 'PUT',
        body: JSON.stringify({ sharing }),
        silentStatuses: [502],
      }),
    onError: (e) => toastWriteError(e, "Couldn't change the track's privacy"),
    onSuccess: (_data, sharing) => {
      qc.setQueryData<Track>(['track', trackUrn], (old) => (old ? { ...old, sharing } : old));
      qc.invalidateQueries({ queryKey: ['track', trackUrn], exact: true });
      // The user's tracks on the profile — ['user', urn, 'tracks'] (no ['me','tracks']).
      qc.invalidateQueries({ queryKey: ['user'] });
    },
  });
}

export function useDeletePlaylist() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (playlistUrn: string) =>
      api(`/playlists/${encodeURIComponent(playlistUrn)}`, { method: 'DELETE' }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ['me', 'playlists'] });
    },
    onError: (e) => toastWriteError(e, "Couldn't delete the playlist"),
  });
}

/* ── Search: SCD-DB ───────────────────────────────────────────── */

/**
 * Search in our own DB (a SoundCloud mirror). Returns only what we have already
 * indexed — but with no network fan-out to the SC API, so it's many times faster.
 * The backend is wired to trgm indexes + statement_timeout; the frontend just
 * supplies `q` and optionally `userUrn` for scope.
 */

const SEARCH_DB_LIMIT = 20;
const SEARCH_DB_MAX_PAGES = 10;
/** Items per page for the numbered pagination on the Search page. */
const SEARCH_DB_PAGE_SIZE = 30;

function searchDbExtra(userUrn?: string, sort?: SearchSort): string {
  return [
    userUrn ? `user_urn=${encodeURIComponent(userUrn)}` : '',
    sort && sort !== 'relevance' ? `sort=${sort}` : '',
  ]
    .filter(Boolean)
    .join('&');
}

function searchDbUrl(kind: string, page: number, limit: number, q: string, extra: string): string {
  return pagedUrl(
    `/search/db/${kind}`,
    page,
    limit,
    `q=${encodeURIComponent(q)}${extra ? `&${extra}` : ''}`,
  );
}

export function useSearchDbTracks(q: string, userUrn?: string, sort: SearchSort = 'relevance') {
  const extra = searchDbExtra(userUrn, sort);
  const query = usePagedQuery<Track>({
    queryKey: ['search', 'db', 'tracks', q, userUrn ?? '', sort],
    url: (page, limit) => searchDbUrl('tracks', page, limit, q, extra),
    limit: SEARCH_DB_LIMIT,
    staleTime: SEARCH_CACHE_MS,
    maxPages: SEARCH_DB_MAX_PAGES,
    enabled: !!q.trim(),
    dedupe: (t) => t.urn,
  });
  return { tracks: query.items, ...query };
}

export function useSearchDbPlaylists(q: string, userUrn?: string) {
  const extra = searchDbExtra(userUrn);
  const query = usePagedQuery<Playlist>({
    queryKey: ['search', 'db', 'playlists', q, userUrn ?? ''],
    url: (page, limit) => searchDbUrl('playlists', page, limit, q, extra),
    limit: SEARCH_DB_LIMIT,
    staleTime: SEARCH_CACHE_MS,
    maxPages: SEARCH_DB_MAX_PAGES,
    enabled: !!q.trim(),
    dedupe: (p) => p.urn,
  });
  return { playlists: query.items, ...query };
}

export function useSearchDbUsers(q: string) {
  const query = usePagedQuery<SCUser>({
    queryKey: ['search', 'db', 'users', q],
    url: (page, limit) => searchDbUrl('users', page, limit, q, searchDbExtra()),
    limit: SEARCH_DB_LIMIT,
    staleTime: SEARCH_CACHE_MS,
    maxPages: SEARCH_DB_MAX_PAGES,
    enabled: !!q.trim(),
    dedupe: (u) => u.urn,
  });
  return { users: query.items, ...query };
}

export function useSearchDbAlbums(q: string) {
  const query = usePagedQuery<CatalogAlbum>({
    queryKey: ['search', 'db', 'albums', q],
    url: (page, limit) => searchDbUrl('albums', page, limit, q, searchDbExtra()),
    limit: SEARCH_DB_LIMIT,
    staleTime: SEARCH_CACHE_MS,
    maxPages: SEARCH_DB_MAX_PAGES,
    enabled: !!q.trim(),
    dedupe: (a) => a.id,
  });
  return { albums: query.items, ...query };
}

/** Single-page variant (numbered pagination) — used by the Search page. */
function useSearchDbPage<T>(kind: string, q: string, page: number, extra: string, enabled = true) {
  const query = useQuery<PagedResponse<T>>({
    queryKey: ['search', 'db', kind, q, extra, page],
    queryFn: () => api<PagedResponse<T>>(searchDbUrl(kind, page, SEARCH_DB_PAGE_SIZE, q, extra)),
    staleTime: SEARCH_CACHE_MS,
    placeholderData: keepPreviousData,
    refetchOnMount: false,
    refetchOnReconnect: false,
    enabled: enabled && !!q.trim(),
  });
  return {
    items: query.data?.collection ?? [],
    hasMore: query.data?.has_more === true,
    ...query,
  };
}

export function useSearchDbTracksPage(
  q: string,
  page: number,
  userUrn?: string,
  sort: SearchSort = 'relevance',
  enabled = true,
) {
  const extra = searchDbExtra(userUrn, sort);
  const query = useSearchDbPage<Track>('tracks', q, page, extra, enabled);
  return { tracks: query.items, ...query };
}

export function useSearchDbPlaylistsPage(
  q: string,
  page: number,
  userUrn?: string,
  enabled = true,
) {
  const extra = searchDbExtra(userUrn);
  const query = useSearchDbPage<Playlist>('playlists', q, page, extra, enabled);
  return { playlists: query.items, ...query };
}

export function useSearchDbUsersPage(q: string, page: number, enabled = true) {
  const query = useSearchDbPage<SCUser>('users', q, page, searchDbExtra(), enabled);
  return { users: query.items, ...query };
}

export function useSearchDbAlbumsPage(q: string, page: number, enabled = true) {
  const query = useSearchDbPage<CatalogAlbum>('albums', q, page, searchDbExtra(), enabled);
  return { albums: query.items, ...query };
}

/* ── Search: Vibe + Lyrics (AI) ───────────────────────────────── */

const EMPTY_TRACKS: Track[] = [];
const EMPTY_ATMOSPHERE: SearchAtmosphere = { topGenres: [] };

export interface SearchAtmosphere {
  /** Dominant genres of the result set — used to tint the page atmosphere. */
  topGenres: string[];
}

export interface VibeSearchResponse {
  items: Track[];
  atmosphere: SearchAtmosphere;
  /** "preparing" = the query vector is still being computed by the worker
   *  (high load); items is empty, the UI shows a "preparing vibe" plaque and
   *  this query auto-refetches until it flips to "ready". */
  status?: 'ready' | 'preparing';
}

/**
 * Semantic "by vibe" search. Backend encodes the query (MuLan→CLAP, cached) and
 * returns SC-shaped tracks in similarity order plus an `atmosphere` hint
 * (dominant genres) the UI uses to recolour the page.
 */
export function useVibeSearch(q: string, opts?: { limit?: number; languages?: string[] }) {
  const limit = opts?.limit ?? 48;
  const langs = (opts?.languages ?? []).slice().sort().join(',');
  const query = useQuery({
    queryKey: ['search', 'vibe', q, limit, langs],
    enabled: q.trim().length >= 2,
    staleTime: SEARCH_CACHE_MS,
    // While the worker is still encoding the query (preparing), poll until the
    // vector lands and the backend flips to ready.
    refetchInterval: (q2) => (q2.state.data?.status === 'preparing' ? 2500 : false),
    queryFn: () => {
      const usp = new URLSearchParams({ q: q.trim(), limit: String(limit) });
      if (langs) usp.set('languages', langs);
      return api<VibeSearchResponse>(`/search/vibe?${usp}`, undefined, 30_000);
    },
  });
  return {
    tracks: query.data?.items ?? EMPTY_TRACKS,
    atmosphere: query.data?.atmosphere ?? EMPTY_ATMOSPHERE,
    preparing: query.data?.status === 'preparing',
    ...query,
  };
}

export type LyricMode = 'text' | 'semantic' | 'auto';

export interface LyricHit {
  track: Track;
  /** The matched lyric line (text mode); null for pure semantic hits. */
  matchedLine: string | null;
  score: number;
}

/**
 * Lyric search. `text` = keyword match over stored lyrics (returns the matched
 * line); `semantic` = lyric-embedding similarity; `auto` = both, merged.
 */
export function useLyricSearch(q: string, mode: LyricMode = 'auto') {
  const query = usePagedQuery<LyricHit>({
    queryKey: ['search', 'lyrics', q, mode],
    url: (page, limit) =>
      pagedUrl('/search/lyrics', page, limit, `q=${encodeURIComponent(q)}&mode=${mode}`),
    limit: SEARCH_DB_LIMIT,
    staleTime: SEARCH_CACHE_MS,
    maxPages: SEARCH_DB_MAX_PAGES,
    enabled: q.trim().length >= 2,
    dedupe: (h) => h.track.urn,
  });
  return { hits: query.items, ...query };
}

/* ── Fallback / Seed Tracks ────────────────────────────────────── */

const FALLBACK_TRACK_IDS = '2028682452,2065341288,2028677636,2209249766,2060818444,2064016848';

export function useFallbackTracks() {
  return useQuery({
    queryKey: ['fallback', 'tracks'],
    queryFn: () => api<TrackPage>(`/tracks?ids=${FALLBACK_TRACK_IDS}&page=0&limit=30`),
    staleTime: 1000 * 60 * 30,
  });
}

/* ── Discover ──────────────────────────────────────────────────── */

type RelatedPool = Map<string, { count: number; track: Track }>;

function sampleTrackUrns(tracks: Track[], limit: number): string[] {
  if (tracks.length <= limit) {
    return tracks.map((track) => track.urn);
  }

  const sample = tracks.slice(0, limit);
  for (let i = limit; i < tracks.length; i++) {
    const swapIndex = Math.floor(Math.random() * (i + 1));
    if (swapIndex < limit) {
      sample[swapIndex] = tracks[i];
    }
  }

  return sample.map((track) => track.urn);
}

/**
 * Shared pool: fetches related tracks for up to 30 random liked tracks,
 * counts frequency of each related track. Used by both Recommended and Discover.
 */
export function useRelatedPool(likedTracks: Track[]) {
  // Stable seed — compute once when liked tracks first arrive, don't recompute on likes
  const seedRef = useRef<string[]>([]);
  if (seedRef.current.length === 0 && likedTracks.length > 0) {
    seedRef.current = sampleTrackUrns(likedTracks, 30);
  }
  const seedUrns = seedRef.current;

  const likedUrns = useMemo(() => new Set(likedTracks.map((t) => t.urn)), [likedTracks]);

  return useQuery({
    queryKey: ['discover', 'related-pool', seedUrns],
    queryFn: async () => {
      const results = await Promise.all(
        seedUrns.map((urn) =>
          fetchRelatedTracks(urn, 20).catch(
            () => ({ collection: [], page: 0, page_size: 20, has_more: false }) as TrackPage,
          ),
        ),
      );

      const freq: RelatedPool = new Map();
      for (const res of results) {
        for (const track of res.collection) {
          if (likedUrns.has(track.urn)) continue;
          const entry = freq.get(track.urn);
          if (entry) entry.count++;
          else freq.set(track.urn, { count: 1, track });
        }
      }
      return freq;
    },
    enabled: seedUrns.length > 0,
    staleTime: 1000 * 60 * 10,
    gcTime: INFINITE_GC_MS,
  });
}

/** Top related tracks sorted by frequency — "Recommended For You" */
export function useRecommendedTracks(pool: RelatedPool | undefined, limit = 40) {
  return useMemo(() => {
    if (!pool) return [];
    return [...pool.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, limit)
      .map((e) => e.track);
  }, [pool, limit]);
}

/** Related tracks grouped by genre, sorted by frequency — "Discover" */
export function useDiscoverData(pool: RelatedPool | undefined, likedTracks: Track[]) {
  const genreRanking = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of likedTracks) {
      const g = t.genre?.trim().toLowerCase();
      if (g) counts.set(g, (counts.get(g) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([g]) => g);
  }, [likedTracks]);

  return useMemo(() => {
    if (!pool) return [];

    const byGenre = new Map<string, { count: number; track: Track }[]>();
    for (const entry of pool.values()) {
      const g = entry.track.genre?.trim().toLowerCase();
      if (!g) continue;
      const arr = byGenre.get(g);
      if (arr) arr.push(entry);
      else byGenre.set(g, [entry]);
    }

    for (const arr of byGenre.values()) {
      arr.sort((a, b) => b.count - a.count);
    }

    const result: { genre: string; tracks: Track[] }[] = [];
    for (const genre of genreRanking) {
      const entries = byGenre.get(genre);
      if (!entries || entries.length <= 3) continue;
      result.push({ genre, tracks: entries.map((e) => e.track) });
      if (result.length >= 7) break;
    }

    return result;
  }, [pool, genreRanking]);
}

/**
 * Shared related-pool feed: recommendations + genre discovery, all from the
 * viewer's likes. Data only (no render), so the "Recommended" shelf on Home and
 * the Discover prism read one source instead of each rebuilding the pool.
 */
export function useDiscoverFeed() {
  const { tracks: likedTracks } = useLikedTracks(100);
  const { data: pool, isLoading } = useRelatedPool(likedTracks);
  const recommended = useRecommendedTracks(pool, 40);
  const byGenre = useDiscoverData(pool, likedTracks);
  return { likedTracks, isLoading, recommended, byGenre };
}

/* ── SoundCloud mixed selections ("Made for you" / stations) ───── */

export interface MixedSelectionItem {
  urn: string;
  kind?: string | null;
  title: string;
  short_title?: string | null;
  description?: string | null;
  short_description?: string | null;
  artwork_url?: string | null;
  calculated_artwork_url?: string | null;
  permalink_url?: string | null;
  playlist_type?: string | null;
  tracking_feature_name?: string | null;
  user?: { urn?: string; id?: number; username?: string } | null;
}

export interface MixedSelection {
  urn: string;
  title: string;
  description?: string | null;
  items: { collection: MixedSelectionItem[] };
}

/** Personalized SoundCloud selections: Made for you, Discover with Stations, … */
export function useDiscoverMixed() {
  return useQuery({
    queryKey: ['discover', 'mixed'],
    queryFn: () => api<{ collection: MixedSelection[] }>('/discover/mixed'),
    staleTime: 1000 * 60 * 10,
    gcTime: INFINITE_GC_MS,
  });
}

/** Tracks of a SoundCloud system playlist (Daily Drops, Weekly Wave, …). */
export async function fetchSystemPlaylistTracks(urn: string): Promise<Track[]> {
  const pl = await api<{ tracks?: Track[] | { collection?: Track[] } }>(
    `/system-playlists/${encodeURIComponent(urn)}`,
  );
  const raw = pl.tracks;
  const arr = Array.isArray(raw) ? raw : (raw?.collection ?? []);
  return arr.filter((t) => t?.urn && (t as { kind?: string }).kind !== 'playlist');
}

/* ── Infinite scroll ───────────────────────────────────────────── */

export function useInfiniteScroll(
  hasNextPage: boolean,
  isFetchingNextPage: boolean,
  fetchNextPage: () => void,
) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !hasNextPage || isFetchingNextPage) return;

    const root = el.closest('main');

    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) {
          fetchNextPage();
        }
      },
      { root, rootMargin: '400px' },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage]);

  return ref;
}
