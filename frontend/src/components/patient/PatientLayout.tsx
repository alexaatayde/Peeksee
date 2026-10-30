import { useEffect, useState } from 'react';
import { Outlet } from 'react-router-dom';
import { applyPendingUpdate } from '../../lib/pwa';
import { useConnectivity } from '../../stores/connectivity';
import { AppHeader } from './AppHeader';
import { PatientProvider } from './PatientContext';

/**
 * Patient portal page frame: --pk-bg page, 1440px max width, 32px gutters
 * (16px ≤760px), the patient header, then the routed screen. Separate from the
 * operator AppShell; only the auth, connectivity and PWA plumbing is shared.
 */
export function PatientLayout() {
  const online = useConnectivity((s) => s.online);
  const [updateReady, setUpdateReady] = useState(false);

  useEffect(() => {
    const handler = () => setUpdateReady(true);
    window.addEventListener('peeksee:update-ready', handler);
    return () => window.removeEventListener('peeksee:update-ready', handler);
  }, []);

  return (
    <PatientProvider>
      <div className="min-h-screen bg-pk-bg font-pk text-pk-ink text-[15px] leading-[1.45] antialiased">
        {!online && (
          <div role="status" className="px-4 py-2 text-center text-[13px] font-medium bg-pk-fill text-pk-text2">
            You're offline. Changes will sync when the connection returns.
          </div>
        )}
        {updateReady && (
          <div role="status" className="flex items-center justify-center gap-3 px-4 py-1.5 text-[13px] font-medium bg-pk-fill text-pk-text2">
            <span>A new version of Peeksee is ready.</span>
            <button
              type="button"
              onClick={() => {
                applyPendingUpdate();
                setUpdateReady(false);
              }}
              className="min-h-[44px] px-4 rounded-full border border-pk-border-active bg-white text-pk-ink font-semibold cursor-pointer hover:bg-pk-fill"
            >
              Reload now
            </button>
          </div>
        )}
        <div className="max-w-pk-page mx-auto px-8 pb-12 max-[760px]:px-4 max-[760px]:pb-8">
          <AppHeader />
          <Outlet />
        </div>
      </div>
    </PatientProvider>
  );
}
