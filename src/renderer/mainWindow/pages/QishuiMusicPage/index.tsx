import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { AudioLines, Search } from 'lucide-react';
import { Button } from '../../components/ui/Button';
import { Input } from '../../components/ui/Input';
import { searchRoute } from '../../routes';
import './index.scss';

/**
 * 汽水音乐账号页
 *
 * 账号能力尚未接入，因此这里只展示状态说明与公开搜索入口。
 * 不展示任何公开榜单/歌单/推荐，避免把公开数据伪装成账号私有数据。
 */
export default function QishuiMusicPage() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [keyword, setKeyword] = useState('');

    const handleSearch = (event: FormEvent) => {
        event.preventDefault();
        const query = keyword.trim();
        if (!query) return;
        navigate(searchRoute(query));
    };

    return (
        <div className="p-qishui-music">
            <div className="p-qishui-music__header">
                <div className="p-qishui-music__brand">
                    <div className="p-qishui-music__brand-icon">
                        <AudioLines size={26} />
                    </div>
                    <div className="p-qishui-music__brand-text">
                        <div className="p-qishui-music__brand-title-row">
                            <h2>{t('qishui.nav_title')}</h2>
                            <span className="p-qishui-music__status-tag">
                                {t('qishui.account_unavailable_short')}
                            </span>
                        </div>
                        <p>{t('qishui.account_unavailable_desc')}</p>
                    </div>
                </div>
            </div>

            <div className="p-qishui-music__notice-card">
                <AudioLines size={48} strokeWidth={1.5} color="var(--color-text-secondary)" />
                <h3>{t('qishui.account_unavailable_title')}</h3>
                <p>{t('qishui.account_unavailable_body')}</p>
                <p className="p-qishui-music__notice-hint">{t('qishui.private_data_hint')}</p>
            </div>

            <div className="p-qishui-music__search-card">
                <div className="p-qishui-music__search-text">
                    <h3>{t('qishui.public_search_title')}</h3>
                    <p>{t('qishui.public_search_desc')}</p>
                </div>
                <form className="p-qishui-music__search-form" onSubmit={handleSearch}>
                    <Input
                        prefix={<Search size={14} />}
                        placeholder={t('qishui.public_search_placeholder')}
                        value={keyword}
                        onChange={(event) => setKeyword(event.target.value)}
                        allowClear
                        onClear={() => setKeyword('')}
                    />
                    <Button
                        type="submit"
                        variant="primary"
                        size="md"
                        icon={<Search size={16} />}
                        disabled={!keyword.trim()}
                    >
                        {t('common.search')}
                    </Button>
                </form>
                <p className="p-qishui-music__search-hint">{t('qishui.public_search_hint')}</p>
            </div>
        </div>
    );
}
