import fs from 'node:fs';
import path from 'node:path';
import PDFDocument from 'pdfkit';
import { getBranding, type Branding } from './portalSettings.js';
import type Database from 'better-sqlite3-multiple-ciphers';
import { currentEyeResults } from './currentResults.js';
import type { AppConfig } from '../config.js';
import { Errors } from '../lib/ApiError.js';
import { createFileVault, type FileVault } from '../lib/fileVault.js';
import { Writable } from 'node:stream';
import type { Classification } from './inferenceService.js';

/**
 * PDFKit report generators (Increment 3). Two documents per screening:
 *  - provider_chart: "PRELIMINARY CATARACT SCREENING REPORT" — the medical
 *    chart matching the Stitch report-modal document layout (§4.5): header
 *    band, patient block, RIGHT EYE (OD) | LEFT EYE (OS) side-by-side with fundus
 *    photograph, Grad-CAM, findings I–V, interpretation, classification
 *    badge, confidence, physician footer.
 *  - patient_sheet: "PATIENT INFORMATION SHEET" — plain-language summary,
 *    referral recommendation, disclaimer. (Audit M5: the sheet used to carry
 *    a "follow your screening live" pairing QR for a patient app that does
 *    not exist and a token nothing could redeem; it was removed.)
 * Both carry the patient ID and the report reference number. Both carry the
 * screening-vs-diagnosis disclaimer (a preliminary screening result is not a
 * diagnosis and requires ophthalmologist confirmation).
 */

export type ReportType = 'provider_chart' | 'patient_sheet';

export const REPORT_TYPES: ReportType[] = ['provider_chart', 'patient_sheet'];

export const REPORT_TYPE_TITLES: Record<ReportType, string> = {
  provider_chart: 'PRELIMINARY CATARACT SCREENING REPORT',
  patient_sheet: 'PATIENT INFORMATION SHEET',
};

export interface ReportRow {
  id: number;
  screening_id: number;
  report_type: ReportType;
  reference: string;
  version: number;
  pdf_path: string;
  pairing_token_hash: string | null;
  generated_by: number | null;
  generated_at: string;
}

export interface AiResultRow {
  id: number;
  screening_id: number;
  eye: 'od' | 'os';
  classification: Classification;
  confidence: number;
  inference_time_ms: number;
  model_version: string;
  provider: 'mock' | 'onnx';
  preprocess_time_ms: number | null;
  grad_cam_path: string | null;
  processed_image_path: string | null;
  seed: string | null;
  created_at: string;
}

export interface ScreeningImageRow {
  id: number;
  screening_id: number;
  eye: 'od' | 'os';
  image_path: string;
  shot_index: number;
  capture_group: string | null;
  /** migration 013; null on images captured before it existed. */
  capture_source?: string | null;
  captured_at: string;
}

/* ------------------------------------------------------------- palette --- */

const BRAND = '#185699';
const INK = '#0f172a';
const MUTED = '#64748b';
const HAIRLINE = '#e2e8f0';

const CLASS_STYLE: Record<Classification, { fill: string; text: string; label: string }> = {
  normal: { fill: '#d1fae5', text: '#047857', label: 'Normal' },
  referral: { fill: '#ffe4e6', text: '#be123c', label: 'Referral Needed' },
  inconclusive: { fill: '#fef3c7', text: '#b45309', label: 'Inconclusive' },
};

/* -------------------------------------------------------------- text --- */

export const DISCLAIMER =
  'This report is an AI-assisted preliminary screening result and is NOT a diagnosis. ' +
  'The result must be reviewed and confirmed by a qualified ophthalmologist before any ' +
  'clinical decision is made.';

/** Findings I–V + interpretation, template-derived from the classification
 *  (the INT8 model outputs the class only; findings describe the class). */
