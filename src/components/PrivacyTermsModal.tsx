import React from 'react';
import { ShieldCheck, X } from 'lucide-react';

interface PrivacyTermsModalProps {
  open: boolean;
  onClose: () => void;
}

export const PrivacyTermsModal: React.FC<PrivacyTermsModalProps> = ({ open, onClose }) => {
  if (!open) return null;

  return (
    <div
      className="fixed inset-0 z-[60] flex items-end sm:items-center justify-center bg-slate-900/45 backdrop-blur-xs p-0 sm:p-4"
      onClick={onClose}
    >
      <div
        className="w-full max-w-lg rounded-t-3xl sm:rounded-3xl bg-white shadow-2xl border border-emerald-100 max-h-[88vh] flex flex-col overflow-hidden"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-100">
          <div className="flex items-center gap-2.5">
            <span className="w-9 h-9 rounded-xl bg-emerald-50 border border-emerald-200/80 text-emerald-700 flex items-center justify-center shrink-0">
              <ShieldCheck className="w-4 h-4" />
            </span>
            <div>
              <h2 className="text-sm font-bold text-slate-900">سياسة الخصوصية وشروط الاستخدام</h2>
              <p className="text-[11px] text-slate-500">مبادئ عمل منصة عيادتي والمساعد الذكي</p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl text-slate-500 hover:bg-slate-100"
            aria-label="إغلاق"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="p-5 space-y-4 overflow-y-auto clean-scroll text-xs leading-relaxed text-slate-700 text-right">
          <section className="p-3.5 rounded-2xl bg-emerald-50/60 border border-emerald-100 space-y-1.5">
            <h3 className="font-bold text-slate-900">١. سرية ملفات المرضى وأمان البيانات</h3>
            <p>
              تظل ملفات المرضى وسجلات الفحوصات محصورة داخل مساحة عيادتك وجهازك فقط، مع مزامنة آمنة خاصة بحساب العيادة، ولا تتم مشاركة بيانات المرضى مع أي جهة خارجية أو استغلالها لأي غرض إعلاني.
            </p>
          </section>

          <section className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-1.5">
            <h3 className="font-bold text-slate-900">٢. دور المساعد الذكي والسلطة التقديرية للطبيب</h3>
            <p>
              يعمل المساعد الذكي ودليل الأدوية في المنصة كأداة مساعدة لتنظيم العيادة وعرض المعلومات الدوائية والمرجعية بسرعة. ويظل التشخيص السريري، وكتابة الوصفات الطبية، وتحديد الجرعات والموافقة النهائية عليها خاضعاً بالكامل للسلطة التقديرية والمسؤولية المهنية المستقلة للطبيب المعالج.
            </p>
          </section>

          <section className="p-3.5 rounded-2xl bg-slate-50 border border-slate-200/80 space-y-1.5">
            <h3 className="font-bold text-slate-900">٣. صلاحيات الوصول والاستخدام الآمن</h3>
            <p>
              يُمنح الدخول إلى واجهة الطبيب والمساعد السحابي حسب رتبة الحساب وصلاحيات العيادة المعتمدة فقط، مع عزل كامل لبيانات كل عيادة عن الأخرى لضمان خصوصية الممارسة الطبية.
            </p>
          </section>
        </div>

        <div className="px-5 py-3 border-t border-slate-100 bg-slate-50/70">
          <button
            type="button"
            onClick={onClose}
            className="w-full min-h-[42px] rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 transition-colors"
          >
            إغلاق
          </button>
        </div>
      </div>
    </div>
  );
};
