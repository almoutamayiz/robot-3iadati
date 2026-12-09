import {
  calculatePatientAge,
  fetchMedicalProtocols,
  getAppointmentEffectiveDate,
  getClinicDisplayName,
  getPatientDisplayName,
  getTodayAlgiersDate,
  isPastAppointment,
  isUpcomingAppointment,
  searchAdwiaCatalog,
  toWesternDigits,
} from './supabase';
import type {
  ClinicRecord,
  MedicalSourceLink,
  MedicalVisitRecord,
  PatientRecord,
  PrescriptionRecord,
  RobotState,
  SuggestedClinicAction,
  WaitingItem,
} from '../types/robot';

export interface LocalRobotEngineInput {
  message: string;
  clinic: ClinicRecord | null;
  waitingList: WaitingItem[];
  appointments: WaitingItem[];
  patients: PatientRecord[];
  activePatient: PatientRecord | null;
  clinicalVisits: MedicalVisitRecord[];
  recentPrescriptions: PrescriptionRecord[];
  restrictionReason?: string | null;
}

export interface LocalRobotEngineOutput {
  reply: string;
  details: string | null;
  sources: MedicalSourceLink[];
  actionType: string;
  actionTarget: string;
  actionLabel: string;
  suggestedActions: SuggestedClinicAction[];
  robotState: RobotState;
  modelUsed: string;
}

function extractMedicalSearchKeyword(raw: string): string {
  const stopWords = new Set([
    'ما',
    'هو',
    'هي',
    'هل',
    'عن',
    'في',
    'من',
    'الى',
    'إلى',
    'على',
    'دواء',
    'علاج',
    'جرعة',
    'المادة',
    'الفعالة',
    'مادة',
    'فعالة',
    'اعراض',
    'أعراض',
    'بروتوكول',
    'بخصوص',
    'لو',
    'سمحت',
    'دكتور',
    'كيف',
    'متى',
    'ابحث',
    'اريد',
    'أريد',
    'معلومات',
  ]);

  const tokens = raw
    .replace(/[؟?!.,،:;()\[\]]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3 && !stopWords.has(t.toLowerCase()));

  return tokens[0] || '';
}