export function buildFindings(classification: Classification): { sections: string[]; interpretation: string } {
  if (classification === 'referral') {
    return {
      sections: [
        'I. Optic Disc: The optic disc is partially visualized with reduced definition of the disc margins secondary to decreased fundus clarity.',
        'II. Retinal Vessels: Retinal vessels are faintly visualized with reduced contrast and apparent obscuration.',
        'III. Macula and Fovea: The macular and foveal regions are partially obscured, limiting detailed assessment.',
        'IV. Retina: The visible retinal background demonstrates diffuse haziness and reduced contrast, with limited visualization of the posterior pole. No definite focal retinal lesion can be reliably assessed due to the reduced fundus visibility.',
        'V. Fundus Visibility / Media Clarity: Fundus visualization is significantly reduced, with diffuse haze and decreased visibility of the retinal structures, suggestive of possible ocular media opacity.',
      ],
      interpretation:
        'Reduced fundus visibility is noted, suggestive of possible ocular media opacity. Referral for comprehensive ophthalmologic evaluation is recommended.',
    };
  }
  if (classification === 'inconclusive') {
    return {
      sections: [
        'I. Optic Disc: The optic disc cannot be reliably assessed in the captured image.',
        'II. Retinal Vessels: Retinal vessel assessment is limited by image quality.',
        'III. Macula and Fovea: The macula and fovea cannot be reliably assessed in the captured image.',
        'IV. Retina: The retinal background cannot be reliably assessed due to limited image quality.',
        'V. Fundus Visibility / Media Clarity: Fundus visualization is inadequate for a reliable automated assessment.',
      ],
      interpretation:
        'Image quality was insufficient for a reliable automated assessment. A repeat screening is recommended.',
    };
  }
  return {
    sections: [
      'I. Optic Disc: The optic disc is well-defined with a pinkish coloration and preserved neuroretinal rim. No apparent disc edema, hemorrhage, or pallor.',
      'II. Retinal Vessels: Retinal arteries and veins demonstrate regular caliber, course, and branching pattern. No apparent vascular tortuosity, hemorrhages, or other evident vascular abnormalities.',
      'III. Macula and Fovea: The macula appears flat with a preserved foveal reflex. No apparent macular hemorrhage, exudation, pigmentary abnormality, or focal lesion identified within the captured field.',
      'IV. Retina: The visible retinal background demonstrates uniform coloration and preserved vascular distribution. No apparent retinal hemorrhages, cotton-wool spots, hard exudates, focal lesions, or other gross abnormalities identified.',
      'V. Fundus Visibility / Media Clarity: Fundus visualization is clear and adequate for assessment.',
    ],
    interpretation: 'The fundus demonstrates no apparent abnormality.',
  };
}

export function referralRecommendation(classification: Classification): string {
  if (classification === 'referral') {
    return 'Referral recommended: please schedule a comprehensive eye examination with an ophthalmologist within two weeks.';
  }
  if (classification === 'inconclusive') {
    return 'Repeat screening recommended: the captured images were insufficient for a reliable assessment.';
  }
  return 'No referral recommended at this time. Routine follow-up per the clinic schedule.';
}

/* ----------------------------------------------- patient-facing text --- */
/*
 * The patient information sheet is the only report a patient can open. It
 * makes no claim the prototype cannot support: no confidence percentage, no
 * findings, no "normal" verdict, and a not-clinically-validated notice on
 * every sheet. A development result (simulated AI, camera-only or other
 * development capture) shows no result at all.
 */

/** Printed on every patient information sheet. */
export const PATIENT_PROTOTYPE_NOTICE =
  'PeekSee is a research prototype. Its AI screening has not been clinically validated, so this sheet is not a ' +
  'diagnosis and cannot rule out eye disease. Please follow the advice of your health worker or eye doctor.';

/** Shown in place of the result when the screening used development inputs. */
export const PATIENT_DEVELOPMENT_RESULT =
  'Development result: this screening used test equipment or a simulated AI result. It is not a real screening ' +
  'result and says nothing about the health of your eyes.';

/** Plain-language patient wording for a (real-input) preliminary result. */
export function patientResultText(classification: Classification): { label: string; text: string } {
  if (classification === 'referral') {
    return {
      label: 'Referral suggested',
      text: 'This preliminary screening suggests an eye examination by an ophthalmologist. Please arrange one within two weeks.',
    };
  }
  if (classification === 'inconclusive') {
    return {
      label: 'Repeat screening',
      text: 'The photos were not clear enough for a preliminary screening result. A repeat screening is suggested.',
    };
  }
  return {
    label: 'No referral suggested',
    text:
      'This preliminary screening did not suggest a referral. This does not rule out eye disease: see a health ' +
      'worker if you notice any change in your vision, and keep your routine check-ups.',
  };
}

// OD (oculus dexter) = patient's RIGHT eye; OS (oculus sinister) = LEFT eye.
const EYE_LABEL = { od: 'RIGHT EYE', os: 'LEFT EYE' } as const;
const EYE_TITLE = { od: 'Right Eye', os: 'Left Eye' } as const;

function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso.endsWith('Z') ? iso : `${iso}Z`);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' });
}

function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso.endsWith('Z') ? iso : `${iso}Z`);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' })} / ${d.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  })}`;
}

