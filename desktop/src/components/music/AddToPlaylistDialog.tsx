import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api } from '../../lib/api';
import { fc } from '../../lib/formatters';
import {
  type Playlist,
  useAddToPlaylist,
  useCreatePlaylist,
  useMyPlaylists,
} from '../../lib/hooks';
import { Globe, ListMusic, ListPlus, Loader2, Lock, Plus, X } from '../../lib/icons';
import { playlistCoverUrl } from '../../lib/playlist-cover';
import {
  Modal,
  ModalClose,
  ModalContent,
  ModalDescription,
  ModalTitle,
  ModalTrigger,
} from '../ui/Modal';

interface AddToPlaylistDialogProps {
  trackUrns: string[];
  children?: React.ReactNode;
  /** Controlled mode (e.g. opened from the right-click menu). */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}

const PlaylistOption = React.memo(function PlaylistOption({
  playlist,
  onSelect,
  loading,
  containsAll,
  containsSome,
}: {
  playlist: Playlist;
  onSelect: (p: Playlist) => void;
  loading: boolean;
  containsAll: boolean;
  containsSome: boolean;
}) {
  const cover = playlistCoverUrl(playlist.artwork_url, playlist.tracks, 'small');

  return (
    <button
      type="button"
      onClick={() => onSelect(playlist)}
      disabled={loading || containsAll}
      className={`w-full flex items-center gap-3 px-3 py-2.5 rounded-xl transition-all duration-200 text-left disabled:opacity-50 ${
        containsAll ? 'bg-white/[0.04]' : 'hover:bg-white/[0.06]'
      }`}
    >
      <div className="w-10 h-10 rounded-lg overflow-hidden shrink-0 ring-1 ring-white/[0.06] bg-white/[0.03]">
        {cover ? (
          <img src={cover} alt="" className="w-full h-full object-cover" />
        ) : (
          <div className="w-full h-full flex items-center justify-center">
            <ListMusic size={14} className="text-white/20" />
          </div>
        )}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-[13px] font-medium text-white/85 truncate">{playlist.title}</p>
        <p className="text-[11px] text-white/30">{fc(playlist.track_count)} tracks</p>
      </div>
      {containsAll ? (
        <span className="shrink-0 text-[10px] font-semibold px-2 py-1 rounded-full bg-accent/12 text-accent border border-accent/20">
          {'Already added'}
        </span>
      ) : containsSome ? (
        <span className="shrink-0 text-[10px] font-semibold px-2 py-1 rounded-full bg-white/[0.06] text-white/55 border border-white/[0.06]">
          {'Contains some'}
        </span>
      ) : null}
      {playlist.sharing === 'private' && <Lock size={12} className="text-white/20 shrink-0" />}
    </button>
  );
});

/* ── Inline Create Form ──────────────────────────────────────── */

const CreatePlaylistForm = React.memo(function CreatePlaylistForm({
  trackUrns,
  onCreated,
}: {
  trackUrns: string[];
  onCreated: () => void;
}) {
  const [name, setName] = useState('');
  const [isPrivate, setIsPrivate] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const createPlaylist = useCreatePlaylist();

  const handleSubmit = useCallback(() => {
    const title = name.trim();
    if (!title) return;
    createPlaylist.mutate(
      { title, sharing: isPrivate ? 'private' : 'public', trackUrns },
      {
        onSuccess: () => {
          toast.success('Playlist created');
          onCreated();
        },
      },
    );
  }, [name, isPrivate, trackUrns, createPlaylist, onCreated]);

  return (
    <div className="px-3 pb-3">
      <div className="rounded-xl bg-white/[0.03] border border-white/[0.06] p-3 space-y-2.5">
        <input
          ref={inputRef}
          type="text"
          autoComplete="off"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && handleSubmit()}
          placeholder={'Playlist name'}
          className="w-full bg-white/[0.04] text-[13px] text-white/90 placeholder:text-white/25 px-3 py-2 rounded-lg outline-none border border-white/[0.06] focus:border-accent/30 transition-colors"
          autoFocus
          disabled={createPlaylist.isPending}
        />
        <div className="flex items-center justify-between">
          <button
            type="button"
            onClick={() => setIsPrivate((v) => !v)}
            className="flex items-center gap-1.5 text-[11px] text-white/40 hover:text-white/60 transition-colors cursor-pointer"
          >
            {isPrivate ? <Lock size={12} /> : <Globe size={12} />}
            {isPrivate ? 'Private' : 'Public'}
          </button>
          <button
            type="button"
            onClick={handleSubmit}
            disabled={!name.trim() || createPlaylist.isPending}
            className="px-3.5 py-1.5 rounded-lg text-[12px] font-semibold bg-accent text-accent-contrast hover:bg-accent-hover disabled:opacity-40 transition-all cursor-pointer disabled:cursor-not-allowed"
          >
            {createPlaylist.isPending ? 'Creating...' : 'Create'}
          </button>
        </div>
      </div>
    </div>
  );
});

