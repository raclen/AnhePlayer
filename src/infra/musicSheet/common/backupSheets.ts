import { isRadioMedia } from '@common/radioBrowser';
import type { IBackupSheet } from '@appTypes/infra/backup';
import { LEGACY_RADIO_FAVORITE_SHEET_ID } from './constant';

export function withoutRadioInBackup(sheets: IBackupSheet[]): IBackupSheet[] {
    return sheets
        .filter(({ id }) => id !== LEGACY_RADIO_FAVORITE_SHEET_ID)
        .map((sheet) => ({
            ...sheet,
            musicList: (sheet.musicList ?? []).filter((item) => item && !isRadioMedia(item)),
        }));
}