function ageOf(dob: string): number {
  const d = new Date(dob);
  const now = new Date();
  let age = now.getFullYear() - d.getFullYear();
  const m = now.getMonth() - d.getMonth();
  if (m < 0 || (m === 0 && now.getDate() < d.getDate())) age--;
  return age;
}

export function makeReportReference(screeningId: number, type: ReportType): string {
  return `PSR-${String(screeningId).padStart(6, '0')}-${type === 'provider_chart' ? 'MC' : 'PI'}`;
}

/* ------------------------------------------------------- shared layout --- */

function drawHeader(doc: PDFKit.PDFDocument, subtitle: string, title: string, branding?: Branding): void {
  doc.rect(0, 0, 612, 70).fill(BRAND);
  // Clinic branding (System Settings → Report branding), right side of the band.
  if (branding?.logo) {
    try {
      doc.image(Buffer.from(branding.logo.b64, 'base64'), 470, 12, { fit: [110, 30], align: 'right' });
    } catch {
      /* unreadable logo: skip it rather than fail the report */
    }
  }
  if (branding?.name || branding?.address) {
    const top = branding.logo ? 44 : 20;
    if (branding.name) doc.font('Helvetica-Bold').fontSize(8.5).fill('#ffffff').text(branding.name, 330, top, { width: 250, align: 'right' });
    if (branding.address) doc.font('Helvetica').fontSize(6.5).fill('#cce5ff').text(branding.address, 330, top + 11, { width: 250, align: 'right' });
  }
  // Eye mark: outer almond + pupil, in white.
  doc.save().translate(48, 35);
  doc.path('M -13 0 Q 0 -11 13 0 Q 0 11 -13 0 Z').fill('#ffffff');
  doc.circle(0, 0, 3.4).fill(BRAND);
  doc.restore();
  doc.fill('#ffffff').font('Helvetica-Bold').fontSize(17).text('PEEKSEE', 66, 18, { width: 200 });
  doc.font('Helvetica').fontSize(6.5).fill('#cce5ff').text(subtitle, 66, 36.5, { width: 380 });
  doc.font('Helvetica-Bold').fontSize(11).fill('#ffffff').text(title, 66, 46, {
    width: 500,
    characterSpacing: 1.2,
  });
}

/** Header flags so a non-clinical report can never pass for a real one:
 *  simulated (mock AI) results, camera-only captures (IMX219 without
 *  illumination) and development captures (mock camera, webcam, test image
 *  — not IMX219 fundus images). */
export function simulationFlags(ctx: Pick<ReportContext, 'eyes'>): string[] {
  const eyes = (['od', 'os'] as const).map((eye) => ctx.eyes[eye]);
  const flags: string[] = [];
  if (eyes.some((e) => e.result && e.result.provider !== 'onnx')) flags.push('SIMULATED RESULT - MOCK AI, NOT A REAL PREDICTION');
  if (eyes.some((e) => e.captured && e.captureSource === 'pi-camera-only')) {
    flags.push('DEVELOPMENT / NOT FOR CLINICAL USE - CAMERA-ONLY');
  }
  if (eyes.some((e) => e.captured && e.captureSource && e.captureSource !== 'raspberrypi' && e.captureSource !== 'pi-camera-only')) {
    flags.push('DEVELOPMENT CAPTURE - NOT A CLINICAL FUNDUS IMAGE');
  }
  return flags;
}

function drawSimulatedFlag(doc: PDFKit.PDFDocument, ctx: ReportContext): void {
  const flags = simulationFlags(ctx);
  if (flags.length === 0) return;
  doc.save();
  flags.forEach((text, i) => {
    const y = 8 + i * 19;
    doc.roundedRect(372, y, 200, 16, 4).fill('#fef3c7');
    doc.font('Helvetica-Bold').fontSize(6.5).fill('#92400e').text(text, 376, y + 5, { width: 192, align: 'center' });
  });
  doc.restore();
}

/** Draws a rounded classification badge + confidence row. */
function drawBadge(d: PDFKit.PDFDocument, x: number, y: number, width: number, classification: Classification): void {
  const style = CLASS_STYLE[classification];
  const label = style.label;
  const w = Math.min(width, d.widthOfString(label) + 16);
  d.roundedRect(x, y - 8, w, 15, 7.5).fill(style.fill);
  d.font('Helvetica-Bold').fontSize(8).fill(style.text).text(label, x + 8, y - 4.5, { width: w - 16 });
}

