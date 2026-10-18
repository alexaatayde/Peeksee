import { useEffect, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { ActivityLogs } from './pages/ActivityLogs';
import { Appointments } from './pages/Appointments';
import { Dashboard } from './pages/Dashboard';
import { ForgotPassword } from './pages/ForgotPassword';
import { Landing } from './pages/Landing';
import { Login } from './pages/Login';
import { PatientNew } from './pages/PatientNew';
import { PatientProfile } from './pages/PatientProfile';
import { Settings } from './pages/Settings';
import { Register } from './pages/Register';
import { Reports } from './pages/Reports';
import { ScreeningNew } from './pages/ScreeningNew';
import { ScreeningSession } from './pages/ScreeningSession';
import { Users } from './pages/Users';
import { VerifyEmail } from './pages/VerifyEmail';
import { useAuth } from './stores/auth';
import { useMeta } from './stores/meta';

/** Route guard: requires any signed-in user. Patient-portal users are kept
 *  to their own screens (own record + screening results) — operator routes
 *  redirect them to the patient home instead of rendering an empty page. */
function RequireAuth({ children }: { children: ReactElement }) {
  const status = useAuth((s) => s.status);
  const sessionExpired = useAuth((s) => s.sessionExpired);
  const user = useAuth((s) => s.user);
  const patientId = useAuth((s) => s.patientId);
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
  const patientRoute =
    /^\/patients\/\d+$/.test(location.pathname) || /^\/screenings\/\d+$/.test(location.pathname);
  if (user?.role === 'patient' && !patientRoute) {
    return <Navigate to={patientId ? `/patients/${patientId}` : '/'} replace />;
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
      <Route path="/verify-email" element={<VerifyEmail />} />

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
              <Reports />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/appointments"
        element={
          <RequireAuth>
            <ShellPage>
              <Appointments />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/activity-logs"
        element={
          <RequireAuth>
            <ShellPage>
              <ActivityLogs />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/settings"
        element={
          <RequireAuth>
            <ShellPage>
              <Settings />
            </ShellPage>
          </RequireAuth>
        }
      />

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
