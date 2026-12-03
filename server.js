const express = require('express');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const multer = require('multer');
const { db, initDb, getSetting, setSetting } = require('./db');
const { sendMail, codeEmail } = require('./mailer');
const { seedIfEmpty } = require('./seed');

const app = express();
const PORT = process.env.PORT || 3000;

// async handler wrapper: forwards rejections to Express error handling
const h = (fn) => (req, res, next) => fn(req, res, next).catch(next);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.urlencoded({ extended: true }));
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const uploadDir = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true });
const upload = multer({
  storage: multer.diskStorage({
    destination: uploadDir,
    filename: (req, file, cb) => cb(null, Date.now() + '-' + Math.round(Math.random() * 1e6) + path.extname(file.originalname).toLowerCase())
  }),
  limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ok = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(path.extname(file.originalname).toLowerCase());
    cb(ok ? null : new Error('type'), ok);
  }
});

// ---------- sessions ----------
function parseCookies(req) {
  const s = req.headers.cookie || '';
  const out = {};
  s.split(';').forEach(p => {
    const i = p.indexOf('=');
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

app.use(h(async (req, res, next) => {
  const cookies = parseCookies(req);
  const token = cookies.sid;
  req.user = null;
  if (token) {
    const row = await db.prepare('SELECT s.token, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > datetime(\'now\')').get(token);
    if (row) req.user = row;
  }
  res.locals.user = req.user;
  res.locals.site = {
    name: await getSetting('site_name', 'أكاديمية التفوق'),
    teacher: await getSetting('teacher_name', 'الأستاذ'),
    subject: await getSetting('subject_name', ''),
    whatsapp: await getSetting('whatsapp', ''),
    tagline: await getSetting('tagline', 'شرح مبسط، تدريب مستمر، ومتابعة حقيقية حتى الامتحان'),
    about: await getSetting('about', '')
  };
  res.locals.flash = null;
  next();
}));

async function createSession(res, userId) {
  const token = crypto.randomBytes(32).toString('hex');
  await db.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, datetime(\'now\', \'+30 days\'))').run(token, userId);
  res.setHeader('Set-Cookie', `sid=${token}; Path=/; HttpOnly; Max-Age=${30 * 24 * 3600}; SameSite=Lax`);
}

function requireAuth(req, res, next) {
  if (!req.user) return res.redirect('/login?next=' + encodeURIComponent(req.originalUrl));
  next();
}
function requireAdmin(req, res, next) {
  if (!req.user || !req.user.is_admin) return res.redirect('/login');
  next();
}

async function makeCode(email, purpose) {
  const code = String(crypto.randomInt(100000, 999999));
  await db.prepare('UPDATE codes SET used = 1 WHERE email = ? AND purpose = ?').run(email, purpose);
  await db.prepare('INSERT INTO codes (email, code, purpose, expires_at) VALUES (?, ?, ?, datetime(\'now\', \'+15 minutes\'))').run(email, code, purpose);
  return code;
}
async function checkCode(email, purpose, code) {
  const row = await db.prepare('SELECT id FROM codes WHERE email = ? AND purpose = ? AND code = ? AND used = 0 AND expires_at > datetime(\'now\') ORDER BY id DESC LIMIT 1').get(email, purpose, code);
  if (!row) return false;
  await db.prepare('UPDATE codes SET used = 1 WHERE id = ?').run(row.id);
  return true;
}

function youtubeEmbed(url) {
  if (!url) return null;
  let m = url.match(/(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/)|youtu\.be\/)([\w-]{6,})/);
  return m ? 'https://www.youtube.com/embed/' + m[1] : null;
}

const gradesAll = () => db.prepare('SELECT * FROM grades ORDER BY sort, id').all();

// ---------- home ----------
app.get('/', h(async (req, res) => {
  const students = (await db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin = 0').get()).c;
  const lessons = (await db.prepare('SELECT COUNT(*) c FROM lessons').get()).c;
  const exams = (await db.prepare('SELECT COUNT(*) c FROM exams WHERE published = 1').get()).c;
  const courses = await db.prepare(`SELECT c.*, g.name grade_name,
      (SELECT COUNT(*) FROM lessons l JOIN units u ON u.id = l.unit_id WHERE u.course_id = c.id) lessons_count,
      (SELECT COUNT(*) FROM enrollments e WHERE e.course_id = c.id) students_count
    FROM courses c LEFT JOIN grades g ON g.id = c.grade_id WHERE c.published = 1 ORDER BY c.created_at DESC LIMIT 6`).all();
  const announcements = await db.prepare('SELECT * FROM announcements ORDER BY created_at DESC LIMIT 3').all();
  res.render('home', { grades: await gradesAll(), courses, students, lessons, exams, announcements });
}));

// ---------- auth ----------
app.get('/signup', h(async (req, res) => res.render('signup', { grades: await gradesAll(), error: null, data: {} })));
app.post('/signup', h(async (req, res) => {
  const { name, email, phone, grade_id, password, password2 } = req.body;
  const data = { name, email, phone, grade_id };
  const fail = async (error) => res.render('signup', { grades: await gradesAll(), error, data });
  if (!name || !email || !password) return fail('اكتب الاسم والبريد الإلكتروني وكلمة المرور');
  if (password.length < 6) return fail('كلمة المرور لازم تكون 6 أحرف على الأقل');
  if (password !== password2) return fail('كلمتا المرور غير متطابقتين');
  const em = email.trim().toLowerCase();
  const existing = await db.prepare('SELECT id, verified FROM users WHERE email = ?').get(em);
  if (existing && existing.verified) return fail('هذا البريد مسجل بالفعل، جرّب تسجيل الدخول');
  if (existing) await db.prepare('DELETE FROM users WHERE id = ?').run(existing.id);
  const hash = bcrypt.hashSync(password, 10);
  await db.prepare('INSERT INTO users (name, email, phone, grade_id, password_hash) VALUES (?, ?, ?, ?, ?)').run(name.trim(), em, phone || '', grade_id || null, hash);
  const code = await makeCode(em, 'verify');
  await sendMail(em, 'كود التحقق - ' + res.locals.site.name, codeEmail(res.locals.site.name, code, 'verify'));
  res.redirect('/verify?email=' + encodeURIComponent(em));
}));

app.get('/verify', (req, res) => res.render('verify', { email: req.query.email || '', error: null }));
app.post('/verify', h(async (req, res) => {
  const { email, code } = req.body;
  if (!(await checkCode(email, 'verify', (code || '').trim()))) {
    return res.render('verify', { email, error: 'الكود غير صحيح أو منتهي الصلاحية' });
  }
  await db.prepare('UPDATE users SET verified = 1 WHERE email = ?').run(email);
  const user = await db.prepare('SELECT * FROM users WHERE email = ?').get(email);
  await createSession(res, user.id);
  res.redirect('/dashboard');
}));
app.post('/resend', h(async (req, res) => {
  const email = req.body.email;
  const user = await db.prepare('SELECT id FROM users WHERE email = ? AND verified = 0').get(email || '');
  if (user) {
    const code = await makeCode(email, 'verify');
    await sendMail(email, 'كود التحقق - ' + res.locals.site.name, codeEmail(res.locals.site.name, code, 'verify'));
  }
  res.render('verify', { email, error: 'إذا كان البريد مسجلاً فقد أرسلنا كوداً جديداً' });
}));

app.get('/login', (req, res) => res.render('login', { error: null, next: req.query.next || '' }));
app.post('/login', h(async (req, res) => {
  const { email, password } = req.body;
  const user = await db.prepare('SELECT * FROM users WHERE email = ?').get((email || '').trim().toLowerCase());
  if (!user || !bcrypt.compareSync(password || '', user.password_hash)) {
    return res.render('login', { error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة', next: req.body.next || '' });
  }
  if (!user.verified) {
    const code = await makeCode(user.email, 'verify');
    await sendMail(user.email, 'كود التحقق - ' + res.locals.site.name, codeEmail(res.locals.site.name, code, 'verify'));
    return res.redirect('/verify?email=' + encodeURIComponent(user.email));
  }
  await createSession(res, user.id);
  res.redirect(req.body.next && req.body.next.startsWith('/') ? req.body.next : '/dashboard');
}));
app.get('/logout', h(async (req, res) => {
  const cookies = parseCookies(req);
  if (cookies.sid) await db.prepare('DELETE FROM sessions WHERE token = ?').run(cookies.sid);
  res.setHeader('Set-Cookie', 'sid=; Path=/; HttpOnly; Max-Age=0');
  res.redirect('/');
}));

app.get('/forgot', (req, res) => res.render('forgot', { error: null, sent: false }));
app.post('/forgot', h(async (req, res) => {
  const email = (req.body.email || '').trim().toLowerCase();
  const user = await db.prepare('SELECT id FROM users WHERE email = ?').get(email);
  if (user) {
    const code = await makeCode(email, 'reset');
    await sendMail(email, 'استعادة كلمة المرور - ' + res.locals.site.name, codeEmail(res.locals.site.name, code, 'reset'));
  }
  res.render('forgot', { error: null, sent: true, email });
}));
app.post('/reset', h(async (req, res) => {
  const { email, code, password, password2 } = req.body;
  if (!password || password.length < 6 || password !== password2) {
    return res.render('forgot', { error: 'كلمة المرور غير صالحة أو غير متطابقة', sent: true, email });
  }
  if (!(await checkCode(email, 'reset', (code || '').trim()))) {
    return res.render('forgot', { error: 'الكود غير صحيح أو منتهي الصلاحية', sent: true, email });
  }
  await db.prepare('UPDATE users SET password_hash = ? WHERE email = ?').run(bcrypt.hashSync(password, 10), email);
  res.render('login', { error: 'تم تغيير كلمة المرور، سجّل الدخول الآن', next: '' });
}));

// ---------- student ----------
app.get('/dashboard', requireAuth, h(async (req, res) => {
  const grade = req.user.grade_id ? await db.prepare('SELECT * FROM grades WHERE id = ?').get(req.user.grade_id) : null;
  const enrolled = await db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM lessons l JOIN units u ON u.id=l.unit_id WHERE u.course_id=c.id) lessons_count,
      (SELECT COUNT(*) FROM lesson_progress p JOIN lessons l ON l.id=p.lesson_id JOIN units u ON u.id=l.unit_id WHERE u.course_id=c.id AND p.user_id=?) done_count
    FROM enrollments e JOIN courses c ON c.id = e.course_id WHERE e.user_id = ?`).all(req.user.id, req.user.id);
  const available = await db.prepare(`SELECT c.*, g.name grade_name,
      (SELECT COUNT(*) FROM lessons l JOIN units u ON u.id=l.unit_id WHERE u.course_id=c.id) lessons_count
    FROM courses c LEFT JOIN grades g ON g.id=c.grade_id
    WHERE c.published = 1 AND c.id NOT IN (SELECT course_id FROM enrollments WHERE user_id = ?)
    ORDER BY (c.grade_id = ?) DESC, c.created_at DESC LIMIT 6`).all(req.user.id, req.user.grade_id || -1);
  const attempts = await db.prepare('SELECT a.*, x.title exam_title FROM exam_attempts a JOIN exams x ON x.id=a.exam_id WHERE a.user_id=? ORDER BY a.finished_at DESC LIMIT 5').all(req.user.id);
  const announcements = await db.prepare('SELECT * FROM announcements ORDER BY created_at DESC LIMIT 3').all();
  const rank = (await db.prepare('SELECT COUNT(*) + 1 r FROM users WHERE is_admin = 0 AND points > ?').get(req.user.points)).r;
  res.render('dashboard', { grade, enrolled, available, attempts, announcements, rank });
}));

app.get('/courses/:id', h(async (req, res) => {
  const course = await db.prepare('SELECT c.*, g.name grade_name FROM courses c LEFT JOIN grades g ON g.id=c.grade_id WHERE c.id = ? AND c.published = 1').get(req.params.id);
  if (!course) return res.status(404).render('404');
  const units = await db.prepare('SELECT * FROM units WHERE course_id = ? ORDER BY sort, id').all(course.id);
  const lessonsByUnit = {};
  for (const u of units) {
    const ls = await db.prepare('SELECT * FROM lessons WHERE unit_id = ? ORDER BY sort, id').all(u.id);
    lessonsByUnit[u.id] = [];
    for (const l of ls) {
      const doneRow = req.user ? await db.prepare('SELECT 1 x FROM lesson_progress WHERE user_id=? AND lesson_id=?').get(req.user.id, l.id) : null;
      lessonsByUnit[u.id].push({ ...l, done: !!doneRow });
    }
  }
  const exams = await db.prepare('SELECT * FROM exams WHERE course_id = ? AND published = 1').all(course.id);
  const enrolled = req.user ? !!(await db.prepare('SELECT 1 x FROM enrollments WHERE user_id=? AND course_id=?').get(req.user.id, course.id)) : false;
  const students = (await db.prepare('SELECT COUNT(*) c FROM enrollments WHERE course_id=?').get(course.id)).c;
  res.render('course', { course, units, lessonsByUnit, exams, enrolled, students });
}));

app.post('/courses/:id/enroll', requireAuth, h(async (req, res) => {
  await db.prepare('INSERT OR IGNORE INTO enrollments (user_id, course_id) VALUES (?, ?)').run(req.user.id, req.params.id);
  res.redirect('/courses/' + req.params.id);
}));

app.get('/lessons/:id', requireAuth, h(async (req, res) => {
  const lesson = await db.prepare('SELECT l.*, u.course_id, u.title unit_title FROM lessons l JOIN units u ON u.id=l.unit_id WHERE l.id = ?').get(req.params.id);
  if (!lesson) return res.status(404).render('404');
  const course = await db.prepare('SELECT * FROM courses WHERE id = ? AND published = 1').get(lesson.course_id);
  if (!course) return res.status(404).render('404');
  await db.prepare('INSERT OR IGNORE INTO enrollments (user_id, course_id) VALUES (?, ?)').run(req.user.id, course.id);
  const sibs = await db.prepare('SELECT * FROM lessons WHERE unit_id = ? ORDER BY sort, id').all(lesson.unit_id);
  const idx = sibs.findIndex(s => s.id === lesson.id);
  const prev = idx > 0 ? sibs[idx - 1] : null;
  const next = idx < sibs.length - 1 ? sibs[idx + 1] : null;
  const done = !!(await db.prepare('SELECT 1 x FROM lesson_progress WHERE user_id=? AND lesson_id=?').get(req.user.id, lesson.id));
  const comments = await db.prepare(`SELECT cm.*, u.name user_name FROM comments cm JOIN users u ON u.id=cm.user_id WHERE cm.lesson_id=? ORDER BY cm.created_at DESC LIMIT 50`).all(lesson.id);
  const exams = await db.prepare('SELECT * FROM exams WHERE lesson_id = ? AND published = 1').all(lesson.id);
  res.render('lesson', { lesson, course, prev, next, done, comments, exams, embed: youtubeEmbed(lesson.video_url) });
}));

app.post('/lessons/:id/complete', requireAuth, h(async (req, res) => {
  const info = await db.prepare('INSERT OR IGNORE INTO lesson_progress (user_id, lesson_id) VALUES (?, ?)').run(req.user.id, req.params.id);
  if (info.changes > 0) await db.prepare('UPDATE users SET points = points + 2 WHERE id = ?').run(req.user.id);
  res.redirect('/lessons/' + req.params.id);
}));

app.post('/lessons/:id/comments', requireAuth, h(async (req, res) => {
  const body = (req.body.body || '').trim();
  if (body) await db.prepare('INSERT INTO comments (lesson_id, user_id, body) VALUES (?, ?, ?)').run(req.params.id, req.user.id, body);
  res.redirect('/lessons/' + req.params.id + '#comments');
}));

app.get('/exams/:id', requireAuth, h(async (req, res) => {
  const exam = await db.prepare('SELECT * FROM exams WHERE id = ? AND published = 1').get(req.params.id);
  if (!exam) return res.status(404).render('404');
  const questions = await db.prepare('SELECT * FROM questions WHERE exam_id = ? ORDER BY sort, id').all(exam.id);
  if (!questions.length) return res.status(404).render('404');
  const best = await db.prepare('SELECT MAX(score) m, COUNT(*) c FROM exam_attempts WHERE user_id=? AND exam_id=?').get(req.user.id, exam.id);
  res.render('exam', { exam, questions, best });
}));

app.post('/exams/:id/submit', requireAuth, h(async (req, res) => {
  const exam = await db.prepare('SELECT * FROM exams WHERE id = ? AND published = 1').get(req.params.id);
  if (!exam) return res.status(404).render('404');
  const questions = await db.prepare('SELECT * FROM questions WHERE exam_id = ? ORDER BY sort, id').all(exam.id);
  let score = 0;
  const review = questions.map(q => {
    const chosen = req.body['q' + q.id] || '';
    const right = chosen === q.correct;
    if (right) score++;
    return { ...q, chosen, right };
  });
  const prevBest = (await db.prepare('SELECT MAX(score) m FROM exam_attempts WHERE user_id=? AND exam_id=?').get(req.user.id, exam.id)).m;
  await db.prepare('INSERT INTO exam_attempts (user_id, exam_id, score, total) VALUES (?, ?, ?, ?)').run(req.user.id, exam.id, score, questions.length);
  if (prevBest === null || score > Number(prevBest)) {
    const delta = score - (Number(prevBest) || 0);
    if (delta > 0) await db.prepare('UPDATE users SET points = points + ? WHERE id = ?').run(delta * 5, req.user.id);
  }
  const pct = Math.round((score / questions.length) * 100);
  res.render('exam-result', { exam, review, score, total: questions.length, pct, passed: pct >= exam.pass_pct });
}));

app.get('/leaderboard', h(async (req, res) => {
  const gradeId = Number(req.query.grade) || null;
  const rows = gradeId
    ? await db.prepare('SELECT id, name, points, grade_id FROM users WHERE is_admin = 0 AND verified = 1 AND grade_id = ? ORDER BY points DESC, id LIMIT 50').all(gradeId)
    : await db.prepare('SELECT id, name, points, grade_id FROM users WHERE is_admin = 0 AND verified = 1 ORDER BY points DESC, id LIMIT 50').all();
  res.render('leaderboard', { rows, grades: await gradesAll(), gradeId });
}));

// ---------- admin ----------
app.get('/admin', requireAdmin, h(async (req, res) => {
  const stats = {
    students: (await db.prepare('SELECT COUNT(*) c FROM users WHERE is_admin=0').get()).c,
    courses: (await db.prepare('SELECT COUNT(*) c FROM courses').get()).c,
    lessons: (await db.prepare('SELECT COUNT(*) c FROM lessons').get()).c,
    exams: (await db.prepare('SELECT COUNT(*) c FROM exams').get()).c,
    attempts: (await db.prepare('SELECT COUNT(*) c FROM exam_attempts').get()).c,
    comments: (await db.prepare('SELECT COUNT(*) c FROM comments WHERE reply IS NULL').get()).c
  };
  const recentStudents = await db.prepare('SELECT u.*, g.name grade_name FROM users u LEFT JOIN grades g ON g.id=u.grade_id WHERE u.is_admin=0 ORDER BY u.created_at DESC LIMIT 8').all();
  res.render('admin/index', { stats, recentStudents });
}));

app.get('/admin/settings', requireAdmin, (req, res) => res.render('admin/settings', { saved: false, s: res.locals.site }));
app.post('/admin/settings', requireAdmin, h(async (req, res) => {
  for (const k of ['site_name', 'teacher_name', 'subject_name', 'whatsapp', 'tagline', 'about']) {
    if (req.body[k] !== undefined) await setSetting(k, req.body[k]);
  }
  const s = {
    name: await getSetting('site_name'), teacher: await getSetting('teacher_name'), subject: await getSetting('subject_name'),
    whatsapp: await getSetting('whatsapp'), tagline: await getSetting('tagline'), about: await getSetting('about')
  };
  res.render('admin/settings', { saved: true, s });
}));

app.get('/admin/grades', requireAdmin, h(async (req, res) => res.render('admin/grades', { grades: await gradesAll() })));
app.post('/admin/grades', requireAdmin, h(async (req, res) => {
  if (req.body.name && req.body.name.trim()) await db.prepare('INSERT INTO grades (name, sort) VALUES (?, ?)').run(req.body.name.trim(), Number(req.body.sort) || 0);
  res.redirect('/admin/grades');
}));
app.post('/admin/grades/:id/delete', requireAdmin, h(async (req, res) => {
  await db.prepare('DELETE FROM grades WHERE id = ?').run(req.params.id);
  res.redirect('/admin/grades');
}));

app.get('/admin/courses', requireAdmin, h(async (req, res) => {
  const courses = await db.prepare(`SELECT c.*, g.name grade_name,
    (SELECT COUNT(*) FROM units u WHERE u.course_id=c.id) units_count,
    (SELECT COUNT(*) FROM enrollments e WHERE e.course_id=c.id) students_count
    FROM courses c LEFT JOIN grades g ON g.id=c.grade_id ORDER BY c.created_at DESC`).all();
  res.render('admin/courses', { courses, grades: await gradesAll() });
}));
app.post('/admin/courses', requireAdmin, upload.single('image'), h(async (req, res) => {
  const img = req.file ? '/uploads/' + req.file.filename : (req.body.image_url || '');
  await db.prepare('INSERT INTO courses (grade_id, title, description, image, published) VALUES (?, ?, ?, ?, ?)')
    .run(req.body.grade_id || null, req.body.title, req.body.description || '', img, req.body.published ? 1 : 0);
  res.redirect('/admin/courses');
}));
app.get('/admin/courses/:id', requireAdmin, h(async (req, res) => {
  const course = await db.prepare('SELECT * FROM courses WHERE id=?').get(req.params.id);
  if (!course) return res.redirect('/admin/courses');
  const units = await db.prepare('SELECT * FROM units WHERE course_id=? ORDER BY sort, id').all(course.id);
  const lessonsByUnit = {};
  for (const u of units) {
    lessonsByUnit[u.id] = await db.prepare('SELECT * FROM lessons WHERE unit_id=? ORDER BY sort, id').all(u.id);
  }
  const exams = await db.prepare('SELECT * FROM exams WHERE course_id=?').all(course.id);
  res.render('admin/course', { course, units, lessonsByUnit, exams, grades: await gradesAll() });
}));
app.post('/admin/courses/:id', requireAdmin, upload.single('image'), h(async (req, res) => {
  const course = await db.prepare('SELECT * FROM courses WHERE id=?').get(req.params.id);
  const img = req.file ? '/uploads/' + req.file.filename : (req.body.image_url || course.image);
  await db.prepare('UPDATE courses SET grade_id=?, title=?, description=?, image=?, published=? WHERE id=?')
    .run(req.body.grade_id || null, req.body.title, req.body.description || '', img, req.body.published ? 1 : 0, req.params.id);
  res.redirect('/admin/courses/' + req.params.id);
}));
app.post('/admin/courses/:id/delete', requireAdmin, h(async (req, res) => {
  const id = req.params.id;
  await db.prepare('DELETE FROM questions WHERE exam_id IN (SELECT id FROM exams WHERE course_id=?)').run(id);
  await db.prepare('DELETE FROM exams WHERE course_id=?').run(id);
  await db.prepare('DELETE FROM lessons WHERE unit_id IN (SELECT id FROM units WHERE course_id=?)').run(id);
  await db.prepare('DELETE FROM units WHERE course_id=?').run(id);
  await db.prepare('DELETE FROM enrollments WHERE course_id=?').run(id);
  await db.prepare('DELETE FROM courses WHERE id=?').run(id);
  res.redirect('/admin/courses');
}));

app.post('/admin/units', requireAdmin, h(async (req, res) => {
  await db.prepare('INSERT INTO units (course_id, title, sort) VALUES (?, ?, ?)').run(req.body.course_id, req.body.title, Number(req.body.sort) || 0);
  res.redirect('/admin/courses/' + req.body.course_id);
}));
app.post('/admin/units/:id/delete', requireAdmin, h(async (req, res) => {
  const u = await db.prepare('SELECT * FROM units WHERE id=?').get(req.params.id);
  await db.prepare('DELETE FROM lessons WHERE unit_id=?').run(req.params.id);
  await db.prepare('DELETE FROM units WHERE id=?').run(req.params.id);
  res.redirect('/admin/courses/' + (u ? u.course_id : ''));
}));

app.post('/admin/lessons', requireAdmin, h(async (req, res) => {
  await db.prepare('INSERT INTO lessons (unit_id, title, video_url, pdf_url, content, duration, sort) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(req.body.unit_id, req.body.title, req.body.video_url || '', req.body.pdf_url || '', req.body.content || '', req.body.duration || '', Number(req.body.sort) || 0);
  const u = await db.prepare('SELECT course_id FROM units WHERE id=?').get(req.body.unit_id);
  res.redirect('/admin/courses/' + (u ? u.course_id : ''));
}));
app.get('/admin/lessons/:id/edit', requireAdmin, h(async (req, res) => {
  const lesson = await db.prepare('SELECT l.*, u.course_id FROM lessons l JOIN units u ON u.id=l.unit_id WHERE l.id=?').get(req.params.id);
  if (!lesson) return res.redirect('/admin/courses');
  res.render('admin/lesson-edit', { lesson });
}));
app.post('/admin/lessons/:id/edit', requireAdmin, h(async (req, res) => {
  const lesson = await db.prepare('SELECT l.*, u.course_id FROM lessons l JOIN units u ON u.id=l.unit_id WHERE l.id=?').get(req.params.id);
  await db.prepare('UPDATE lessons SET title=?, video_url=?, pdf_url=?, content=?, duration=?, sort=? WHERE id=?')
    .run(req.body.title, req.body.video_url || '', req.body.pdf_url || '', req.body.content || '', req.body.duration || '', Number(req.body.sort) || 0, req.params.id);
  res.redirect('/admin/courses/' + lesson.course_id);
}));
app.post('/admin/lessons/:id/delete', requireAdmin, h(async (req, res) => {
  const lesson = await db.prepare('SELECT l.*, u.course_id FROM lessons l JOIN units u ON u.id=l.unit_id WHERE l.id=?').get(req.params.id);
  await db.prepare('DELETE FROM lesson_progress WHERE lesson_id=?').run(req.params.id);
  await db.prepare('DELETE FROM comments WHERE lesson_id=?').run(req.params.id);
  await db.prepare('DELETE FROM lessons WHERE id=?').run(req.params.id);
  res.redirect('/admin/courses/' + (lesson ? lesson.course_id : ''));
}));

app.get('/admin/exams', requireAdmin, h(async (req, res) => {
  const exams = await db.prepare(`SELECT x.*, c.title course_title, (SELECT COUNT(*) FROM questions q WHERE q.exam_id=x.id) qcount,
    (SELECT COUNT(*) FROM exam_attempts a WHERE a.exam_id=x.id) attempts
    FROM exams x LEFT JOIN courses c ON c.id=x.course_id ORDER BY x.id DESC`).all();
  const courses = await db.prepare('SELECT id, title FROM courses ORDER BY title').all();
  res.render('admin/exams', { exams, courses });
}));
app.post('/admin/exams', requireAdmin, h(async (req, res) => {
  await db.prepare('INSERT INTO exams (course_id, title, duration_min, pass_pct, published) VALUES (?, ?, ?, ?, ?)')
    .run(req.body.course_id || null, req.body.title, Number(req.body.duration_min) || 10, Number(req.body.pass_pct) || 50, req.body.published ? 1 : 0);
  res.redirect('/admin/exams');
}));
app.get('/admin/exams/:id', requireAdmin, h(async (req, res) => {
  const exam = await db.prepare('SELECT x.*, c.title course_title FROM exams x LEFT JOIN courses c ON c.id=x.course_id WHERE x.id=?').get(req.params.id);
  if (!exam) return res.redirect('/admin/exams');
  const questions = await db.prepare('SELECT * FROM questions WHERE exam_id=? ORDER BY sort, id').all(exam.id);
  const attempts = await db.prepare(`SELECT a.*, u.name user_name FROM exam_attempts a JOIN users u ON u.id=a.user_id WHERE a.exam_id=? ORDER BY a.finished_at DESC LIMIT 30`).all(exam.id);
  res.render('admin/exam', { exam, questions, attempts });
}));
app.post('/admin/exams/:id', requireAdmin, h(async (req, res) => {
  await db.prepare('UPDATE exams SET title=?, duration_min=?, pass_pct=?, published=? WHERE id=?')
    .run(req.body.title, Number(req.body.duration_min) || 10, Number(req.body.pass_pct) || 50, req.body.published ? 1 : 0, req.params.id);
  res.redirect('/admin/exams/' + req.params.id);
}));
app.post('/admin/exams/:id/delete', requireAdmin, h(async (req, res) => {
  await db.prepare('DELETE FROM questions WHERE exam_id=?').run(req.params.id);
  await db.prepare('DELETE FROM exam_attempts WHERE exam_id=?').run(req.params.id);
  await db.prepare('DELETE FROM exams WHERE id=?').run(req.params.id);
  res.redirect('/admin/exams');
}));
app.post('/admin/exams/:id/questions', requireAdmin, h(async (req, res) => {
  await db.prepare('INSERT INTO questions (exam_id, text, a, b, c, d, correct, sort) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(req.params.id, req.body.text, req.body.a, req.body.b, req.body.c, req.body.d, req.body.correct, Number(req.body.sort) || 0);
  res.redirect('/admin/exams/' + req.params.id);
}));
app.post('/admin/questions/:id/delete', requireAdmin, h(async (req, res) => {
  const q = await db.prepare('SELECT exam_id FROM questions WHERE id=?').get(req.params.id);
  await db.prepare('DELETE FROM questions WHERE id=?').run(req.params.id);
  res.redirect('/admin/exams/' + (q ? q.exam_id : ''));
}));

app.get('/admin/students', requireAdmin, h(async (req, res) => {
  const students = await db.prepare(`SELECT u.*, g.name grade_name,
    (SELECT COUNT(*) FROM enrollments e WHERE e.user_id=u.id) courses_count,
    (SELECT COUNT(*) FROM exam_attempts a WHERE a.user_id=u.id) attempts_count
    FROM users u LEFT JOIN grades g ON g.id=u.grade_id WHERE u.is_admin=0 ORDER BY u.created_at DESC`).all();
  res.render('admin/students', { students });
}));
app.post('/admin/students/:id/delete', requireAdmin, h(async (req, res) => {
  const id = req.params.id;
  await db.prepare('DELETE FROM sessions WHERE user_id=?').run(id);
  await db.prepare('DELETE FROM enrollments WHERE user_id=?').run(id);
  await db.prepare('DELETE FROM lesson_progress WHERE user_id=?').run(id);
  await db.prepare('DELETE FROM exam_attempts WHERE user_id=?').run(id);
  await db.prepare('DELETE FROM comments WHERE user_id=?').run(id);
  await db.prepare('DELETE FROM users WHERE id=? AND is_admin=0').run(id);
  res.redirect('/admin/students');
}));

app.get('/admin/comments', requireAdmin, h(async (req, res) => {
  const comments = await db.prepare(`SELECT cm.*, u.name user_name, l.title lesson_title FROM comments cm
    JOIN users u ON u.id=cm.user_id JOIN lessons l ON l.id=cm.lesson_id ORDER BY cm.created_at DESC LIMIT 100`).all();
  res.render('admin/comments', { comments });
}));
app.post('/admin/comments/:id/reply', requireAdmin, h(async (req, res) => {
  await db.prepare('UPDATE comments SET reply=? WHERE id=?').run(req.body.reply || '', req.params.id);
  res.redirect('/admin/comments');
}));

app.get('/admin/announcements', requireAdmin, h(async (req, res) => {
  const rows = await db.prepare('SELECT * FROM announcements ORDER BY created_at DESC').all();
  res.render('admin/announcements', { rows });
}));
app.post('/admin/announcements', requireAdmin, h(async (req, res) => {
  if (req.body.title && req.body.body) await db.prepare('INSERT INTO announcements (title, body) VALUES (?, ?)').run(req.body.title, req.body.body);
  res.redirect('/admin/announcements');
}));
app.post('/admin/announcements/:id/delete', requireAdmin, h(async (req, res) => {
  await db.prepare('DELETE FROM announcements WHERE id=?').run(req.params.id);
  res.redirect('/admin/announcements');
}));

app.use((req, res) => res.status(404).render('404'));

async function main() {
  await initDb();
  await seedIfEmpty(bcrypt);
  app.listen(PORT, () => console.log('Platform running on port ' + PORT));
}
main().catch(err => { console.error('Startup failed:', err); process.exit(1); });