function drawDisclaimer(d: PDFKit.PDFDocument, y: number, width: number): number {
  d.font('Helvetica').fontSize(7).fill(MUTED);
  const h = d.heightOfString(DISCLAIMER, { width: width - 16 });
  d.roundedRect(40, y, width, h + 12, 4).stroke(HAIRLINE);
  d.text(DISCLAIMER, 48, y + 6, { width: width - 16, lineGap: 1 });
  return y + h + 12;
}

function drawFooter(d: PDFKit.PDFDocument, ctx: ReportContext, y: number, width: number): number {
  d.font('Helvetica').fontSize(8).fill(INK);
  d.text('Attending Physician:', 40, y, { continued: true, width: 130 });
  d.font('Helvetica-Bold').text(ctx.operatorName, { width: width - 130 - 140 });
  d.font('Helvetica-Oblique').fontSize(10).fill('#0369a1').text(ctx.operatorInitials, width - 130, y - 4, { width: 90 });
  return y + 16;
}

/* -------------------------------------------------------- report ctx --- */

export interface ReportContext {
  /** Encrypted patient files (images in, PDF out); set by generateReport. */
  vault?: FileVault;
  screeningId: number;
  screeningCode: string;
  screeningStartedAt: string | null;
  reportType: ReportType;
  reference: string;
  version: number;
  generatedAt: string;
  patient: {
    fullName: string;
    patientCode: string;
    dob: string;
    gender: string;
    phone: string | null;
    address: string | null;
    age: number;
  };
  operatorName: string;
  operatorInitials: string;
  eyes: Record<
    'od' | 'os',
    {
      captured: boolean;
      imagePath: string | null;
      /** screening_images.capture_source of the shown capture (null = not recorded). */
      captureSource?: string | null;
      result: AiResultRow | null;
    }
  >;
  /** Clinic name / address / logo for the header (System Settings). */
  branding?: Branding;
}

export function buildReportContext(
  db: Database.Database,
  _config: unknown,
  screeningId: number,
  reportType: ReportType,
): ReportContext {
  const screening = db
    .prepare(
      `SELECT s.*, p.full_name AS patient_name, p.patient_code, p.dob, p.gender, p.phone, p.address,
              u.full_name AS operator_name
       FROM screenings s
       JOIN patients p ON p.id = s.patient_id
       LEFT JOIN users u ON u.id = s.operator_id
       WHERE s.id = ?`,
    )
    .get(screeningId) as
    | {
        patient_id: number;
        screening_code: string;
        patient_name: string;
        patient_code: string | null;
        dob: string;
        gender: string;
        phone: string | null;
        address: string | null;
        operator_name: string | null;
        started_at: string | null;
        completed_at: string | null;
      }
    | undefined;
  if (!screening) throw Errors.notFound('Screening');

  // The current result per eye (services/currentResults.ts) — the same pick
  // the staff screens and the patient portal use; superseded runs never print.
  const current = currentEyeResults(db, screeningId);
  const images = db
    .prepare(`SELECT * FROM screening_images WHERE screening_id = ? ORDER BY captured_at, id`)
    .all(screeningId) as ScreeningImageRow[];

  const eyes = {
    od: {
      captured: false,
      imagePath: null as string | null,
      captureSource: null as string | null,
      result: null as AiResultRow | null,
    },
    os: {
      captured: false,
      imagePath: null as string | null,
      captureSource: null as string | null,
      result: null as AiResultRow | null,
    },
  };
  for (const eye of ['od', 'os'] as const) {
    const first = images.filter((i) => i.eye === eye).sort((a, b) => a.shot_index - b.shot_index)[0];
    if (first) {
      eyes[eye].captured = true;
      eyes[eye].imagePath = first.image_path;
      eyes[eye].captureSource = first.capture_source ?? null;
    }
    eyes[eye].result = (current[eye] as unknown as AiResultRow | null) ?? null;
  }

  // Report integrity (B1 follow-up): a report shows ONLY this screening's
  // captures and current results. An eye this session did not screen stays
  // empty ("not screened in this session"). Screenings carry no visit-level
  // link, so another screening of the same patient — however close in time —
  // is never assumed to be the same visit and never fills the other column.
  // (Before B1 the second eye was a separate session and this column was
  // filled from the patient's latest released single-eye screening, which
  // could be an unrelated, older visit.) Existing PDFs are not rewritten.

  const operatorName = screening.operator_name ?? 'PeekSee Operator';
  const operatorInitials = operatorName
    .replace(/\bDr\.?\s*/gi, '')
    .split(/\s+/)
    .map((s) => s[0]?.toUpperCase() ?? '')
    .join('');

  return {
    screeningId,
    screeningCode: screening.screening_code,
    screeningStartedAt: screening.started_at,
    reportType,
    reference: makeReportReference(screeningId, reportType),
    version: 0, // filled by the caller before rendering
    generatedAt: new Date().toISOString(),
    patient: {
      fullName: screening.patient_name,
      patientCode: screening.patient_code ?? `P${screeningId}`,
      dob: screening.dob,
      gender: screening.gender,
      phone: screening.phone,
      address: screening.address,
      age: ageOf(screening.dob),
    },
    operatorName,
    operatorInitials,
    eyes,
  };
}

