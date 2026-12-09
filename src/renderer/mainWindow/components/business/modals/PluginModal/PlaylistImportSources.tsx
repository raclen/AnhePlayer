import { useRef, useState, type ChangeEvent } from 'react';
import { CloudDownload, FileMusic, ListPlus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { LOCAL_PLUGIN_NAME } from '@common/constant';
import { readLxPlaylists, type LxPlaylist } from '@infra/musicSheet/common/lxPlaylist';
import { useSortedSupportedPlugins } from '@infra/pluginManager/renderer/hooks';
import Modal from '@renderer/mainWindow/components/ui/Modal';
import { showModal } from '@renderer/mainWindow/components/ui/Modal/modalManager';
import { showToast } from '@renderer/mainWindow/components/ui/Toast';

interface Props {
    close: () => void;
    type: 'importMusicSheet' | 'importMusicItem';
    onSelectPlugin: (plugin: IPlugin.IPluginDelegate) => void;
}

export default function PlaylistImportSources({ close, type, onSelectPlugin }: Props) {
    const { t } = useTranslation();
    const plugins = useSortedSupportedPlugins(type);
    const fileInput = useRef<HTMLInputElement>(null);
    const [reading, setReading] = useState(false);
    const [sheets, setSheets] = useState<LxPlaylist[]>([]);
    const isSheet = type === 'importMusicSheet';
    const pickingSheet = sheets.length > 0;

    function chooseSheet(sheet: LxPlaylist) {
        if (sheet.skipped) {
            showToast(t('playlist.lx_skipped', { count: sheet.skipped }), { type: 'warn' });
        }
        close();
        showModal('AddMusicToSheetModal', {
            musicItems: sheet.musicItems,
            suggestedName: sheet.name,
        });
    }

    async function readFile(event: ChangeEvent<HTMLInputElement>) {
        const file = event.target.files?.[0];
        event.target.value = '';
        if (!file || reading) return;
        setReading(true);
        try {
            const parsed = await readLxPlaylists(file);
            if (!parsed.some((sheet) => sheet.musicItems.length)) {
                showToast(t('playlist.lx_empty'), { type: 'warn' });
            } else if (parsed.length === 1) {
                chooseSheet(parsed[0]);
            } else {
                setSheets(parsed);
            }
        } catch (error) {
            showToast(
                t(error instanceof RangeError ? 'playlist.lx_too_large' : 'playlist.lx_invalid'),
                { type: 'warn' },
            );
        } finally {
            setReading(false);
        }
    }

    return (
        <Modal
            open
            onClose={close}
            closable={!reading}
            closeOnBackdrop={!reading}
            closeOnEscape={!reading}
            title={
                pickingSheet
                    ? t('playlist.lx_choose_sheet')
                    : t(
                          isSheet
                              ? 'plugin.method_import_music_sheet'
                              : 'plugin.method_import_music_item',
                      )
            }
            size="md"
        >
            <div className="plugin-modal__sheet-list" aria-busy={reading}>
                {isSheet && !pickingSheet && (
                    <>
                        <button
                            type="button"
                            className="plugin-modal__sheet-item"
                            disabled={reading}
                            onClick={() => {
                                close();
                                showModal('NeteaseSheetImportModal');
                            }}
                        >
                            <CloudDownload size={16} />
                            <span>{t('playlist.source_import_entry')}</span>
                        </button>
                        <input
                            ref={fileInput}
                            type="file"
                            accept=".lxmc,.json"
                            hidden
                            onChange={readFile}
                        />
                        <button
                            type="button"
                            className="plugin-modal__sheet-item"
                            disabled={reading}
                            onClick={() => fileInput.current?.click()}
                        >
                            <FileMusic size={16} />
                            <span>
                                {reading ? t('common.loading') : t('playlist.lx_import_file')}
                            </span>
                        </button>
                    </>
                )}
                {pickingSheet
                    ? sheets.map((sheet, index) => (
                          <button
                              key={index}
                              type="button"
                              className="plugin-modal__sheet-item"
                              disabled={!sheet.musicItems.length}
                              onClick={() => chooseSheet(sheet)}
                          >
                              <ListPlus size={16} />
                              <span>
                                  {sheet.name || t('playlist.lx_unnamed', { index: index + 1 })}
                              </span>
                              <small>
                                  {t('local_music.song_count', { count: sheet.musicItems.length })}
                              </small>
                          </button>
                      ))
                    : plugins
                          .filter((p) => p.platform !== LOCAL_PLUGIN_NAME)
                          .map((p) => (
                              <button
                                  key={p.hash}
                                  type="button"
                                  className="plugin-modal__sheet-item"
                                  disabled={reading}
                                  onClick={() => onSelectPlugin(p)}
                              >
                                  <ListPlus size={16} />
                                  <span>{p.platform}</span>
                              </button>
                          ))}
            </div>
        </Modal>
    );
}
