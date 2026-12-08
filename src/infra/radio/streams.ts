import {
    DOMESTIC_RADIO_PLATFORM,
    RADIO_BROWSER_PLATFORM,
    type IRadioStream,
} from '@common/radioBrowser';

export async function resolveStationStreams(
    station: Pick<IMedia.IMediaBase, 'platform' | 'id'>,
    signal?: AbortSignal,
): Promise<IRadioStream[]> {
    if (station.platform === DOMESTIC_RADIO_PLATFORM) {
        const { resolveDomesticStreams } = await import('./domestic');
        return resolveDomesticStreams(station.id, signal);
    }
    if (station.platform === RADIO_BROWSER_PLATFORM) {
        const { resolveRadioStreams } = await import('@infra/radioBrowser/renderer');
        return resolveRadioStreams(station.id, signal);
    }
    throw new Error('未知电台来源');
}

export async function forgetStationStreams(station: Pick<IMedia.IMediaBase, 'platform' | 'id'>) {
    if (station.platform === RADIO_BROWSER_PLATFORM) {
        const { invalidateRadioStreams } = await import('@infra/radioBrowser/renderer');
        invalidateRadioStreams(station.id);
    }
}