/* --------------------------------------------------------- rendering --- */

/** Collects the PDF in memory, so the plaintext never touches the disk. */
function memorySink(): { stream: Writable; bytes: () => Buffer } {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(chunk);
      cb();
    },
  });
  return { stream, bytes: () => Buffer.concat(chunks) };
}

/** Writes the finished PDF: encrypted when a vault is present. */
function savePdf(ctx: ReportContext, outPath: string, data: Buffer): void {
  if (ctx.vault) ctx.vault.write(outPath, data);
  else fs.writeFileSync(outPath, data);
}

/** Image bytes for the PDF, decrypted in memory (null = draw the placeholder). */
function readImage(ctx: ReportContext, imagePath: string | null | undefined): Buffer | null {
  if (!imagePath || !fs.existsSync(imagePath)) return null;
  return ctx.vault ? ctx.vault.read(imagePath) : fs.readFileSync(imagePath);
}

function imageOrPlaceholder(d: PDFKit.PDFDocument, x: number, y: number, w: number, h: number, image: Buffer | null, label: string): number {
  d.roundedRect(x, y, w, h, 3).stroke(HAIRLINE);
  if (image) {
    d.image(image, x + 3, y + 3, { width: w - 6, height: h - 6, fit: [w - 6, h - 6] });
  } else {
    d.font('Helvetica').fontSize(7).fill(MUTED).text(label, x + 4, y + h / 2 - 4, { width: w - 8, align: 'center' });
  }
  return y + h;
}

function renderEyeColumn(d: PDFKit.PDFDocument, ctx: ReportContext, eye: 'od' | 'os', x: number, y: number, colW: number): number {
  const state = ctx.eyes[eye];
  const result = state.result;

  d.rect(x, y, colW, 16).fill('#f1f5f9');
  d.font('Helvetica-Bold').fontSize(8).fill(INK).text(EYE_LABEL[eye], x, y + 4.5, { width: colW, align: 'center' });
  let cy = y + 24;

  // Fundus photograph + Grad-CAM side by side.
  const imgW = (colW - 8) / 2;
  const imgH = imgW * 0.75;
  imageOrPlaceholder(d, x, cy, imgW, imgH, state.captured ? readImage(ctx, state.imagePath) : null, 'Not captured');
  imageOrPlaceholder(
    d,
    x + imgW + 4,
    cy,
    imgW,
    imgH,
    readImage(ctx, result?.grad_cam_path),
    'Grad-CAM not available',
  );
  d.font('Helvetica').fontSize(6).fill(MUTED);
  d.text('Fundus Photograph', x, cy + imgH + 2, { width: imgW, align: 'center' });
  d.text('Grad-CAM Visualization', x + imgW + 4, cy + imgH + 2, { width: imgW, align: 'center' });
  cy += imgH + 12;

  // Findings I–V.
  if (result) {
    const findings = buildFindings(result.classification);
    d.font('Helvetica').fontSize(6.6).fill(INK);
    for (const section of findings.sections) {
      const h = d.heightOfString(section, { width: colW - 12 });
      d.text(section, x + 3, cy, { width: colW - 12, lineGap: 0.5 });
      cy += h + 2.5;
    }
    cy += 3;
    d.font('Helvetica-Bold').fontSize(6.8).text('Interpretation:', x + 3, cy, { width: colW - 12, continued: true });
    d.font('Helvetica').text(` ${findings.interpretation}`, { width: colW - 12, lineGap: 0.5 });
    cy += d.heightOfString(`Interpretation: ${findings.interpretation}`, { width: colW - 12 }) + 8;

    // Badge + confidence.
    d.font('Helvetica').fontSize(7).fill(MUTED).text('AI Screening Classification:', x + 3, cy, { width: colW - 12 });
    drawBadge(d, x + 3, cy + 11, colW - 12, result.classification);
    d.font('Helvetica').fontSize(7).fill(MUTED).text('Confidence Score:', x + 3, cy + 22, { width: colW - 12, continued: true });
    d.font('Helvetica-Bold').fill(INK).text(` ${Math.round(result.confidence * 100)}%`);
    cy += 36;
  } else {
    d.font('Helvetica').fontSize(7).fill(MUTED).text(
      state.captured
        ? `No AI screening result was recorded for the ${EYE_TITLE[eye].toLowerCase()} in this session.`
        : `The ${EYE_TITLE[eye].toLowerCase()} was not screened in this session.`,
      x + 3,
      cy,
      { width: colW - 12, lineGap: 1 },
    );
    cy += 20;
  }
  return Math.max(cy, y + 200);
}

