import { useState, useRef, useCallback, useEffect } from 'react';
import { RequestStatus } from '@common/constant';
import { compositeKey } from '@common/mediaKey';
import pluginManager from '@infra/pluginManager/renderer';
import { describeLxFailure } from '@infra/pluginManager/common/lxRuntime';

type SheetErrorKey = 'playlist.not_public' | 'playlist.invalid_response';

/**
 * useSheetDetail — 远程歌单详情 hook
 *
 * 分页加载歌单内歌曲列表，自动合并插件返回的 sheetItem 元数据。
 * 首次 mount 立即触发第一页加载。
 */
export function useSheetDetail(originalItem: IMusic.IMusicSheetItem) {
    const [sheetItem, setSheetItem] = useState<IMusic.IMusicSheetItem>(originalItem);
    const [musicList, setMusicList] = useState<IMusic.IMusicItem[]>([]);
    const [requestStatus, setRequestStatus] = useState<RequestStatus>(RequestStatus.Idle);
    const [isEnd, setIsEnd] = useState(false);
    const [errorKey, setErrorKey] = useState<SheetErrorKey>();

    const pageRef = useRef(1);
    const pendingRef = useRef(false);
    const requestRef = useRef<AbortController | null>(null);
    const itemKeyRef = useRef(compositeKey(originalItem.platform, originalItem.id));

    const fetchPage = useCallback(
        async (item: IMusic.IMusicSheetItem, page: number, isFirstPage: boolean) => {
            if (pendingRef.current) return;
            pendingRef.current = true;
            const controller = new AbortController();
            requestRef.current = controller;
            setErrorKey(undefined);
            setRequestStatus(RequestStatus.Pending);

            const key = compositeKey(item.platform, item.id);

            try {
                const result = await pluginManager.callPluginMethod({
                    platform: item.platform,
                    method: 'getMusicSheetInfo',
                    args: [item, page],
                    signal: controller.signal,
                });

                if (
                    controller.signal.aborted ||
                    requestRef.current !== controller ||
                    itemKeyRef.current !== key
                )
                    return;

                const resMusicList = result?.musicList ?? [];
                const resIsEnd = result?.isEnd ?? true;

                if (result?.sheetItem) {
                    setSheetItem((prev) => ({ ...prev, ...result.sheetItem }));
                }

                setMusicList((prev) => (isFirstPage ? resMusicList : [...prev, ...resMusicList]));
                setIsEnd(resIsEnd);
                setRequestStatus(RequestStatus.Done);
                pageRef.current = page;
            } catch (error) {
                if (
                    controller.signal.aborted ||
                    requestRef.current !== controller ||
                    itemKeyRef.current !== key
                )
                    return;
                const failure = describeLxFailure(error);
                setErrorKey(
                    failure.code === 'playlist-unavailable'
                        ? 'playlist.not_public'
                        : failure.code === 'invalid-response'
                          ? 'playlist.invalid_response'
                          : undefined,
                );
                setRequestStatus(RequestStatus.Error);
            } finally {
                if (requestRef.current === controller) {
                    requestRef.current = null;
                    pendingRef.current = false;
                }
            }
        },
        [],
    );

    useEffect(() => {
        requestRef.current?.abort();
        requestRef.current = null;
        itemKeyRef.current = compositeKey(originalItem.platform, originalItem.id);
        pendingRef.current = false;
        setErrorKey(undefined);
        setSheetItem(originalItem);
        setMusicList([]);
        setIsEnd(false);
        pageRef.current = 1;
        fetchPage(originalItem, 1, true);
        return () => {
            // 离开后连同请求归属一起作废，重开同一歌单也不接收旧结果。
            requestRef.current?.abort();
            requestRef.current = null;
            pendingRef.current = false;
        };
    }, [originalItem.platform, originalItem.id, fetchPage]);

    const loadMore = useCallback(() => {
        if (isEnd || pendingRef.current) return;
        fetchPage(sheetItem, pageRef.current + 1, false);
    }, [isEnd, sheetItem, fetchPage]);

    const retry = useCallback(() => {
        const isFirstPage = pageRef.current <= 1 && musicList.length === 0;
        fetchPage(sheetItem, isFirstPage ? 1 : pageRef.current + 1, isFirstPage);
    }, [sheetItem, musicList.length, fetchPage]);

    return { sheetItem, musicList, requestStatus, isEnd, errorKey, loadMore, retry };
}
