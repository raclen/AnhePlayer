/**
 * 辅助窗口（歌词 / 迷你模式）Renderer 初始化
 *
 * 按依赖顺序 setup 辅助窗口需要的 infra 模块。
 *
 * 初始化顺序:
 *   1. appConfig（最先）
 *   2. i18n
 */
import './global.scss';

import appConfig from '@infra/appConfig/renderer';
import i18n from '@infra/i18n/renderer';
import { whenGlobalContextReady } from '@infra/tauriBridge/bridges/globalContext';
import { setupAppearance } from '@renderer/common/appearance';

export default async function bootstrapAuxiliaryWindow(): Promise<void> {
    // Phase 1: appConfig 必须最先初始化
    await appConfig.setup();

    // Phase 1.2: 与主窗口共用「减少模糊」配置，避免歌词 / 迷你模式仍走模糊
    setupAppearance({ appConfig });

    // Phase 2: 无相互依赖的模块并行初始化
    await Promise.all([i18n.setup(), whenGlobalContextReady()]);
}
