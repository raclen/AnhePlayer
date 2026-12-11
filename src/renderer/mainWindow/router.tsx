import { createHashRouter, Navigate } from 'react-router';
import App from './App';
import { RoutePaths, startupPageRoute } from './routes';
import appConfig from '@infra/appConfig/renderer';

import SearchPage from './pages/SearchPage';
import ToplistPage from './pages/ToplistPage';
import ToplistDetailPage from './pages/ToplistDetailPage';
import RecommendSheetsPage from './pages/RecommendSheetsPage';
import NeteaseRecommendPage from './pages/NeteaseRecommendPage';
import QqMusicPage from './pages/QqMusicPage';
import LocalSheetPage from './pages/LocalSheetPage';
import SheetPage from './pages/SheetPage';
import AlbumPage from './pages/AlbumPage';
import ArtistPage from './pages/ArtistPage';
import LocalMusicPage from './pages/LocalMusicPage';
import DownloadPage from './pages/DownloadPage';
import RecentlyPlayedPage from './pages/RecentlyPlayedPage';
import PluginManagerPage from './pages/PluginManagerPage';
import SettingPage from './pages/SettingPage';
import ThemePage from './pages/ThemePage';
import NotFoundPage from './pages/NotFoundPage';

function StartupPageRedirect() {
    // 路由表先于配置初始化创建，进入根路由时再读取已保存的选择。
    const page = appConfig.getConfigByKey('customize.startupPage');
    return <Navigate to={startupPageRoute(page)} replace />;
}

const router = createHashRouter([
    {
        path: '/',
        Component: App,
        children: [
            {
                index: true,
                Component: StartupPageRedirect,
            },

            // ── 搜索 ──
            {
                path: `${RoutePaths.Search}/:query`,
                Component: SearchPage,
            },

            // ── 在线 ──
            {
                path: RoutePaths.Toplist,
                Component: ToplistPage,
            },
            {
                path: `${RoutePaths.ToplistDetail}/:platform`,
                Component: ToplistDetailPage,
            },
            {
                path: RoutePaths.RecommendSheets,
                Component: RecommendSheetsPage,
            },
            {
                path: RoutePaths.NeteaseRecommend,
                Component: NeteaseRecommendPage,
            },
            {
                path: RoutePaths.QqMusic,
                Component: QqMusicPage,
            },
            {
                // 旧链接（含子路径）也不能打开汽水账号专区；公开搜索与播放独立保留。
                path: `${RoutePaths.QishuiMusic}/*`,
                Component: StartupPageRedirect,
            },
            {
                path: RoutePaths.Radio,
                lazy: () =>
                    import('./pages/RadioPage').then((module) => ({ Component: module.default })),
            },

            // ── 详情页 ──
            {
                path: `${RoutePaths.LocalSheet}/:id`,
                Component: LocalSheetPage,
            },
            {
                path: `${RoutePaths.MusicSheet}/:platform/:id`,
                Component: SheetPage,
            },
            {
                path: `${RoutePaths.Album}/:platform/:id`,
                Component: AlbumPage,
            },
            {
                path: `${RoutePaths.Artist}/:platform/:id`,
                Component: ArtistPage,
            },

            // ── 本地 ──
            {
                path: RoutePaths.LocalMusic,
                Component: LocalMusicPage,
            },
            {
                path: RoutePaths.Download,
                Component: DownloadPage,
            },
            {
                path: RoutePaths.RecentlyPlayed,
                Component: RecentlyPlayedPage,
            },

            // ── 工具 ──
            {
                path: RoutePaths.PluginManager,
                Component: PluginManagerPage,
            },
            {
                path: RoutePaths.Setting,
                Component: SettingPage,
            },
            {
                path: RoutePaths.Theme,
                Component: ThemePage,
            },
            // ── 开发工具（仅 dev 模式） ──
            ...(__DEV__
                ? [
                      {
                          path: RoutePaths.ComponentShowcase,
                          lazy: () =>
                              import('./pages/ComponentShowcasePage').then((m) => ({
                                  Component: m.default,
                              })),
                      },
                  ]
                : []),

            // ── 兜底 ──
            {
                path: '*',
                Component: NotFoundPage,
            },
        ],
    },
]);

export default router;
