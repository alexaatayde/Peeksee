import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, get } from './api';
import { subscribeAppointmentUpdates } from './liveUpdates';
import type { DashboardSummary } from './types';

/**
 * `GET /api/dashboard/summary` (P4) for the Secretary and Doctor / Specialist
 * dashboards. The server shapes it by capability; this hook only loads it,
 * refreshes on appointment changes from any portal, and keeps the last good
 * data on screen when a refresh fails (offline), with the error beside it.
 */
export function useDashboardSummary() {
  const [data, setData] = useState<DashboardSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const id = ++latest.current;
    setLoading(true);
    try {
      const res = await get<DashboardSummary>('/api/dashboard/summary');
      if (id !== latest.current) return;
      setData(res);
      setError(null);
    } catch (err) {
      if (id !== latest.current) return;
      const offline = typeof navigator !== 'undefined' && navigator.onLine === false;
      setError(
        offline
          ? "You're offline. The dashboard will refresh when the connection returns."
          : err instanceof ApiError
            ? err.message
            : 'Unable to load the dashboard',
      );
    } finally {
      if (id === latest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
  }, [reload]);

  useEffect(() => subscribeAppointmentUpdates(() => void reload()), [reload]);

  useEffect(() => {
    const onOnline = () => void reload();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, [reload]);

  return { data, error, loading, reload };
}