export async function renderProviderChartPdf(ctx: ReportContext, outPath: string): Promise<void> {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: 0, bottom: 40, left: 40, right: 40 } });
  const sink = memorySink();
  const stream = sink.stream;
  doc.pipe(stream);
  await new Promise<void>((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);

    drawHeader(doc, 'AI-Assisted Preliminary Cataract Screening System', 'PRELIMINARY CATARACT SCREENING REPORT', ctx.branding);
    drawSimulatedFlag(doc, ctx);

    // Patient block.
    let y = 84;
    doc.roundedRect(40, y, 532, 62, 5).fill('#f8fafc');
    doc.roundedRect(40, y, 532, 62, 5).stroke(HAIRLINE);
    const p = ctx.patient;
    const left = [
      ['Name', p.fullName],
      ['Gender', p.gender],
      ['Patient ID', p.patientCode],
    ];
    const right = [
      ['Age', String(p.age)],
      ['Screening Date', fmtDateTime(ctx.screeningStartedAt)],
      ['Result Date', fmtDate(ctx.generatedAt)],
    ];
    doc.font('Helvetica').fontSize(7.5);
    let rowY = y + 10;
    for (let i = 0; i < 3; i++) {
      doc.fill(MUTED).text(`${left[i][0]}:`, 50, rowY, { width: 70 });
      doc.font('Helvetica-Bold').fill(INK).text(left[i][1], 120, rowY, { width: 140 });
      doc.font('Helvetica').fill(MUTED).text(`${right[i][0]}:`, 300, rowY, { width: 80 });
      doc.font('Helvetica-Bold').fill(INK).text(right[i][1], 380, rowY, { width: 180 });
      rowY += 17;
    }
    y += 74;

    // Eye columns.
    const colW = 262;
    doc.moveTo(40 + colW + 4, y).lineTo(40 + colW + 4, 600).stroke(HAIRLINE);
    const endOd = renderEyeColumn(doc, ctx, 'od', 40, y, colW);
    const endOs = renderEyeColumn(doc, ctx, 'os', 40 + colW + 8, y, colW);
    let footerY = Math.max(endOd, endOs, 470) + 6;

    // Reference + version line.
    doc.font('Helvetica').fontSize(6.5).fill(MUTED);
    doc.text(
      `Report reference: ${ctx.reference}   ·   Version ${ctx.version}   ·   Generated ${fmtDateTime(ctx.generatedAt)}   ·   Screening ${ctx.screeningCode}`,
      40,
      footerY,
      { width: 532 },
    );
    footerY += 14;

    footerY = drawDisclaimer(doc, footerY + 2, 532) + 10;
    drawFooter(doc, ctx, footerY, 532);

    doc.end();
  });
  savePdf(ctx, outPath, sink.bytes());
}

