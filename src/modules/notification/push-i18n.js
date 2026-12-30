// Centralized localization for external FCM push notifications so devices receive
// notifications in the recipient's selected app language even when the app is closed.
// Wording mirrors apps/portal/src/shared/i18n/locales/ar/notifications.json.

const ARABIC_TITLES_BY_ENGLISH = new Map([
  ["New quiz", "كويز جديد"],
  ["New exam", "اختبار جديد"],
  ["New homework", "واجب جديد"],
  ["Assessment closed", "تم إغلاق التقييم"],
  ["Assessment submitted", "تم تسليم تقييم"],
  ["Assessment result available", "نتيجة التقييم متاحة الآن"],
  ["Lesson published", "تم نشر حصة"],
  ["Lesson unavailable", "تم إيقاف نشر حصة"],
  ["Lesson updated", "تم تحديث حصة"],
  ["New learning product", "منتج تعليمي جديد"],
  ["Learning product updated", "تم تحديث منتج تعليمي"],
  ["New purchase order", "طلب شراء جديد"],
  ["Purchase approved", "تم قبول طلب الشراء"],
  ["Purchase rejected", "تم رفض طلب الشراء"],
  ["Purchase expired", "انتهت صلاحية طلب الشراء"],
  ["Payment submitted for review", "تم إرسال إيصال دفع للمراجعة"],
  ["Complimentary access granted", "تم منح صلاحية مجانية"],
  ["Complimentary access revoked", "تم إلغاء صلاحية مجانية"],
  ["Teacher payout recorded", "تم تسجيل دفعة أرباح للمعلم"],
  ["Platform commission updated", "تم تحديث عمولة المنصة"],
  ["Teacher commission updated", "تم تحديث عمولة المعلم"],
  ["New teacher rating", "تقييم جديد للمعلم"],
  ["Teacher rating updated", "تم تحديث تقييم معلم"],
  ["Platform settings updated", "تم تحديث إعدادات المنصة"],
  ["Teacher application submitted", "طلب انضمام معلم جديد"],
  ["Teacher application resubmitted", "إعادة تقديم طلب انضمام معلم"],
  ["Teacher application approved", "تمت الموافقة على طلب المعلم"],
  ["Teacher application rejected", "تم رفض طلب المعلم"],
  ["Device change request submitted", "طلب تغيير جهاز جديد"],
  ["Device change request approved", "تم قبول طلب تغيير الجهاز"],
  ["Device change request rejected", "تم رفض طلب تغيير الجهاز"],
  ["Student account created", "إنشاء حساب طالب جديد"],
  ["Admin account created", "إنشاء حساب مشرف جديد"],
  ["Account status changed", "تغيير حالة حساب"],
  ["New app update available", "يتوفر تحديث جديد للتطبيق"],
  ["Required app update available", "يلزم تحديث تطبيق نولدج"],
  ["New student question", "سؤال جديد من طالب"],
  ["Teacher replied to your question", "ردّ المعلم على سؤالك"],
]);

const ARABIC_BODIES_BY_ENGLISH = new Map([
  ["Your new device is now registered.", "تم تسجيل جهازك الجديد بنجاح."],
  ["Your teacher application has been approved.", "تمت الموافقة على طلب انضمامك كمعلم."],
  ["Your teacher application has been rejected.", "تم رفض طلب انضمامك كمعلم."],
  ["Platform default", "النسبة الافتراضية للمنصة"],
  ["A newer version of Noldg is available. Tap to update now.", "تتوفر نسخة أحدث من تطبيق نولدج. اضغط لتحديث التطبيق الآن."],
  ["Please update Noldg now to continue safely.", "يرجى تحديث تطبيق نولدج الآن للاستمرار بأمان."],
]);

