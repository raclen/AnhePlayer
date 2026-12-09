/**
 * pluginManager — getMediaSource 适配器（Tauri bridge runtime）
 *
 * 在 Tauri bridge runtime 中实现音质回退和重试逻辑：
 * 1. 按音质偏好顺序依次尝试
 * 2. 仅临时网络或服务端错误同档重试一次
 * 3. 跳过脚本未声明的音质，所有尝试共享一个预算
 *
 * 此适配器直接调用 callPluginMethod（无额外 bridge 调用开销）。
 */

import type {
    IGetMediaSourceParams,
    IGetMediaSourceResult,
    ICallPluginMethodParams,
} from '@appTypes/infra/pluginManager';
import { QUALITY_KEYS } from '@common/constant';
import delay from '@common/delay';
import { LX_QUALITY_MAP } from '../common/lxMediaQuality';
import {
    boundedTimeout,
    describeLxFailure,
    isLxRetryable,
    LX_MEDIA_ATTEMPT_MS,
    LX_MEDIA_BUDGET_MS,
    throwIfLxCancelled,
    withLxTimeout,
    type LxFailure,
} from '../common/lxRuntime';

/** 调用插件方法的函数类型（由 PluginManager 注入） */
type CallPluginMethodFn = (params: ICallPluginMethodParams) => Promise<any>;

const RETRY_DELAY_MS = 150;

/**
 * 构建音质尝试顺序。
 * 从请求的音质开始，按 qualityFallbackOrder 方向排列。
 */
function buildQualityOrder(
    requestedQuality: IMusic.IQualityKey,
    qualityOrder: IMusic.IQualityKey[],
    fallbackDirection: 'higher' | 'lower',
): IMusic.IQualityKey[] {
    const idx = QUALITY_KEYS.indexOf(requestedQuality);
    if (idx === -1) return [requestedQuality];

    const result: IMusic.IQualityKey[] = [requestedQuality];

    if (fallbackDirection === 'higher') {
        // 向高音质回退：从当前往上
        for (let i = idx + 1; i < QUALITY_KEYS.length; i++) {
            result.push(QUALITY_KEYS[i]);
        }
        // 然后向低音质
        for (let i = idx - 1; i >= 0; i--) {
            result.push(QUALITY_KEYS[i]);
        }
    } else {
        // 向低音质回退：从当前往下
        for (let i = idx - 1; i >= 0; i--) {
            result.push(QUALITY_KEYS[i]);
        }
        // 然后向高音质
        for (let i = idx + 1; i < QUALITY_KEYS.length; i++) {
            result.push(QUALITY_KEYS[i]);
        }
    }

    // 过滤出 qualityOrder 中包含的音质
    return result.filter((q) => qualityOrder.includes(q));
}

/** getMediaSource adapter 所需的参数（含 hash） */
export interface IGetMediaSourceAdapterParams extends IGetMediaSourceParams {
    /** 插件 hash */
    hash: string;
    lxQualities?: string[];
}

/** 保持 null 返回协议；只在失败时额外回传脱敏原因。 */
export async function getMediaSourceAdapter(
    params: IGetMediaSourceAdapterParams,
    callPluginMethod: CallPluginMethodFn,
): Promise<IGetMediaSourceResult | null> {
    const { musicItem, quality, qualityOrder, qualityFallbackOrder, hash, lxQualities, signal } =
        params;
    throwIfLxCancelled(signal);
    const budgetMs = boundedTimeout(params.budgetMs, LX_MEDIA_BUDGET_MS, LX_MEDIA_BUDGET_MS);
    const deadline = performance.now() + budgetMs;
    const remaining = () => Math.floor(deadline - performance.now());
    const orderedQualities = buildQualityOrder(quality, qualityOrder, qualityFallbackOrder).filter(
        (candidate) => !lxQualities || lxQualities.includes(LX_QUALITY_MAP[candidate]),
    );
    let attempts = 0;
    let failureQuality: IMusic.IQualityKey | undefined;
    let failure: LxFailure = { code: orderedQualities.length ? 'no-url' : 'unsupported-quality' };

    qualities: for (const currentQuality of orderedQualities) {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (attempt > 0) {
                if (remaining() <= RETRY_DELAY_MS) break;
                await delay(RETRY_DELAY_MS);
            }
            throwIfLxCancelled(signal);
            const left = remaining();
            if (left <= 0) break qualities;
            const timeoutMs = Math.min(left, LX_MEDIA_ATTEMPT_MS);
            attempts++;

            try {
                const result = await withLxTimeout(
                    callPluginMethod({
                        hash,
                        method: 'getMediaSource',
                        args: [musicItem, currentQuality],
                        timeoutMs,
                        ...(signal ? { signal } : {}),
                    }),
                    timeoutMs,
                    signal,
                );
                throwIfLxCancelled(signal);
                if (result?.url && performance.now() <= deadline) {
                    return {
                        ...result,
                        quality: result.quality ?? currentQuality,
                    };
                }
                if (failure.code === 'no-url') failureQuality = currentQuality;
                break;
            } catch (error) {
                throwIfLxCancelled(signal);
                const issue = describeLxFailure(error);
                // 后续的无 URL 或超时不覆盖已知的上游 HTTP 状态。
                if (!failure.status || issue.status) {
                    failure = issue;
                    failureQuality = currentQuality;
                }
                if (
                    [
                        'worker-unavailable',
                        'worker-stopped',
                        'plugin-not-found',
                        'cancelled',
                    ].includes(issue.code)
                ) {
                    break qualities;
                }
                if (params.retryTransient === false || !isLxRetryable(issue)) break;
            }
        }
    }

    const budgetExceeded = remaining() <= 0;
    if (budgetExceeded && failure.code === 'no-url') failure = { code: 'timeout' };
    try {
        params.onFailure?.({
            ...failure,
            attempts,
            failureQuality,
            ...(budgetExceeded ? { budgetExceeded } : {}),
        });
    } catch {
        // 日志不能改变取流结果。
    }
    return null;
}
