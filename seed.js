const { db, setSetting, getSetting } = require('./db');

async function seedIfEmpty(bcrypt) {
  if (await getSetting('seeded', null)) return;

  const defaults = {
    site_name: 'أكاديمية التفوق',
    teacher_name: 'الأستاذ',
    subject_name: '',
    whatsapp: '',
    tagline: 'شرح مبسط، تدريب مستمر، ومتابعة حقيقية حتى الامتحان',
    about: 'منصة تعليمية متكاملة: فيديوهات شرح منظمة في وحدات ودروس، امتحانات إلكترونية بتصحيح فوري، نظام نقاط وترتيب بين الطلاب، وإجابة على أسئلتك تحت كل درس.'
  };
  for (const [k, v] of Object.entries(defaults)) await setSetting(k, v);

  const adminEmail = process.env.ADMIN_EMAIL || 'admin@tafawoq.local';
  const adminPass = process.env.ADMIN_PASSWORD || 'admin12345';
  await db.prepare('INSERT INTO users (name, email, password_hash, verified, is_admin) VALUES (?, ?, ?, 1, 1)')
    .run('إدارة المنصة', adminEmail.toLowerCase(), bcrypt.hashSync(adminPass, 10));

  const g = ['الصف الأول الثانوي', 'الصف الثاني الثانوي', 'الصف الثالث الثانوي'];
  for (let i = 0; i < g.length; i++) {
    await db.prepare('INSERT INTO grades (name, sort) VALUES (?, ?)').run(g[i], i + 1);
  }

  const demoPass = bcrypt.hashSync(process.env.DEMO_PASSWORD || 'demo12345', 10);
  await db.prepare('INSERT INTO users (name, email, phone, grade_id, password_hash, verified) VALUES (?, ?, ?, ?, ?, 1)')
    .run('طالب تجريبي', 'demo@tafawoq.local', '01000000000', 3, demoPass);

  // Demo course so the platform is fully clickable on day one; the teacher replaces it from the admin panel.
  const c = await db.prepare('INSERT INTO courses (grade_id, title, description, published) VALUES (?, ?, ?, 1)')
    .run(3, 'الكورس التجريبي الشامل', 'كورس تعريفي يعرض طريقة عمل المنصة: دروس منظمة في وحدات، مذكرات للتحميل، وامتحان إلكتروني بتصحيح فوري. المحتوى الفعلي للمادة يضاف من لوحة التحكم.');
  const courseId = c.lastInsertRowid;
  const u = await db.prepare('INSERT INTO units (course_id, title, sort) VALUES (?, ?, 1)').run(courseId, 'الوحدة الأولى: مدخل وتأسيس');
  const unitId = u.lastInsertRowid;
  const l1 = await db.prepare('INSERT INTO lessons (unit_id, title, content, duration, sort) VALUES (?, ?, ?, ?, 1)')
    .run(unitId, 'الدرس الأول: كيف تستخدم المنصة', 'أهلاً بك في المنصة.\n\nفي هذا الدرس ستتعرف على طريقة المذاكرة هنا: كل وحدة تحتوي دروساً مرتبة، وبعد مشاهدة الدرس اضغط "أنهيت الدرس" ليضاف إلى تقدمك ونقاطك، ثم ادخل الامتحان الإلكتروني لتثبيت المعلومة.', '08:00');
  await db.prepare('INSERT INTO lessons (unit_id, title, content, duration, sort) VALUES (?, ?, ?, ?, 2)')
    .run(unitId, 'الدرس الثاني: تنظيم وقت المذاكرة', 'تنظيم الوقت نصف النجاح.\n\nقسّم مذاكرتك على وحدات المنصة، وحدد لكل يوم درساً واحداً على الأقل مع امتحانه. النقاط وترتيب الطلاب سيساعدانك على الالتزام.', '10:00');
  const e = await db.prepare('INSERT INTO exams (course_id, lesson_id, title, duration_min, pass_pct, published) VALUES (?, ?, ?, 5, 50, 1)')
    .run(courseId, l1.lastInsertRowid, 'امتحان تجريبي: أساسيات استخدام المنصة');
  const examId = e.lastInsertRowid;
  const qs = [
    ['ماذا تفعل بعد مشاهدة الدرس لتسجيل تقدمك؟', 'أغلق الصفحة مباشرة', 'أضغط "أنهيت الدرس"', 'أعيد تحميل الصفحة', 'لا شيء', 'b'],
    ['كيف تكتسب النقاط في المنصة؟', 'بإكمال الدروس واجتياز الامتحانات', 'بتسجيل الدخول فقط', 'بمشاركة الرابط', 'بتحميل المذكرات', 'a'],
    ['أين تكتب سؤالاً للمدرس؟', 'في صفحة أخرى خارج المنصة', 'عبر البريد فقط', 'تحت الدرس في قسم الأسئلة والتعليقات', 'لا يمكن السؤال', 'c']
  ];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i];
    await db.prepare('INSERT INTO questions (exam_id, text, a, b, c, d, correct, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(examId, q[0], q[1], q[2], q[3], q[4], q[5], i + 1);
  }
  await db.prepare('INSERT INTO announcements (title, body) VALUES (?, ?)')
    .run('أهلاً بكم في المنصة', 'المنصة مفتوحة الآن للتسجيل المجاني. سجّل حسابك، أكّد بريدك الإلكتروني بالكود، وابدأ أول درس.');

  await setSetting('seeded', '1');
  console.log('Seeded default settings, admin account, grades and demo course.');
}

module.exports = { seedIfEmpty };
