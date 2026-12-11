import { memo } from 'react';
import LyricPanel from './LyricPanel';
import './LyricStage.scss';

interface LyricStageProps {
    fontScale: number;
    lineSpacing: number;
    showTranslation: boolean;
}

/** 歌词舞台与经典/黑胶共用 AMLL，引擎负责逐字、对唱和弹簧换句。 */
const LyricStage = memo(function LyricStage(props: LyricStageProps) {
    return <LyricPanel {...props} stage />;
});

export default LyricStage;
