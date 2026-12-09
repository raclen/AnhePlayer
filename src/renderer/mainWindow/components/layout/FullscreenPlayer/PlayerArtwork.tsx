import { memo } from 'react';
import defaultCover from '@assets/imgs/album-cover.jpg';
import { cn } from '@common/cn';
import { PlayerState } from '@common/constant';
import { usePlayerState } from '@renderer/mainWindow/core/trackPlayer/hooks';

interface CoverProps {
    artwork?: string;
    title: string;
}

function CoverImage({ artwork, title }: CoverProps) {
    return (
        <img
            className="l-fullscreen-player__artwork-img"
            src={artwork || defaultCover}
            alt={title}
            draggable={false}
            onError={(event) => {
                const image = event.currentTarget;
                if (!image.src.endsWith(defaultCover)) image.src = defaultCover;
            }}
        />
    );
}

function VinylLabel(props: CoverProps) {
    const isPlaying = usePlayerState() === PlayerState.Playing;
    return (
        <div className={cn('l-fullscreen-player__vinyl-label', isPlaying && 'is-playing')}>
            <CoverImage {...props} />
        </div>
    );
}

export default memo(function PlayerArtwork({ vinyl, ...cover }: CoverProps & { vinyl: boolean }) {
    return (
        <div
            className={cn(
                'l-fullscreen-player__artwork',
                vinyl && 'l-fullscreen-player__artwork--vinyl',
            )}
        >
            {vinyl ? <VinylLabel {...cover} /> : <CoverImage {...cover} />}
        </div>
    );
});
