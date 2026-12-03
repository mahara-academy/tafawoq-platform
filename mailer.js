const nodemailer = require('nodemailer');

function makeTransport() {
  if (!process.env.SMTP_HOST) return null;
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

async function sendMail(to, subject, html) {
  const t = makeTransport();
  if (!t) {
    console.log('[mail:no-smtp] to=%s subject=%s', to, subject);
    return false;
  }
  const from = process.env.MAIL_FROM || process.env.SMTP_USER;
  await t.sendMail({ from, to, subject, html });
  return true;
}

function codeEmail(siteName, code, purpose) {
  const title = purpose === 'reset' ? 'استعادة كلمة المرور' : 'تأكيد البريد الإلكتروني';
  return `
  <div dir="rtl" style="font-family:Tahoma,Arial,sans-serif;background:#f4f6fb;padding:32px 0">
    <div style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e5e9f2">
      <div style="background:#14213d;padding:20px 24px;color:#ffffff;font-size:18px;font-weight:bold">${siteName}</div>
      <div style="padding:28px 24px;color:#1f2937">
        <p style="font-size:16px;margin:0 0 12px">${title}</p>
        <p style="margin:0 0 18px;line-height:1.8">أهلاً بك. كود التحقق الخاص بك هو:</p>
        <div style="font-size:32px;letter-spacing:8px;font-weight:bold;color:#14213d;background:#f4f6fb;border-radius:8px;text-align:center;padding:14px 0">${code}</div>
        <p style="margin:18px 0 0;line-height:1.8;color:#6b7280;font-size:13px">الكود صالح لمدة 15 دقيقة. إذا لم تطلب هذا الكود، تجاهل هذه الرسالة.</p>
      </div>
    </div>
  </div>`;
}

module.exports = { sendMail, codeEmail };
