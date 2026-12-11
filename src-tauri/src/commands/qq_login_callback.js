// QQ 互联扫码后默认从跨源 iframe 跳转父页；手机上的确认不会给桌面 WebView 用户激活。
// 只改变官网 SDK 的导航目标，让官方回调在原帧内换取会话，再由官网刷新个人页。
(() => {
    if (
        window !== window.top ||
        location.origin !== 'https://y.qq.com' ||
        !/^\/n\/ryqq_v2\/profile\/?$/.test(location.pathname)
    )
        return;

    const connectOrigin = 'https://graph.qq.com';
    window.addEventListener('message', (event) => {
        if (event.origin !== connectOrigin || !event.source) return;
        const kind = event.data?.event;
        if (kind !== 'app:page_loaded' && kind !== 'login:success') return;
        const frames = document.querySelectorAll('iframe[src^="https://graph.qq.com/connect/?"]');
        if (!Array.from(frames).some((frame) => frame.contentWindow === event.source)) return;

        if (kind === 'app:page_loaded') {
            event.source.postMessage(
                {
                    event: 'config:change',
                    payload: { redirect_type: 'self' },
                },
                connectOrigin,
            );
        } else {
            // 仅通知原生开始限时验证，绝不以此消息认定登录成功，也不读取授权载荷。
            document.title = 'QQ 音乐 · 正在验证登录';
        }
    });
})();
