import { lazy, Suspense, useEffect, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { PatientLayout } from './components/patient/PatientLayout';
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
import { BookAppointment } from './pages/patient/BookAppointment';
import { MyAppointments } from './pages/patient/MyAppointments';
import { MyReports } from './pages/patient/MyReports';
import { PatientDashboard } from './pages/patient/PatientDashboard';
import { SettingsAccount } from './pages/patient/SettingsAccount';
import { SettingsDevices } from './pages/patient/SettingsDevices';
import { portalForRole, portalHome, useAuth } from './stores/auth';

// The Report Viewer carries react-pdf/pdfjs, so it loads on its own.
const ReportViewer = lazy(() => import('./pages/patient/ReportViewer'));
import { useMeta } from './stores/meta';

function SessionSpinner() {
  return (
    <div className="min-h-screen flex items-center justify-center bg-canvas">
      <span aria-hidden className="inline-block h-8 w-8 animate-spin rounded-full border-2 border-sky-200 border-t-[#185699]" />
    </div>
  );
}

/** Route guard for the operator (Admin / SuperAdmin / Healthworker) screens.
 *  Patient accounts never render these: every operator route, including
 *  /patients/:id and /screenings/:id, sends them to the patient portal. */
function RequireAuth({ children }: { children: ReactElement }) {
  const status = useAuth((s) => s.status);
  const sessionExpired = useAuth((s) => s.sessionExpired);
  const user = useAuth((s) => s.user);
  const location = useLocation();
  if (status === 'loading') return <SessionSpinner />;
  if (status !== 'signedIn') {
    return <Navigate to={sessionExpired ? '/login?expired=1' : '/login'} state={{ from: location }} replace />;
  }
  if (user?.role === 'patient') {
    return <Navigate to="/patient" replace />;
  }
  return children;
}

/** Route guard for the patient portal (/patient/*): patient accounts only.
 *  Operators are sent back to their own portal home. */
function RequirePatient({ children }: { children: ReactElement }) {
  const status = useAuth((s) => s.status);
  const sessionExpired = useAuth((s) => s.sessionExpired);
  const user = useAuth((s) => s.user);
  const location = useLocation();
  if (status === 'loading') return <SessionSpinner />;
  if (status !== 'signedIn') {
    return (
      <Navigate to={sessionExpired ? '/login/patient?expired=1' : '/login/patient'} state={{ from: location }} replace />
    );
  }
  if (user?.role !== 'patient') {
    const portal = user ? portalForRole(user.role) : null;
    return <Navigate to={portal ? portalHome(portal, null) : '/'} replace />;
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

      {/* Patient portal: own routes, layout and guard (docs/peeksee-ui-handoff). */}
      <Route
        path="/patient"
        element={
          <RequirePatient>
            <PatientLayout />
          </RequirePatient>
        }
      >
        <Route index element={<PatientDashboard />} />
        <Route path="reports" element={<MyReports />} />
        <Route
          path="reports/:screeningId"
          element={
            <Suspense fallback={null}>
              <ReportViewer />
            </Suspense>
          }
        />
        <Route path="appointments" element={<MyAppointments />} />
        <Route path="appointments/book" element={<BookAppointment />} />
        <Route path="settings" element={<SettingsAccount />} />
        <Route path="settings/devices" element={<SettingsDevices />} />
        <Route path="*" element={<Navigate to="/patient" replace />} />
      </Route>

      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}
