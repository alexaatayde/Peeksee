import { lazy, Suspense, useEffect, type ReactElement } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { AppShell } from './components/AppShell';
import { AdminShell } from './components/admin/AdminShell';
import { PatientLayout } from './components/patient/PatientLayout';
import { ActivityLogs } from './pages/ActivityLogs';
import { Appointments } from './pages/Appointments';
import { ChangePassword } from './pages/ChangePassword';
import { AdminDashboard } from './pages/admin/AdminDashboard';
import { AdminActivityLogs } from './pages/admin/AdminActivityLogs';
import { Facilities } from './pages/admin/Facilities';
import { Sessions } from './pages/admin/Sessions';
import { AIModel } from './pages/admin/AIModel';
import { Device } from './pages/admin/Device';
import { Consent } from './pages/admin/Consent';
import { Email } from './pages/admin/Email';
import { Backup } from './pages/admin/Backup';
import { SystemSettings } from './pages/admin/SystemSettings';
import { Dashboard } from './pages/Dashboard';
import { ForgotPassword } from './pages/ForgotPassword';
import { Landing } from './pages/Landing';
import { Login } from './pages/Login';
import { PatientNew } from './pages/PatientNew';
import { Patients } from './pages/Patients';
import { PatientProfile } from './pages/PatientProfile';
import { Settings } from './pages/Settings';
import { Register } from './pages/Register';
import { ResetPassword } from './pages/ResetPassword';
import { ActivateAccount } from './pages/ActivateAccount';
import { ConfirmEmailChange } from './pages/ConfirmEmailChange';
import { Reports } from './pages/Reports';
import { ScreeningSessions } from './pages/ScreeningSessions';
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
import { OfflineChanges } from './pages/OfflineChanges';
import { MyActivity } from './pages/MyActivity';
import { RoleNotAssigned } from './pages/RoleNotAssigned';
import { isUnassignedHealthWorker } from './lib/clinicRoles';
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
  // After a SuperAdmin reset with "require change": nothing else until a new password is set.
  if (user?.mustChangePassword) {
    return <Navigate to="/change-password" replace />;
  }
  // No clinic role yet: the server refuses every clinic call, so show why instead of empty pages.
  if (isUnassignedHealthWorker(user)) {
    return <RoleNotAssigned />;
  }
  return children;
}

/** Old /users links (bookmarks) → the SuperAdmin portal's Users screen. */
function UsersRedirect() {
  const location = useLocation();
  return <Navigate to={`/admin/users${location.search}`} replace />;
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
    return <Navigate to={portal ? portalHome(portal, null, user?.role) : '/'} replace />;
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
      <Route path="/forgot-password/:role" element={<ForgotPassword />} />
      <Route path="/reset-password" element={<ResetPassword />} />
      <Route path="/activate-account" element={<ActivateAccount />} />
      <Route path="/confirm-email" element={<ConfirmEmailChange />} />
      <Route path="/verify-email" element={<VerifyEmail />} />
      <Route path="/change-password" element={<ChangePassword />} />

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
        path="/screenings"
        element={
          <RequireAuth>
            <ShellPage>
              <ScreeningSessions />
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
      <Route path="/users" element={<UsersRedirect />} />

      {/* SuperAdmin portal (docs/peeksee-superadmin-handoff). AdminShell
          admits SuperAdmins only; the server returns 403 to everyone else. */}
      <Route
        path="/admin"
        element={
          <RequireAuth>
            <AdminShell />
          </RequireAuth>
        }
      >
        <Route index element={<AdminDashboard />} />
        <Route path="users" element={<Users />} />
        <Route path="facilities" element={<Facilities />} />
        <Route path="sessions" element={<Sessions />} />
        {/* SuperAdmin audit view; Admins keep their clinic Activity Logs at /activity-logs. */}
        <Route path="activity-logs" element={<AdminActivityLogs />} />
        {/* Existing page, restyled in Phase 5. */}
        <Route path="ai-model" element={<AIModel />} />
        <Route path="device" element={<Device />} />
        <Route path="consent" element={<Consent />} />
        <Route path="email" element={<Email />} />
        <Route path="backup" element={<Backup />} />
        <Route path="settings" element={<SystemSettings />} />
        {/* The SuperAdmin's own profile, password and devices (user menu → My profile). */}
        <Route path="profile" element={<Settings />} />
        <Route path="*" element={<Navigate to="/admin" replace />} />
      </Route>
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
              <Appointments key="list" />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/appointments/book"
        element={
          <RequireAuth>
            <ShellPage>
              <Appointments key="book" startBooking />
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
        path="/my-activity"
        element={
          <RequireAuth>
            <ShellPage>
              <MyActivity />
            </ShellPage>
          </RequireAuth>
        }
      />
      <Route
        path="/offline-changes"
        element={
          <RequireAuth>
            <ShellPage>
              <OfflineChanges />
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
