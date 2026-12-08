import type { HlsConfig, LoaderCallbacks, LoaderConfiguration, LoaderContext } from 'hls.js';
import { isQingtingStreamUrl } from './domesticCatalog';

/** 只替换请求的传输地址，解析相对清单和分片仍以原始源站为基址。 */
export function createQingtingHlsLoader(
    DefaultLoader: HlsConfig['loader'],
    forward: (url: string) => string | null,
): HlsConfig['loader'] {
    return class QingtingHlsLoader extends DefaultLoader {
        private forwardedUrl = '';

        constructor(config: HlsConfig) {
            super({
                ...config,
                xhrSetup: (xhr) => xhr.open('GET', this.forwardedUrl, true),
            });
        }

        override load(
            context: LoaderContext,
            config: LoaderConfiguration,
            callbacks: LoaderCallbacks<LoaderContext>,
        ): void {
            const forwardedUrl = isQingtingStreamUrl(context.url) ? forward(context.url) : null;
            if (!forwardedUrl || forwardedUrl === context.url) {
                callbacks.onError(
                    { code: 0, text: 'Blocked radio resource' },
                    context,
                    null,
                    this.stats,
                );
                return;
            }
            this.forwardedUrl = forwardedUrl;
            super.load(context, config, {
                ...callbacks,
                onSuccess: (response, stats, originalContext, details) => {
                    callbacks.onSuccess(
                        { ...response, url: context.url },
                        stats,
                        originalContext,
                        details,
                    );
                },
            });
        }
    };
}