export async function renderPatientSheetPdf(ctx: ReportContext, outPath: string): Promise<void> {
  const doc = new PDFDocument({ size: 'LETTER', margins: { top: 0, bottom: 40, left: 40, right: 40 } });
  const sink = memorySink();
  const stream = sink.stream;
  doc.pipe(stream);

  await new Promise<void>((resolve, reject) => {
    stream.on('finish', resolve);
    stream.on('error', reject);

    drawHeader(doc, 'Peeksee Eye AI Cataract Screening Diagnostics', 'PATIENT INFORMATION SHEET', ctx.branding);
    drawSimulatedFlag(doc, ctx);
    const p = ctx.patient;

    let y = 84;
    doc.font('Helvetica-Bold').fontSize(10).fill(INK).text(`Screening result for ${p.fullName}`, 40, y);
    y += 14;
    doc.font('Helvetica').fontSize(8).fill(MUTED).text(
      `Patient ID: ${p.patientCode}    ·    Report reference: ${ctx.reference}    ·    Screening: ${ctx.screeningCode}`,
      40,
      y,
    );
    y += 18;

    // Not clinically validated: on every patient sheet, above any result.
    doc.font('Helvetica-Bold').fontSize(8).fill('#92400e');
    const noticeH = doc.heightOfString(PATIENT_PROTOTYPE_NOTICE, { width: 516 });
    doc.roundedRect(40, y, 532, noticeH + 12, 4).fill('#fef3c7');
    doc.fill('#92400e').text(PATIENT_PROTOTYPE_NOTICE, 48, y + 6, { width: 516, lineGap: 1 });
    y += noticeH + 22;

    // A development result (simulated AI, camera-only or development capture)
    // shows no result: it carries no information about the patient's eyes.
    const development = simulationFlags(ctx).length > 0;

    // Per-eye summary rows.
    for (const eye of ['od', 'os'] as const) {
      const state = ctx.eyes[eye];
      doc.font('Helvetica-Bold').fontSize(8.5).fill(INK).text(EYE_TITLE[eye], 40, y, { continued: true, width: 60 });
      if (state.result && development) {
        doc.font('Helvetica-Bold').fontSize(8).fill('#92400e').text(PATIENT_DEVELOPMENT_RESULT, 110, y, { width: 462, lineGap: 1 });
        y += doc.heightOfString(PATIENT_DEVELOPMENT_RESULT, { width: 462 }) + 10;
      } else if (state.result) {
        // No confidence percentage and no findings: the model is not clinically validated.
        const wording = patientResultText(state.result.classification);
        const style = CLASS_STYLE[state.result.classification];
        const badgeW = doc.widthOfString(wording.label) + 14;
        doc.roundedRect(110, y - 1, badgeW, 13, 6.5).fill(style.fill);
        doc.font('Helvetica-Bold').fontSize(7.5).fill(style.text).text(wording.label, 117, y + 2);
        doc.font('Helvetica').fontSize(8).fill(INK).text(wording.text, 40, y + 16, { width: 532, lineGap: 1 });
        y += 16 + doc.heightOfString(wording.text, { width: 532 }) + 8;
      } else {
        doc.font('Helvetica').fontSize(8).fill(MUTED).text(
          state.captured ? 'No result recorded in this session.' : 'Not screened in this session.',
          110,
          y,
          { width: 300 },
        );
        y += 14;
      }
    }
    y += 4;

    y = drawDisclaimer(doc, y + 2, 532) + 10;
    drawFooter(doc, ctx, y, 532);
    doc.end();
  });
  savePdf(ctx, outPath, sink.bytes());
}

/* ------------------------------------------------------- persistence --- */

/**
 * One generation at a time per (screening, report type) in this process:
 * rendering is async, so two first generations (release + auto-print, a
 * double click) would otherwise both INSERT and hit
 * UNIQUE(screening_id, report_type), or two regenerations would write the
 * same version. Calls for the same report queue behind each other.
 */
const generationQueue = new Map<string, Promise<unknown>>();

export function withReportLock<T>(screeningId: number, reportType: ReportType, fn: () => Promise<T>): Promise<T> {
  const key = `${screeningId}:${reportType}`;
  const previous = generationQueue.get(key) ?? Promise.resolve();
  const run = previous.then(fn, fn);
  const settled = run.catch(() => undefined);
  generationQueue.set(key, settled);
  void settled.then(() => {
    if (generationQueue.get(key) === settled) generationQueue.delete(key);
  });
  return run;
}

/**
 * The report if its PDF exists, else generated once (idempotent and
 * serialized: concurrent callers get the same row, never a second insert).
 * `generated` is false when nothing was rendered. Caller audit-logs.
 */
export function ensureReport(
  db: Database.Database,
  config: Pick<AppConfig, 'DATA_DIR' | 'DB_KEY' | 'NODE_ENV'>,
  screeningId: number,
  reportType: ReportType,
  actorId: number | null,
): Promise<{ report: ReportRow; generated: boolean }> {
  return withReportLock(screeningId, reportType, async () => {
    const existing = getReport(db, screeningId, reportType);
    if (existing && fs.existsSync(existing.pdf_path)) return { report: existing, generated: false };
    const { report } = await renderAndStore(db, config, screeningId, reportType, actorId);
    return { report, generated: true };
  });
}

/**
 * The patient information sheet of a RELEASED screening, generated if it is
 * missing. Never generates for any other status, so it cannot hand a patient
 * a result before a clinician released it. Attributed to the clinician who
 * released the results (screenings.reviewed_by). Returns null when the
 * screening is not released.
 */
