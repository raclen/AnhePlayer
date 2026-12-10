import { useState } from 'react';
import { RotateCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { IPluginLoadFailure, PluginLoadFailureReason } from '@appTypes/infra/pluginManager';
import pluginManager from '@infra/pluginManager/renderer';
import { Badge } from '@renderer/mainWindow/components/ui/Badge';
import { Button } from '@renderer/mainWindow/components/ui/Button';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';

const REASON_LABELS: Record<PluginLoadFailureReason, string> = {
    'read-failed': 'plugin.load_read_failed',
    'empty-script': 'plugin.load_empty_script',
    'invalid-script': 'plugin.load_invalid_script',
    timeout: 'plugin.load_timeout',
    'worker-unavailable': 'plugin.load_worker_unavailable',
    'initialization-failed': 'plugin.load_initialization_failed',
};

export default function PluginLoadFailureItem({ failure }: { failure: IPluginLoadFailure }) {
    const { t } = useTranslation();
    const [retrying, setRetrying] = useState(false);

    const handleRetry = async () => {
        setRetrying(true);
        let success = false;
        try {
            success = await pluginManager.retryLoadPlugin(failure.fileId);
        } catch {
            // 不把桥接层或第三方脚本的原始异常展示到界面。
        } finally {
            setRetrying(false);
        }
        showToast(t(success ? 'plugin.retry_load_success' : 'plugin.retry_load_failed'), {
            type: success ? 'info' : 'warn',
        });
    };

    return (
        <div className="p-plugin-manager__item">
            <div className="p-plugin-manager__item-main">
                <div className="p-plugin-manager__item-info">
                    <div className="p-plugin-manager__item-title-row">
                        <h3 className="p-plugin-manager__item-name">
                            {failure.sourceName || t('plugin.unknown_source')}
                        </h3>
                        <Badge variant="tint" colorScheme="warn">
                            {t('status.load_error')}
                        </Badge>
                    </div>
                    <p className="p-plugin-manager__load-reason" aria-live="polite">
                        {t(REASON_LABELS[failure.reason])}
                    </p>
                </div>
                <div className="p-plugin-manager__item-right">
                    <Button
                        type="button"
                        variant="secondary"
                        size="sm"
                        icon={<RotateCw size={14} />}
                        loading={retrying}
                        onClick={handleRetry}
                    >
                        {t('plugin.retry_load')}
                    </Button>
                </div>
            </div>
        </div>
    );
}
