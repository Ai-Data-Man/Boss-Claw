import { Button, message } from 'antd';
import { StarOutlined } from '@ant-design/icons';
import { useDataStore } from '@/store/useDataStore';
import { watchlistBlockReason } from '@/lib/bossclaw/watchlist';
import type { PendingItem } from '@/lib/bossclaw/types';

export default function WatchlistButton({ item }: { item: PendingItem }) {
  if (item.status === 'watchlisted' || watchlistBlockReason(item)) return null;
  return (
    <Button size="small" className="watchlist-save-button" icon={<StarOutlined />}
      title="特别关注，暂不投递：从普通队列移到独立暂存区"
      onClick={() => {
        const result = useDataStore.getState().watchlistPending(item.id);
        if (result.ok) message.success(result.message);
        else message.warning(result.message);
      }}>
      特别关注
    </Button>
  );
}
