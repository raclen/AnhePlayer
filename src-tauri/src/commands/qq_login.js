// 只操作 QQ 音乐及其官方授权帧里的可见登录方式控件。
// 二维码、授权参数和回调均由官方产生；不读取 Cookie、二维码内容或跨站 DOM。
(function () {
    const method = '__ANHE_QQ_LOGIN_METHOD__';
    if (method !== 'qq-qr' && method !== 'wechat-qr') return;

    function visible(node) {
        if (!node || !node.getClientRects().length) return false;
        const style = getComputedStyle(node);
        return style.display !== 'none' && style.visibility === 'visible';
    }

    function retry(action) {
        let attempts = 0;
        const timer = setInterval(function () {
            // 有界尝试，不在成功后覆盖用户手动选择；上游改版时原网页仍可手动操作。
            if (++attempts >= 40 || action()) clearInterval(timer);
        }, 250);
        window.addEventListener('pagehide', () => clearInterval(timer), { once: true });
    }

    if (
        window === window.top &&
        location.origin === 'https://y.qq.com' &&
        ['/n/ryqq_v2/profile', '/n/ryqq_v2/profile/'].includes(location.pathname)
    ) {
        const tabText = method === 'qq-qr' ? 'QQ登录' : '微信登录';
        const frameSelector =
            method === 'qq-qr' ? '.login-box-bd__qq iframe' : 'iframe.login-box-bd__ifr_wx';
        let requestedLogin = false;
        let requestedTab = false;
        retry(function () {
            const box = Array.from(document.querySelectorAll('.login-box')).find(visible);
            if (!box) {
                if (requestedLogin) return false;
                const login = Array.from(
                    document.querySelectorAll('a.profile_unlogin__btn, a.top_login__link'),
                ).find(
                    (node) =>
                        visible(node) && ['立即登录', '登录'].includes(node.textContent.trim()),
                );
                if (login) {
                    requestedLogin = true;
                    login.click();
                }
                return false;
            }
            const tab = Array.from(box.querySelectorAll('a.login-box-tit__item')).find(
                (node) => visible(node) && node.textContent.trim() === tabText,
            );
            if (!tab) return false;
            if (!tab.classList.contains('current')) {
                if (!requestedTab) {
                    requestedTab = true;
                    tab.click();
                }
                return false;
            }
            return visible(box.querySelector(frameSelector));
        });
        return;
    }

    // graph.qq.com 的官方连接页有时默认快捷登录；仅在自己的帧内切到「扫码登录」。
    if (
        method === 'qq-qr' &&
        window !== window.top &&
        location.origin === 'https://graph.qq.com' &&
        ['/connect', '/connect/'].includes(location.pathname)
    ) {
        let referrer;
        try {
            referrer = new URL(document.referrer);
        } catch {
            return;
        }
        if (referrer.origin !== 'https://y.qq.com') return;
        retry(function () {
            if (Array.from(document.querySelectorAll('.scan-login-panel__title')).some(visible)) {
                return true;
            }
            const scan = Array.from(
                document.querySelectorAll('button.login-mode-switcher__item'),
            ).find(
                (node) => !node.disabled && visible(node) && node.textContent.trim() === '扫码登录',
            );
            if (!scan) return false;
            scan.click();
            return true;
        });
    }
})();
