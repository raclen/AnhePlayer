import { useTranslation } from 'react-i18next';
import type { IQingtingProgram } from '@infra/radio/qingtingPrograms';
import { useRadioBroadcast } from '../services/radioAudioPlayer';

const programClock = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});
const programDate = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai' });

function programTime({ startsAt, endsAt }: IQingtingProgram) {
    return `${programClock.format(startsAt)}–${programClock.format(endsAt)}`;
}

export default function RadioBroadcastInfo() {
    const { t } = useTranslation();
    const broadcast = useRadioBroadcast();
    const current = broadcast?.current;
    const next = broadcast?.next;
    const title = current?.title || broadcast?.streamTitle;
    if (!title && !next) return null;

    return (
        <dl className="p-radio-explorer__broadcast">
            {title && (
                <div className="p-radio-explorer__broadcast-row">
                    <dt className="p-radio-explorer__broadcast-label">
                        {t('radio.broadcast_current')}
                    </dt>
                    <dd className="p-radio-explorer__broadcast-value">
                        <span className="p-radio-explorer__broadcast-title" title={title}>
                            {title}
                        </span>
                        {current && (
                            <span className="p-radio-explorer__broadcast-time">
                                {programTime(current)}
                            </span>
                        )}
                    </dd>
                </div>
            )}
            {next && (
                <div className="p-radio-explorer__broadcast-row p-radio-explorer__broadcast-row--next">
                    <dt className="p-radio-explorer__broadcast-label">{t('radio.next_program')}</dt>
                    <dd className="p-radio-explorer__broadcast-value">
                        <span className="p-radio-explorer__broadcast-title" title={next.title}>
                            {next.title}
                        </span>
                        <span className="p-radio-explorer__broadcast-time">
                            {programDate.format(next.startsAt) === programDate.format()
                                ? programTime(next)
                                : t('radio.program_time_tomorrow', { time: programTime(next) })}
                        </span>
                    </dd>
                </div>
            )}
        </dl>
    );
}
