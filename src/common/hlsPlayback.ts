type HlsPlayback = 'mse' | 'native' | 'unsupported';

/** 原生媒体元素不能给清单及分片附加音源指定的请求头。 */
export function chooseHlsPlayback(
    media: Pick<HTMLMediaElement, 'canPlayType'>,
    mseSupported: boolean,
    requiresHeaders = false,
): HlsPlayback {
    if (mseSupported) return 'mse';
    if (requiresHeaders) return 'unsupported';
    return media.canPlayType('application/vnd.apple.mpegurl') ||
        media.canPlayType('application/x-mpegURL')
        ? 'native'
        : 'unsupported';
}
