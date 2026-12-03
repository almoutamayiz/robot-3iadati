import React, { useState } from 'react';
import { Download, Share, PlusSquare, X } from 'lucide-react';
import { useOnlineStatus, usePWAInstall } from '../hooks/usePWAInstall';

export const PWAInstallButton: React.FC = () => {
  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const [showIOSGuide, setShowIOSGuide] = useState(false);

  // Suppress when already running in standalone / fullscreen app mode
  if (isInstalled) {
    return null;
  }

  // Chromium / Android / Desktop native install prompt
  if (isInstallable) {
    return (
      <button
        type="button"
        onClick={install}
        className="min-h-[38px] px-2.5 sm:px-3 rounded-xl bg-emerald-600 text-white text-xs font-bold flex items-center gap-1.5 shadow-xs hover:bg-emerald-700 transition-colors shrink-0"
        aria-label="تثبيت التطبيق"
      >
        <Download className="w-3.5 h-3.5 shrink-0" />
        <span className="whitespace-nowrap">تثبيت التطبيق</span>
      </button>
    );
  }

  // iOS Safari fallback modal (Safari handles Add to Home Screen via Share sheet)
  if (isIOS) {
    return (
      <>
        <button
          type="button"
          onClick={() => setShowIOSGuide(true)}
          className="min-h-[38px] px-2.5 sm:px-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-bold flex items-center gap-1.5 hover:bg-emerald-100/80 transition-colors shrink-0"
          aria-label="تثبيت التطبيق على آيفون"
        >
          <Download className="w-3.5 h-3.5 shrink-0" />
          <span className="whitespace-nowrap">تثبيت</span>
        </button>

        {showIOSGuide && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 backdrop-blur-xs p-4">
            <div className="w-full max-w-sm rounded-3xl bg-white border border-emerald-100 p-5 shadow-xl text-right">
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
                <h3 className="text-sm font-extrabold text-slate-900">
                  تثبيت التطبيق على الهاتف
                </h3>
                <button
                  type="button"
                  onClick={() => setShowIOSGuide(false)}
                  className="w-8 h-8 rounded-xl flex items-center justify-center text-slate-500 hover:bg-slate-100"
                  aria-label="إغلاق"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="mt-4 space-y-3 text-xs text-slate-700 leading-relaxed">
                <div className="flex items-center gap-2.5 p-2.5 rounded-2xl bg-emerald-50/70 border border-emerald-100">
                  <Share className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>
                    ١. اضغط على زر <strong className="text-slate-900">المشاركة</strong> في شريط متصفح Safari.
                  </span>
                </div>
                <div className="flex items-center gap-2.5 p-2.5 rounded-2xl bg-emerald-50/70 border border-emerald-100">
                  <PlusSquare className="w-4 h-4 text-emerald-700 shrink-0" />
                  <span>
                    ٢. اختر <strong className="text-slate-900">إضافة إلى الشاشة الرئيسية</strong> ليفتح بملء الشاشة بدون شريط المتصفح.
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => setShowIOSGuide(false)}
                className="mt-4 w-full min-h-[40px] rounded-xl bg-emerald-600 text-white text-xs font-bold hover:bg-emerald-700 transition-colors"
              >
                فهمت
              </button>
            </div>
          </div>
        )}
      </>
    );
  }

  return null;
};

export const OfflineIndicator: React.FC = () => {
  const isOnline = useOnlineStatus();

  if (isOnline) return null;

  return (
    <div className="fixed bottom-20 left-4 z-50 flex items-center gap-2 rounded-xl bg-amber-500 px-3 py-1.5 text-xs font-bold text-white shadow-md">
      <span className="h-2 w-2 rounded-full bg-white animate-pulse" />
      <span>وضع عدم الاتصال — يتم استخدام البيانات المخزنة</span>
    </div>
  );
};
