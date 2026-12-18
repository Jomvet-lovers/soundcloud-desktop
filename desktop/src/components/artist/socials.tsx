import { memo } from 'react';
import { BRAND_ICON_PATHS } from '../../lib/brand-icons';
import { ExternalLink, Globe, LinkIcon } from '../../lib/icons';

const Brand = memo(
  ({ d, size = 14, className }: { d: string; size?: number; className?: string }) => (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" className={className}>
      <path d={d} />
    </svg>
  ),
);

type Spec = { d?: string; lucide?: 'globe' | 'link' | 'external'; tone: string };

const NETWORKS: Record<string, Spec> = {
  instagram: { d: BRAND_ICON_PATHS.instagram, tone: '#e1306c' },
  twitter: { d: BRAND_ICON_PATHS.x, tone: '#ffffff' },
  x: { d: BRAND_ICON_PATHS.x, tone: '#ffffff' },
  youtube: { d: BRAND_ICON_PATHS.youtube, tone: '#ff0033' },
  soundcloud: { d: BRAND_ICON_PATHS.soundcloud, tone: '#ff5500' },
  spotify: { d: BRAND_ICON_PATHS.spotify, tone: '#1ed760' },
  apple_music: { d: BRAND_ICON_PATHS.applemusic, tone: '#fa57c1' },
  bandcamp: { d: BRAND_ICON_PATHS.bandcamp, tone: '#629aa9' },
  tiktok: { d: BRAND_ICON_PATHS.tiktok, tone: '#ffffff' },
  discogs: { d: BRAND_ICON_PATHS.discogs, tone: '#dadada' },
  lastfm: { d: BRAND_ICON_PATHS.lastdotfm, tone: '#d51007' },
  genius: { d: BRAND_ICON_PATHS.genius, tone: '#ffff64' },
  musicbrainz: { d: BRAND_ICON_PATHS.musicbrainz, tone: '#ba478f' },
  facebook: { d: BRAND_ICON_PATHS.facebook, tone: '#1877f2' },
  wikipedia: { d: BRAND_ICON_PATHS.wikipedia, tone: '#ffffff' },
  personal: { lucide: 'globe', tone: '#ffffff' },
};

export function socialMeta(kind: string) {
  const k = kind.toLowerCase();
  return NETWORKS[k] ?? { lucide: 'link' as const, tone: '#ffffff' };
}

export function SocialIcon({
  kind,
  size = 14,
  className,
}: {
  kind: string;
  size?: number;
  className?: string;
}) {
  const meta = socialMeta(kind);
  if (meta.d) return <Brand d={meta.d} size={size} className={className} />;
  if (meta.lucide === 'globe') return <Globe size={size} className={className} />;
  if (meta.lucide === 'external') return <ExternalLink size={size} className={className} />;
  return <LinkIcon size={size} className={className} />;
}

export function socialLabel(kind: string) {
  const k = kind.toLowerCase();
  if (k === 'apple_music') return 'Apple Music';
  if (k === 'lastfm') return 'Last.fm';
  if (k === 'twitter' || k === 'x') return 'Twitter';
  if (k === 'musicbrainz') return 'MusicBrainz';
  if (!k) return 'Link';
  return k[0].toUpperCase() + k.slice(1);
}
