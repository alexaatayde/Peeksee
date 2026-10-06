export interface Patient {
  id: number;
  patient_code: string | null;
  user_id: number | null;
  full_name: string;
  dob: string;
  gender: string;
  phone: string | null;
  email: string | null;
  address: string | null;
  status: 'pending' | 'verified' | 'active' | 'archived';
  verified_by: number | null;
  verified_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PatientListResponse {
  patients: Patient[];
  total: number;
  page: number;
  pageSize: number;
}

export interface Screening {
  id: number;
  screening_code: string;
  patient_id: number;
  operator_id: number;
  laterality: 'od' | 'os' | 'unspecified';
  status: 'in_progress' | 'captured' | 'analyzed' | 'pending_review' | 'completed' | 'cancelled';
  timings: string;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface ScreeningImage {
  id: number;
  screening_id: number;
  eye: 'od' | 'os';
  image_path: string;
  captured_at: string;
}

export interface ScreeningDetail {
  screening: Screening;
  images: ScreeningImage[];
  patient: Patient;
}

export interface GpioStatus {
  provider: 'mock' | 'raspberrypi';
  mode: 'off' | 'ir' | 'white';
  intensity: number;
  available: boolean;
  details?: string;
}

export interface DashboardStats {
  totalPatients: number;
  activeSessions: number;
  screeningsToday: number;
  completedToday: number;
  ageDistribution: { label: string; male: number; female: number }[];
  monthly: Record<string, { male: number; female: number }>;
  appointments: { total: number; note: string };
}

export interface ManagedUser {
  id: number;
  email: string;
  fullName: string;
  phone: string | null;
  role: string;
  status: 'pending' | 'active' | 'disabled';
  facilityCode: string | null;
  lastLoginAt: string | null;
}

export interface UserListResponse {
  users: ManagedUser[];
  total: number;
  page: number;
  pageSize: number;
}

export function ageOf(dob: string): number {
  const d = new Date(dob);
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}
