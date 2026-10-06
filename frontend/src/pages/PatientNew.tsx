import { Link, useNavigate } from 'react-router-dom';
import { post } from '../lib/api';
import type { Patient } from '../lib/types';
import { useAuth } from '../stores/auth';
import { PatientForm, type PatientFormValues } from './PatientForm';

const CAN_WRITE = ['superadmin', 'admin', 'healthworker'];

/** Walk-in patient creation by an operator (healthworker/admin/superadmin). */
export function PatientNew() {
  const navigate = useNavigate();
  const role = useAuth((s) => s.user?.role);

  if (role && !CAN_WRITE.includes(role)) {
    return (
      <div className="mx-auto w-full max-w-3xl">
        <div className="bg-white shadow-soft-card border border-slate-200/80 rounded-2xl p-10 text-center space-y-3">
          <p className="text-sm font-semibold text-slate-700">Patients self-register from the Patient Portal.</p>
          <Link to="/patients" className="text-xs font-semibold text-[#185699] hover:underline inline-block">
            Back to patients
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-3xl">
      <PatientForm
        submitLabel="Create Patient"
        onCancel={() => navigate('/patients')}
        onSubmit={async (values: PatientFormValues) => {
          const res = await post<{ patient: Patient }>('/api/patients', {
            fullName: values.fullName,
            dob: values.dob,
            gender: values.gender,
            phone: values.phone || undefined,
            email: values.email || undefined,
            address: values.address || undefined,
          });
          navigate(`/patients/${res.patient.id}`);
        }}
      />
    </div>
  );
}
