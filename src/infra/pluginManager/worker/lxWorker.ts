/**
 * 洛雪插件沙箱 Worker 入口
 *
 * 消息协议（宿主 → Worker）：
 *  - init_plugin   { id, code }                   初始化插件文件，返回全部音源 delegate
 *  - call_method / cancel_call                   调用指定音源的方法或取消等待
 *  - host_response { reqId, result, error }       HTTP 桥回复
 * 消息协议（Worker → 宿主）：
 *  - init_success / init_error、call_success / call_error、host_request / cancel_host_request
 */
import {
    boundedTimeout,
    describeLxFailure,
    LX_MEDIA_ATTEMPT_MS,
    LxRuntimeError,
    preferLxHttpFailure,
    readLxBuiltinMessage,
} from '../common/lxRuntime';
import {
    cancelLxCall,
    executeLxPluginCode,
    extractPluginDelegate,
    handleHostResponse,
    withLxCall,
    type LxCallContext,
} from './lxSandboxCore';

interface IWorkerScope {
    postMessage: (message: any) => void;
    addEventListener: (type: string, listener: (event: any) => void) => void;
}

const scope = self as unknown as IWorkerScope;

let instances: IPlugin.IPluginInstance[] | null = null;
const calls = new Map<string, LxCallContext>();

scope.addEventListener('message', (event: any) => {
    const data = event?.data;
    if (!data) return;

    if (data.type === 'init_plugin') {
        void (async () => {
            try {
                const result = await executeLxPluginCode(data.code, '', '');
                if (!result || result.length === 0) {
                    throw new LxRuntimeError({ code: 'invalid-response' });
                }
                instances = result;
                const delegates = result.map((instance) => extractPluginDelegate(instance, ''));
                scope.postMessage({ type: 'init_success', id: data.id, delegates });
            } catch (err) {
                const failure = describeLxFailure(err);
                scope.postMessage({
                    type: 'init_error',
                    id: data.id,
                    failure,
                    error: new LxRuntimeError(failure).message,
                });
            }
        })();
        return;
    }

    if (data.type === 'call_method') {
        if (typeof data.id !== 'string' || calls.has(data.id)) return;
        const isMedia = data.method === 'getMediaSource';
        const cap = isMedia ? LX_MEDIA_ATTEMPT_MS : 120_000;
        const call: LxCallContext = {
            id: data.id,
            deadline: performance.now() + boundedTimeout(data.timeoutMs, cap, cap),
        };
        calls.set(call.id, call);
        void (async () => {
            try {
                const instance = instances?.find((item) => item.platform === data.platform);
                if (!instance) throw new LxRuntimeError({ code: 'plugin-not-found' });
                const methodFn = Object.getOwnPropertyDescriptor(instance, data.method)?.value;
                if (typeof methodFn !== 'function') {
                    throw new LxRuntimeError({ code: 'invalid-request' });
                }
                const result = await withLxCall(call, () =>
                    methodFn.apply(instance, data.args ?? []),
                );
                if (call.cancelled) return;
                if (isMedia && !result?.url && call.httpFailure) {
                    throw new LxRuntimeError(call.httpFailure);
                }
                scope.postMessage({ type: 'call_success', id: call.id, result });
            } catch (err) {
                if (call.cancelled) return;
                const failure = preferLxHttpFailure(describeLxFailure(err), call.httpFailure);
                // 搜索、歌单等由应用实现，可展示既有受控错误说明；绝不透传第三方取流脚本异常。
                const builtinMessage =
                    !isMedia && err instanceof Error
                        ? readLxBuiltinMessage(err.message)
                        : undefined;
                scope.postMessage({
                    type: 'call_error',
                    id: call.id,
                    failure,
                    error: new LxRuntimeError(failure, builtinMessage).message,
                });
            } finally {
                calls.delete(call.id);
                cancelLxCall(call);
            }
        })();
        return;
    }

    if (data.type === 'cancel_call') {
        const call = calls.get(data.id);
        if (call) {
            calls.delete(call.id);
            cancelLxCall(call);
        }
        return;
    }

    if (data.type === 'host_response') {
        handleHostResponse(data.reqId, data.result, data.error);
    }
});