const ARABIC_TITLES_BY_TYPE = new Map([
  ["order_completed", "تم قبول طلب الشراء"],
  ["order_rejected", "تم رفض طلب الشراء"],
  ["order_created", "طلب شراء جديد"],
  ["order_expired", "انتهت صلاحية طلب الشراء"],
  ["payment_submitted", "تم إرسال إيصال دفع للمراجعة"],
  ["teacher_application_approved", "تمت الموافقة على طلب المعلم"],
  ["teacher_application_rejected", "تم رفض طلب المعلم"],
  ["teacher_application_submitted", "طلب انضمام معلم جديد"],
  ["lesson_published", "تم نشر حصة"],
  ["lesson_unpublished", "تم إيقاف نشر حصة"],
  ["lesson_updated", "تم تحديث حصة"],
  ["lesson_new", "حصة جديدة متاحة"],
  ["lesson_ending", "حصة توشك على الانتهاء"],
  ["assessment_published", "تقييم جديد متاح"],
  ["assessment_closed", "تم إغلاق التقييم"],
  ["assessment_new", "تقييم جديد متاح"],
  ["assessment_closing", "تقييم يوشك على الإغلاق"],
  ["attempt_submitted", "تم تسليم تقييم"],
  ["attempt_graded", "نتيجة التقييم متاحة الآن"],
  ["device_change_requested", "طلب تغيير جهاز جديد"],
  ["device_change_decided", "تحديث طلب تغيير الجهاز"],
  ["access_granted", "تم منح صلاحية مجانية"],
  ["access_revoked", "تم إلغاء صلاحية مجانية"],
  ["product_created", "منتج تعليمي جديد"],
  ["product_updated", "تم تحديث منتج تعليمي"],
  ["platform_commission_changed", "تم تحديث عمولة المنصة"],
  ["teacher_commission_changed", "تم تحديث عمولة المعلم"],
  ["teacher_payout", "تم تسجيل دفعة أرباح للمعلم"],
  ["teacher_rated", "تقييم جديد للمعلم"],
  ["teacher_rating_updated", "تم تحديث تقييم معلم"],
  ["settings_updated", "تم تحديث إعدادات المنصة"],
  ["account_created", "إنشاء حساب جديد"],
  ["account_status_changed", "تغيير حالة حساب"],
  ["app_update_available", "يتوفر تحديث جديد للتطبيق"],
  ["inquiry_new", "سؤال جديد من طالب"],
  ["inquiry_replied", "ردّ المعلم على سؤالك"],
]);

const hasArabic = (text) => /[\u0600-\u06FF]/.test(text);

const translateBodyToArabic = (body) => {
  const trimmed = String(body || "").trim();
  if (!trimmed) return trimmed;

  const exact = ARABIC_BODIES_BY_ENGLISH.get(trimmed);
  if (exact) return exact;

  const orderMatch = trimmed.match(/^Order\s+([^:]+):\s*(.+)$/);
  if (orderMatch) {
    return `الطلب ${orderMatch[1]}: ${orderMatch[2]}`;
  }

  const payoutMatch = trimmed.match(/^Payout\s+(.+)$/);
  if (payoutMatch) {
    return `دفعة ${payoutMatch[1].replace(/\bEGP\b/g, "ج.م")}`;
  }

  const optionalUpdateMatch = trimmed.match(/^Update Noldg to (v?[0-9.]+) for the latest improvements\.$/);
  if (optionalUpdateMatch) {
    return `تتوفر نسخة أحدث من تطبيق نولدج (${optionalUpdateMatch[1]}). اضغط لتحديث التطبيق الآن.`;
  }

  const forcedUpdateMatch = trimmed.match(/^Please update Noldg to (v?[0-9.]+) now to continue safely\.$/);
  if (forcedUpdateMatch) {
    return `يرجى تحديث تطبيق نولدج إلى الإصدار (${forcedUpdateMatch[1]}) الآن للاستمرار بأمان.`;
  }

  const statusMatch = trimmed.match(/^(.+):\s*(active|suspended|pending_deletion|deleted)$/);
  if (statusMatch) {
    const statusLabels = {
      active: "نشط",
      suspended: "موقوف",
      pending_deletion: "قيد الحذف",
      deleted: "محذوف",
    };
    return `${statusMatch[1]}: ${statusLabels[statusMatch[2]] || statusMatch[2]}`;
  }

  return trimmed;
};

/**
 * Resolves the title and body for an external FCM payload according to the token's locale.
 * Defaults to Arabic ('ar') when locale is omitted or unrecognized.
 */
export const localizePushNotification = ({ type, title, body, locale }) => {
  const rawTitle = String(title || "");
  const rawBody = String(body || "");
  if (locale === "en") {
    return { title: rawTitle, body: rawBody };
  }

  const localizedTitle = hasArabic(rawTitle)
    ? rawTitle
    : ARABIC_TITLES_BY_ENGLISH.get(rawTitle.trim()) ||
      ARABIC_TITLES_BY_TYPE.get(type) ||
      rawTitle;

  const localizedBody = translateBodyToArabic(rawBody);
  return { title: localizedTitle, body: localizedBody };
};