export async function ensureReleasedPatientSheet(
  db: Database.Database,
  config: Pick<AppConfig, 'DATA_DIR' | 'DB_KEY' | 'NODE_ENV'>,
  screeningId: number,
): Promise<{ report: ReportRow; generated: boolean; actorId: number | null } | null> {
  const row = db.prepare(`SELECT status, reviewed_by FROM screenings WHERE id = ?`).get(screeningId) as
    | { status: string; reviewed_by: number | null }
    | undefined;
  if (!row || row.status !== 'released') return null;
  const result = await ensureReport(db, config, screeningId, 'patient_sheet', row.reviewed_by);
  return { ...result, actorId: row.reviewed_by };
}

/**
 * Released screenings that have no patient information sheet yet (released
 * before sheets were generated at release). Read-only.
 */
export function releasedWithoutPatientSheet(db: Database.Database): number[] {
  return (
    db
      .prepare(
        `SELECT s.id FROM screenings s
         WHERE s.status = 'released'
           AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.screening_id = s.id AND r.report_type = 'patient_sheet')
         ORDER BY s.id`,
      )
      .all() as { id: number }[]
  ).map((r) => r.id);
}

/** Generates (or regenerates) a report: renders the PDF, bumps the version,
 *  upserts the reports row, returns it. Caller audit-logs. Serialized per
 *  report (withReportLock). */
export function generateReport(
  db: Database.Database,
  config: Pick<AppConfig, 'DATA_DIR' | 'DB_KEY' | 'NODE_ENV'>,
  screeningId: number,
  reportType: ReportType,
  actorId: number | null,
): Promise<{ report: ReportRow; regenerated: boolean }> {
  return withReportLock(screeningId, reportType, () => renderAndStore(db, config, screeningId, reportType, actorId));
}

async function renderAndStore(
  db: Database.Database,
  config: Pick<AppConfig, 'DATA_DIR' | 'DB_KEY' | 'NODE_ENV'>,
  screeningId: number,
  reportType: ReportType,
  actorId: number | null,
): Promise<{ report: ReportRow; regenerated: boolean }> {
  const reportsDir = path.join(config.DATA_DIR, 'reports');
  fs.mkdirSync(reportsDir, { recursive: true });

  const existing = db
    .prepare(`SELECT * FROM reports WHERE screening_id = ? AND report_type = ?`)
    .get(screeningId, reportType) as ReportRow | undefined;

  const ctx = buildReportContext(db, config, screeningId, reportType);
  ctx.version = (existing?.version ?? 0) + 1;
  ctx.vault = createFileVault(config); // images decrypted in memory; the PDF is written encrypted
  ctx.branding = getBranding(db);
  const filename = `${ctx.screeningCode}_${reportType === 'provider_chart' ? 'ScreeningResult' : 'PatientInfo'}_v${ctx.version}.pdf`;
  const pdfPath = path.join(reportsDir, filename);
  if (reportType === 'provider_chart') {
    await renderProviderChartPdf(ctx, pdfPath);
  } else {
    await renderPatientSheetPdf(ctx, pdfPath);
  }

  let report: ReportRow;
  if (existing) {
    db.prepare(`UPDATE reports SET version = ?, pdf_path = ?, generated_by = ?, generated_at = datetime('now') WHERE id = ?`).run(
      ctx.version,
      pdfPath,
      actorId,
      existing.id,
    );
    report = { ...existing, version: ctx.version, pdf_path: pdfPath, generated_by: actorId, generated_at: new Date().toISOString() };
  } else {
    const result = db
      .prepare(
        `INSERT INTO reports (screening_id, report_type, reference, version, pdf_path, pairing_token_hash, generated_by)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(screeningId, reportType, ctx.reference, ctx.version, pdfPath, null, actorId);
    report = db
      .prepare(`SELECT * FROM reports WHERE id = ?`)
      .get(Number(result.lastInsertRowid)) as ReportRow;
  }
  return { report, regenerated: Boolean(existing) };
}

export function getReport(db: Database.Database, screeningId: number, reportType: ReportType): ReportRow | undefined {
  return db
    .prepare(`SELECT * FROM reports WHERE screening_id = ? AND report_type = ?`)
    .get(screeningId, reportType) as ReportRow | undefined;
}

export function listReports(db: Database.Database, screeningId: number): ReportRow[] {
  return db.prepare(`SELECT * FROM reports WHERE screening_id = ? ORDER BY report_type`).all(screeningId) as ReportRow[];
}