export async function runLocalFreeRobotEngine(
  input: LocalRobotEngineInput
): Promise<LocalRobotEngineOutput> {
  const cleanMsg = input.message.trim();
  const lower = cleanMsg.toLowerCase();
  const clinicName = getClinicDisplayName(input.clinic);
  const today = getTodayAlgiersDate();

  // 1. Waiting queue / appointments intent
  if (
    lower.includes('انتظار') ||
    lower.includes('دور') ||
    lower.includes('طابور') ||
    lower.includes('موعد') ||
    lower.includes('مواعيد') ||
    lower.includes('القادم') ||
    lower.includes('السابق') ||
    lower.includes('اليوم') ||
    lower.includes('queue') ||
    lower.includes('waiting')
  ) {
    const isPastReq = lower.includes('سابق') || lower.includes('ماض');
    const isUpcomingReq = lower.includes('قادم') || lower.includes('غد') || lower.includes('مستقبل');

    if (isPastReq) {
      const past = input.appointments.filter((a) => isPastAppointment(a, today));
      const preview = past
        .slice(0, 8)
        .map(
          (a, i) =>
            `${toWesternDigits(i + 1)}. ${a.patient_name || 'مريض'} — ${getAppointmentEffectiveDate(a) || ''} (${a.status || 'مكتمل'})`
        )
        .join('\n');
      return {
        reply: `يوجد ${toWesternDigits(past.length)} موعداً سابقاً مسجلاً في ${clinicName}.`,
        details: preview || 'لا توجد مواعيد سابقة مسجلة حالياً.',
        sources: [],
        actionType: 'open_queue',
        actionTarget: 'past',
        actionLabel: 'عرض المواعيد السابقة',
        suggestedActions: [{ type: 'open_queue', target: 'past', label: 'المواعيد السابقة' }],
        robotState: 'attention',
        modelUsed: 'local-free-engine',
      };
    }

    if (isUpcomingReq) {
      const upcoming = input.appointments.filter((a) => isUpcomingAppointment(a, today));
      const preview = upcoming
        .slice(0, 8)
        .map(
          (a, i) =>
            `${toWesternDigits(i + 1)}. ${a.patient_name || 'مريض'} — ${getAppointmentEffectiveDate(a) || ''} ${a.appointment_time || ''}`
        )
        .join('\n');
      return {
        reply: `يوجد ${toWesternDigits(upcoming.length)} موعداً قادماً في ${clinicName}.`,
        details: preview || 'لا توجد مواعيد قادمة مجدولة حالياً.',
        sources: [],
        actionType: 'open_queue',
        actionTarget: 'upcoming',
        actionLabel: 'عرض المواعيد القادمة',
        suggestedActions: [{ type: 'open_queue', target: 'upcoming', label: 'المواعيد القادمة' }],
        robotState: 'attention',
        modelUsed: 'local-free-engine',
      };
    }

    const active = input.waitingList;
    const preview = active
      .slice(0, 8)
      .map(
        (w, i) =>
          `${toWesternDigits(i + 1)}. ${w.patient_name || 'مريض'}${w.queue_number ? ` (رقم ${toWesternDigits(w.queue_number)})` : ''} — ${w.reason_for_visit || w.status || 'في الانتظار'}`
      )
      .join('\n');

    return {
      reply:
        active.length > 0
          ? `يوجد حالياً ${toWesternDigits(active.length)} مريضاً في قاعة الانتظار والمواعيد النشطة بـ ${clinicName}.`
          : `قاعة الانتظار في ${clinicName} خالية حالياً (إجمالي المواعيد: ${toWesternDigits(input.appointments.length)}).`,
      details: preview || null,
      sources: [],
      actionType: 'open_queue',
      actionTarget: 'active',
      actionLabel: 'فتح قاعة الانتظار',
      suggestedActions: [{ type: 'open_queue', target: 'active', label: 'قاعة الانتظار' }],
      robotState: 'attention',
      modelUsed: 'local-free-engine',
    };
  }

  // 2. Patient lookup intent
  const matchedPatient = input.patients.find((p) => {
    const name = getPatientDisplayName(p).toLowerCase();
    const num = (p.patient_number || '').toLowerCase();
    const phone = (p.phone || '').toLowerCase();
    return (
      (name.length >= 2 && lower.includes(name)) ||
      (num && lower.includes(num)) ||
      (phone.length >= 6 && lower.includes(phone))
    );
  });

  const targetPatient =
    matchedPatient ||
    (lower.includes('المريض النشط') || lower.includes('ملف المريض') ? input.activePatient : null);

  if (targetPatient) {
    const pName = getPatientDisplayName(targetPatient);
    const age = calculatePatientAge(targetPatient.date_of_birth, targetPatient.age);
    const visits = input.clinicalVisits.filter((v) => v.patient_id === targetPatient.id);
    const lines = [
      age !== null ? `العمر: ${toWesternDigits(age)} سنة` : null,
      targetPatient.blood_group ? `فصيلة الدم: ${targetPatient.blood_group}` : null,
      targetPatient.chronic_diseases ? `الأمراض المزمنة: ${targetPatient.chronic_diseases}` : null,
      targetPatient.allergies ? `الحساسية: ${targetPatient.allergies}` : null,
      targetPatient.medical_notes ? `ملاحظات طبية: ${targetPatient.medical_notes}` : null,
      `عدد الكشوفات المسجلة: ${toWesternDigits(visits.length)}`,
    ].filter(Boolean);

    return {
      reply: `ملف المريض ${pName} جاهز (وضع محلي مجاني).`,
      details: lines.join('\n') || 'لا توجد ملاحظات طبية مسجلة بعد.',
      sources: [],
      actionType: 'open_patients',
      actionTarget: pName,
      actionLabel: `فتح ملف ${pName}`,
      suggestedActions: [{ type: 'open_patients', target: pName, label: 'ملف المريض' }],
      robotState: 'attention',
      modelUsed: 'local-free-engine',
    };
  }

  // 3. Drug / medical protocol search from local Supabase tables (adwia & medical_protocols)
  const keyword = extractMedicalSearchKeyword(cleanMsg);
  if (keyword) {
    const [drugsRes, protocolsRes] = await Promise.all([
      searchAdwiaCatalog(keyword),
      fetchMedicalProtocols(keyword),
    ]);

    const drugs = drugsRes.drugs || [];
    const protocols = protocolsRes.protocols || [];

    if (drugs.length > 0 || protocols.length > 0) {
      const drugLines = drugs.slice(0, 6).map((d) => {
        const parts = [d.name, d.dci ? `(${d.dci})` : null, d.dosage, d.pharmaceutical_form].filter(
          Boolean
        );
        return `• ${parts.join(' — ')}`;
      });

      const protoLines = protocols.slice(0, 4).map((p) => {
        const title = p.symptom_name_ar || p.symptom_name_fr || p.symptom_key || 'بروتوكول';
        const info = [p.target_dosage, p.default_posology, p.default_duration, p.notes]
          .filter(Boolean)
          .join(' · ');
        return `• ${title}${info ? `: ${info}` : ''}`;
      });

      const detailsParts: string[] = [];
      if (drugLines.length > 0) {
        detailsParts.push(`نتائج دليل الأدوية المرجعي (${toWesternDigits(drugs.length)}):\n${drugLines.join('\n')}`);
      }
      if (protoLines.length > 0) {
        detailsParts.push(`البروتوكولات العلاجية المحلية:\n${protoLines.join('\n')}`);
      }
      detailsParts.push(
        'ملاحظة: عرض الأدوية استرشادي فقط ويبقى القرار والوصفة الطبية من اختصاص الطبيب.'
      );

      return {
        reply: `تم العثور على ${toWesternDigits(drugs.length)} دواء و${toWesternDigits(protocols.length)} بروتوكول مطابق لـ «${keyword}» من القاعدة المحلية المجانية.`,
        details: detailsParts.join('\n\n'),
        sources: [],
        actionType: 'none',
        actionTarget: '',
        actionLabel: '',
        suggestedActions: [],
        robotState: 'attention',
        modelUsed: 'local-free-engine',
      };
    }
  }

  // 4. Default informative local summary
  const restrictionHint =
    input.restrictionReason === 'AI_ACCESS_RESTRICTED'
      ? 'الذكاء السحابي مقيد افتراضياً لهذه العيادة حالياً.'
      : input.restrictionReason === 'UNAUTHENTICATED'
        ? 'يرجى تسجيل الدخول بحساب الطبيب للوصول للمحرك السحابي.'
        : 'يعمل المساعد حالياً بالوضع المحلي المجاني.';

  return {
    reply: `${restrictionHint} يمكنني مساعدتك محلياً في فحص قاعة الانتظار (${toWesternDigits(input.waitingList.length)})، ملفات المرضى (${toWesternDigits(input.patients.length)})، والبحث في دليل الأدوية المحلية.`,
    details:
      'أمثلة سريعة:\n• كم مريضاً في قاعة الانتظار؟\n• اعرض المواعيد القادمة أو السابقة\n• ابحث عن دواء (مثل Paracetamol أو Amoxicilline)',
    sources: [],
    actionType: input.waitingList.length > 0 ? 'open_queue' : 'open_patients',
    actionTarget: '',
    actionLabel: input.waitingList.length > 0 ? 'قاعة الانتظار' : 'ملفات المرضى',
    suggestedActions: [
      { type: 'open_queue', target: 'active', label: 'قاعة الانتظار' },
      { type: 'open_patients', target: '', label: 'ملفات المرضى' },
    ],
    robotState: 'idle',
    modelUsed: 'local-free-engine',
  };
}