/* ── Main Dialog ─────────────────────────────────────────────── */

/** Dialog body — mounted only while the modal is actually open (ModalContent
 *  returns null when closed), so the hundreds of dialogs sitting on track cards
 *  and rows no longer create a TanStack Query observer each until opened. */
const AddToPlaylistBody = React.memo(function AddToPlaylistBody({
  trackUrns,
  onClose,
}: {
  trackUrns: string[];
  onClose: () => void;
}) {
  const [showCreate, setShowCreate] = useState(false);
  const { playlists, isLoading } = useMyPlaylists();
  const addToPlaylist = useAddToPlaylist();
  const [playlistTrackMap, setPlaylistTrackMap] = useState<Record<string, string[]>>({});
  const [loadingPlaylistUrns, setLoadingPlaylistUrns] = useState<Record<string, boolean>>({});
  const normalizedTrackUrns = useMemo(() => [...new Set(trackUrns)], [trackUrns]);
  const requestedPlaylistUrnsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!open || playlists.length === 0) return;

    let cancelled = false;

    const loadMembership = async () => {
      const pending: string[] = [];
      const nextMap: Record<string, string[]> = {};

      for (const playlist of playlists) {
        const embeddedUrns = playlist.tracks?.map((t) => t.urn) ?? [];
        if (embeddedUrns.length > 0 || playlist.track_count === 0) {
          nextMap[playlist.urn] = embeddedUrns;
          continue;
        }
        if (requestedPlaylistUrnsRef.current.has(playlist.urn)) continue;
        requestedPlaylistUrnsRef.current.add(playlist.urn);
        pending.push(playlist.urn);
      }

      if (Object.keys(nextMap).length > 0) {
        setPlaylistTrackMap((prev) => ({ ...prev, ...nextMap }));
      }

      if (pending.length === 0) return;

      setLoadingPlaylistUrns((prev) => {
        const next = { ...prev };
        for (const urn of pending) next[urn] = true;
        return next;
      });

      await Promise.all(
        pending.map(async (playlistUrn) => {
          try {
            const res = await api<{ collection: { urn: string }[] }>(
              `/playlists/${encodeURIComponent(playlistUrn)}/tracks?limit=200`,
            );
            if (cancelled) return;
            setPlaylistTrackMap((prev) => ({
              ...prev,
              [playlistUrn]: res.collection.map((t) => t.urn),
            }));
          } catch {
            if (cancelled) return;
            setPlaylistTrackMap((prev) => ({ ...prev, [playlistUrn]: [] }));
          } finally {
            if (!cancelled) setLoadingPlaylistUrns((prev) => ({ ...prev, [playlistUrn]: false }));
          }
        }),
      );
    };

    void loadMembership();

    return () => {
      cancelled = true;
    };
  }, [open, playlists]);

  const playlistMembership = useMemo(() => {
    const entries = new Map<string, { containsAll: boolean; containsSome: boolean }>();

    for (const playlist of playlists) {
      const existingUrns =
        playlistTrackMap[playlist.urn] ?? playlist.tracks?.map((t) => t.urn) ?? [];
      const existingSet = new Set(existingUrns);
      const matchedCount = normalizedTrackUrns.filter((urn) => existingSet.has(urn)).length;
      entries.set(playlist.urn, {
        containsAll: normalizedTrackUrns.length > 0 && matchedCount === normalizedTrackUrns.length,
        containsSome: matchedCount > 0 && matchedCount < normalizedTrackUrns.length,
      });
    }

    return entries;
  }, [playlists, playlistTrackMap, normalizedTrackUrns]);

  const handleSelect = async (playlist: Playlist) => {
    // existingUrns is only for the "already in playlist" UX hint; the mutation
    // gets `{add}` deltas, the backend dedupes, and we don't rebuild the full list.
    const existingUrns = playlistTrackMap[playlist.urn] ?? playlist.tracks?.map((t) => t.urn) ?? [];
    const existingSet = new Set(existingUrns);
    const newUrns = trackUrns.filter((u) => !existingSet.has(u));

    if (newUrns.length === 0) {
      toast.info('Already in playlist');
      onClose();
      return;
    }

    addToPlaylist.mutate(
      { playlistUrn: playlist.urn, trackUrns: newUrns },
      {
        onSuccess: () => {
          toast.success('Added to playlist');
          onClose();
        },
        onError: (e) => {
          // ApiError message is `API <status>: <json body>` — surface the
          // server's reason (e.g. incomplete base) instead of the wrapper.
          let msg = 'Could not add to playlist';
          if (e instanceof Error) {
            const m = /^API \d+:\s*(\{.*\})\s*$/.exec(e.message);
            if (m) {
              try {
                const parsed = JSON.parse(m[1]) as { error?: unknown };
                if (typeof parsed.error === 'string' && parsed.error) msg = parsed.error;
              } catch {
                /* non-JSON body */
              }
            } else {
              msg = e.message;
            }
          }
          toast.error(msg);
        },
      },
    );
  };

  return (
    <ModalContent size="sm" showClose={false} zClass="z-[90]">
      {/* Header */}
      <div className="flex items-center justify-between px-5 pt-5 pb-3">
        <ModalTitle className="text-[15px] font-bold text-white/90 flex items-center gap-2">
          <ListPlus size={18} />
          {'Add to playlist'}
        </ModalTitle>
        <ModalDescription className="sr-only">
          Choose a playlist for the selected track.
        </ModalDescription>
        <ModalClose className="w-7 h-7 rounded-lg flex items-center justify-center text-white/30 hover:text-white/70 hover:bg-white/[0.08] transition-all">
          <X size={14} />
        </ModalClose>
      </div>

      {/* New playlist button / form */}
      {showCreate ? (
        <CreatePlaylistForm
          trackUrns={trackUrns}
          onCreated={() => {
            setShowCreate(false);
            onClose();
          }}
        />
      ) : (
        <div className="px-3 pb-2">
          <button
            type="button"
            onClick={() => setShowCreate(true)}
            className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl hover:bg-white/[0.06] transition-all duration-200 text-left"
          >
            <div className="w-10 h-10 rounded-lg flex items-center justify-center bg-accent/10 ring-1 ring-accent/20">
              <Plus size={18} className="text-accent" />
            </div>
            <span className="text-[13px] font-medium text-accent">{'New playlist'}</span>
          </button>
        </div>
      )}

      {/* Divider */}
      <div className="h-px bg-white/[0.04] mx-5" />

      {/* Playlist list — this is the scroll container. `grow` (flex-basis auto)
          keeps the rows' natural height while the card is uncapped, and
          `min-h-0` lets it shrink into the remaining card height and scroll
          once the card hits its viewport cap. */}
      <div className="px-3 py-2 pb-4 overflow-y-auto grow min-h-0">
        {isLoading ? (
          <div className="flex justify-center py-10">
            <Loader2 size={20} className="animate-spin text-white/20" />
          </div>
        ) : playlists.length === 0 ? (
          <div className="py-10 text-center text-[13px] text-white/25">{'No playlists found'}</div>
        ) : (
          <div className="space-y-0.5">
            {playlists.map((p) => (
              <PlaylistOption
                key={p.urn}
                playlist={p}
                onSelect={handleSelect}
                loading={addToPlaylist.isPending || !!loadingPlaylistUrns[p.urn]}
                containsAll={playlistMembership.get(p.urn)?.containsAll ?? false}
                containsSome={playlistMembership.get(p.urn)?.containsSome ?? false}
              />
            ))}
          </div>
        )}
      </div>
    </ModalContent>
  );
});

export const AddToPlaylistDialog = React.memo(function AddToPlaylistDialog({
  trackUrns,
  children,
  open: openProp,
  onOpenChange,
}: AddToPlaylistDialogProps) {
  const [internalOpen, setInternalOpen] = useState(false);
  const open = openProp ?? internalOpen;
  const handleOpenChange = useCallback(
    (v: boolean) => {
      if (openProp === undefined) setInternalOpen(v);
      onOpenChange?.(v);
    },
    [openProp, onOpenChange],
  );
  const handleClose = useCallback(() => handleOpenChange(false), [handleOpenChange]);

  return (
    <Modal open={open} onOpenChange={handleOpenChange}>
      {children && <ModalTrigger asChild>{children}</ModalTrigger>}
      <AddToPlaylistBody trackUrns={trackUrns} onClose={handleClose} />
    </Modal>
  );
});
