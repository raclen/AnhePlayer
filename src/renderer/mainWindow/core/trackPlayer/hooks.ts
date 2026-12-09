/**
 * TrackPlayer — React Hooks
 */
import { useAtomValue } from 'jotai/react';
import {
    currentMusicAtom,
    currentQueueIndexAtom,
    musicQueueAtom,
    playerStateAtom,
    repeatModeAtom,
    progressAtom,
    volumeAtom,
    speedAtom,
    trackQualityOverrideAtom,
    currentLyricAtom,
    associatedLyricAtom,
    playbackSourceAtom,
} from './store';

export const useCurrentMusic = () => useAtomValue(currentMusicAtom);
export const useProgress = () => useAtomValue(progressAtom);
export const usePlayerState = () => useAtomValue(playerStateAtom);
export const useRepeatMode = () => useAtomValue(repeatModeAtom);
export const useMusicQueue = () => useAtomValue(musicQueueAtom);
export const useCurrentQueueIndex = () => useAtomValue(currentQueueIndexAtom);
export const useLyric = () => useAtomValue(currentLyricAtom);
export const useVolume = () => useAtomValue(volumeAtom);
export const useSpeed = () => useAtomValue(speedAtom);
export const useTrackQualityOverride = () => useAtomValue(trackQualityOverrideAtom);
export const useAssociatedLyric = () => useAtomValue(associatedLyricAtom);
export const usePlaybackSource = () => useAtomValue(playbackSourceAtom);
