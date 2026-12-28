import { RefreshCw } from 'lucide-react';
import { useWebUpdate } from '../../lib/webUpdate';

export function UpdateBanner() {
  const ready = useWebUpdate((s) => s.ready);
  if (!ready) return null;
  return (
    <button
      onClick={() => window.location.reload()}
      className="fixed top-4 left-1/2 -translate-x-1/2 z-[95] flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-white shadow-lg"
    >
      <RefreshCw size={16} /> 새 버전이 있습니다 · 새로고침
    </button>
  );
}
