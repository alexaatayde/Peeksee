import { useEffect, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { Dashboard } from './pages/Dashboard';
import { ForgotPassword } from './pages/ForgotPassword';
import { Landing } from './pages/Landing';
import { Login } from './pages/Login';
import { PatientNew } from './pages/PatientNew';
import { PatientProfile } from './pages/PatientProfile';
import { Patients } from './pages/Patients';
import { Placeholder } from './pages/Placeholder';
import { Register } from './pages/Register';
import { ScreeningNew } from './pages/ScreeningNew';
import { ScreeningSession } from './pages/ScreeningSession';
import { Users } from './pages/Users';
import { useAuth } from './stores/auth';
import { useMeta } from './stores/meta';

/** Route guard: requires any signed-in user. */
function RequireAuth({ children }: { children: ReactElement }) {
  const status = useAuth((s) => s.status);
  const sessionExpired = useAuth((s) => s.sessionExpired);
  const location = useLocation();
  if (status === 'loading') {
    return (
      <div className="min-h-screen flex items-center justify-center bg-canvas">
        <span aria-hidden className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-sky-200 border-t-[#185699]" />
      </div>
    );
  }
  if (status !== 'signedIn') {
    return <Navigate to={sessionExpired ? '/login?expired=1' : '/login'} state={{ from: location }} replace />;
  }
  return children;
}

/** Shell wrapper that renders the Stitch app chrome around a page. */
function ShellPage({ children }: { children: ReactElement }) {
  const location = useLocation();
  return <AppShell pathname={location.pathname}>{children}</AppShell>;
}

export function App() {
  const fetchMe = useAuth((s) => s.fetchMe);
  const fetchMeta = useMeta((s) => s.fetchMeta);

  useEffect(() => {
    void fetchMe();
    void fetchMeta();
  }, [fetchMe, fetchMeta]);

  return (
    <Routes>
      <Route path="/" element={<Landing />} />
      <Route path="/login" element={<Login />} />
      <Route path="/login/:role" element={<Login />} />
      <Route path="/register" element={<Register />} />
      <Route path="/register/:role" element={<Register />} />
      <Route path="/forgot-password" element={<ForgotPassword />} />

      <Route
        path="/dashboard"
        element={
          <RequireAuth>
            <ShellPage>
              <Dashboard />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/patients"
        element={
          <RequireAuth>
            <ShellPage>
              <Patients />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/patients/new"
        element={
          <RequireAuth>
            <ShellPage>
              <PatientNew />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/patients/:id"
        element={
          <RequireAuth>
            <ShellPage>
              <PatientProfile />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/screenings/new"
        element={
          <RequireAuth>
            <ShellPage>
              <ScreeningNew />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/screenings/:id"
        element={
          <RequireAuth>
            <ShellPage>
              <ScreeningSession />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/users"
        element={
          <RequireAuth>
            <ShellPage>
              <Users />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/reports"
        element={
          <RequireAuth>
            <ShellPage>
              <Placeholder
                title="Patient Reports"
                phase="Phase 2"
                description="The screening report index with search, status filters, and the full examination record — built later in Phase 2 (reports)."
              />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/appointments"
        element={
          <RequireAuth>
            <ShellPage>
              <Placeholder
                title="Appointments"
                phase="Phase 3"
                description="Appointment list, confirm/decline, and the reschedule calendar — built in Phase 3."
              />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/activity-logs"
        element={
          <RequireAuth>
            <ShellPage>
              <Placeholder
                title="Activity Logs"
                phase="Phase 3"
                description="The append-only audit log feed with filters — built in Phase 3."
              />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/settings"
        element={
          <RequireAuth>
            <ShellPage>
              <Placeholder
                title="Settings"
                phase="Phase 4"
                description="Account & profile and session/device settings — built in Phase 4."
              />
            </ShellPage>
          </RequireAuth>
        }
      />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
