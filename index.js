require('dotenv').config(); // ده المحرك اللي بيسحب البيانات من ملف الـ .env

const express = require('express');
const crypto = require('crypto');
const cors = require('cors'); // تأكد من وجود هذا السطر
const app = express();
const admin = require('firebase-admin');
//const { getMessaging } = require('firebase-admin/messaging'); // أضف هذا السطر
const { createClient } = require('@supabase/supabase-js');
const axios = require('axios'); // ضيف السطر ده فوق خالص في أول الملف 
const compression = require('compression');
app.use(compression()); // إضافة التحسين
// بيانات الربط (هتلاقيها في إعدادات سوبابيز عندك - API Settings)
const supabaseUrl = process.env.SUPABASE_URL;
const supabaseKey = process.env.SUPABASE_KEY;
const supabase = createClient(supabaseUrl, supabaseKey);
const { Pool } = require('pg'); // استدعاء واحد فقط هنا
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const cron = require('node-cron');

const { initializeApp, cert } = require('firebase-admin/app');
const { getMessaging } = require('firebase-admin/messaging');
const serviceAccount = require('./serviceAccountKey.json');

const cloudinary = require('cloudinary').v2;

// إعداد كلاودينري باستخدام المفاتيح
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME || 'enxkc3ah',
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET
});

// 🌟 دالة مساعدة لرفع الصورة كـ Buffer مباشرة من الذاكرة إلى كلاودينري
const uploadBufferToCloudinary = (fileBuffer, folder = 'doctors') => {
  return new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: folder,
        transformation: [{ quality: 'auto', fetch_format: 'auto' }]
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result.secure_url);
      }
    );
    uploadStream.end(fileBuffer);
  });
};
// ==========================================================
// 🔒 رفع صور الاستشارات الطبية إلى Cloudinary بشكل خاص
// ==========================================================

const uploadConsultationImage = (fileBuffer) => {
  return new Promise((resolve, reject) => {

    const uploadStream = cloudinary.uploader.upload_stream(
      {
        folder: 'consultations',
        resource_type: 'image',
        type: 'upload',
        overwrite: false
      },
      (error, result) => {

        if (error) {
          return reject(error);
        }

        // حفظ مرجع الصورة فقط، وليس رابطًا عامًا
        resolve(result.public_id);
      }
    );

    uploadStream.end(fileBuffer);
  });
};

// صور الاستشارات: 3 صور، حتى 5MB للصورة
const consultationUpload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024,
    files: 3,
    fields: 3,
    fieldSize: 10000
  },
  fileFilter: (req, file, cb) => {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)) {
      return cb(new Error('نوع الصورة غير مدعوم'));
    }
    cb(null, true);
  }
}).array('images', 3);

// التأكد من أن الملف صورة حقيقية وليس مجرد امتداد صورة
function validConsultationImage(buffer) {
  if (!buffer || buffer.length < 12) return false;

  const jpeg = buffer[0] === 0xff &&
               buffer[1] === 0xd8 &&
               buffer[2] === 0xff;

  const png = buffer.subarray(0, 8).equals(
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  );

  const webp =
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP';

  return jpeg || png || webp;
}

// رفع صور الاستشارات بشكل عادي إلى Cloudinary
function uploadPrivateConsultationImage(buffer) {
  return new Promise((resolve, reject) => {

    const stream = cloudinary.uploader.upload_stream(
      {
        folder: 'consultations',
        resource_type: 'image',
        type: 'upload',
        overwrite: false
      },
      (error, result) => {

        if (error) return reject(error);

        // نحتفظ بمعرف الصورة لتسهيل حذفها لاحقًا
        resolve(result.public_id);
      }
    );

    stream.end(buffer);
  });
}
// التهيئة الصحيحة للمكتبة الحديثة
initializeApp({
  credential: cert(serviceAccount)
});

console.log("✅ Firebase Admin initialized successfully!");
// 3. التحقق (عشان السيرفر ميهنجش لو الملف مش مقروء)
if (!supabaseUrl || !supabaseKey) {
  console.error("❌ خطأ: لم يتم العثور على بيانات Supabase في ملف .env");
  process.exit(1);
}
// --- 1. الإعدادات العامة ---
app.use(cors());
app.use(express.json());
// إعداد مجلد الرفع (Uploads) للتأكد من وجوده
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir);
}
// جعل مجلد الصور متاحاً للوصول عبر الرابط
app.use('/uploads', express.static(uploadDir));
// إعدادات التخزين لـ Multer
// التخزين في الذاكرة المؤقتة فقط (Memory Storage)
const storage = multer.memoryStorage();
const upload = multer({ storage: storage });
// إعدادات الاتصال بـ PostgreSQL (تمت إزالة التكرار)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: {
    rejectUnauthorized: false
  }
});


// ==================================================
// 🔐 حماية دخول الأدمن
// ==================================================

const revokedAdminTokens = new Set();

function getAdminTokenSecret() {
  return (
    process.env.ADMIN_TOKEN_SECRET ||
    crypto
      .createHash('sha256')
      .update(`doctoreg-admin:${process.env.ADMIN_PASSWORD || ''}`)
      .digest('hex')
  );
}

function signAdminToken() {
  const payload = Buffer.from(
    JSON.stringify({
      role: 'admin',
      exp: Date.now() + 24 * 60 * 60 * 1000
    })
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', getAdminTokenSecret())
    .update(payload)
    .digest('base64url');

  return `${payload}.${sig}`;
}

function requireAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ')
      ? authHeader.slice(7).trim()
      : '';

    if (!token || !token.includes('.') || revokedAdminTokens.has(token)) {
      return res.status(401).json({
        success: false,
        message: 'غير مصرح بالدخول'
      });
    }

    const [payload, sig] = token.split('.');
    const expectedSig = crypto
      .createHmac('sha256', getAdminTokenSecret())
      .update(payload)
      .digest('base64url');

    const suppliedBuf = Buffer.from(sig || '');
    const expectedBuf = Buffer.from(expectedSig);

    if (
      suppliedBuf.length !== expectedBuf.length ||
      !crypto.timingSafeEqual(suppliedBuf, expectedBuf)
    ) {
      return res.status(401).json({
        success: false,
        message: 'غير مصرح بالدخول'
      });
    }

    const decoded = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8')
    );

    if (decoded?.role !== 'admin' || !decoded?.exp || decoded.exp < Date.now()) {
      return res.status(401).json({
        success: false,
        message: 'انتهت جلسة الأدمن، يرجى تسجيل الدخول مرة أخرى'
      });
    }

    next();
  } catch {
    return res.status(401).json({
      success: false,
      message: 'غير مصرح بالدخول'
    });
  }
}

// تسجيل دخول الأدمن
app.post('/api/admin/login', (req, res) => {
  const { password } = req.body;

  const savedPassword = process.env.ADMIN_PASSWORD;

  if (!savedPassword || typeof password !== 'string') {
    return res.status(401).json({
      success: false,
      message: 'بيانات الدخول غير صحيحة'
    });
  }

  const supplied = Buffer.from(password);
  const expected = Buffer.from(savedPassword);

  const passwordIsValid =
    supplied.length === expected.length &&
    crypto.timingSafeEqual(supplied, expected);

  if (!passwordIsValid) {
    return res.status(401).json({
      success: false,
      message: 'بيانات الدخول غير صحيحة'
    });
  }

 const token = signAdminToken();

  return res.json({
    success: true,
    token
  });
});

// تسجيل خروج الأدمن
app.post('/api/admin/logout', requireAdmin, (req, res) => {
  const token = (req.headers.authorization || '').slice(7).trim();
  if (token) revokedAdminTokens.add(token);

  res.json({ success: true });
});

// ==========================================
// 🚀 كود السيرفر المصلح لخدمة الإشعارات (server.js)
// ==========================================
// 🔔 الـ API المصلح لإرسال الإشعارات الجماعية والفردية بالتوافق مع كروت الإرسال
app.post('/api/send-bulk-notification', requireAdmin, async (req, res) => {
    // توحيد الحقول المستلمة من طريقتي الإرسال (Dashboard أو NotificationsManager)
    let { targetType, targetId, targetGroup, title, body } = req.body; 

    // إذا جاء الطلب بالصيغة القديمة من لوحة التحكم (targetGroup = 'patients' أو 'doctors')
    if (targetGroup) {
        if (targetGroup === 'patients') targetType = 'all_patients';
        if (targetGroup === 'doctors') targetType = 'all_doctors';
    }

    // التحقق الفوري من صحة المدخلات الأساسية لمنع الفشل
    if (!title || !body) {
        return res.status(400).json({ error: "يرجى ملء كافة حقول العنوان ونص الإشعار تلقائياً" });
    }
    try {
        let query = '';
        let values = [];
        // تحديد الاستعلام المناسب لجمع التوكنات FCM المسجلة بناءً على رغبة الإرسال
        if (targetType === 'all_doctors') {
            query = "SELECT fcm_token FROM doctors WHERE fcm_token IS NOT NULL AND fcm_token != ''";
        } else if (targetType === 'all_patients') {
            query = "SELECT fcm_token FROM patients WHERE fcm_token IS NOT NULL AND fcm_token != ''";
        } else if (targetType === 'specific_doctor' && targetId) {
            query = "SELECT fcm_token FROM doctors WHERE id = $1 AND fcm_token IS NOT NULL AND fcm_token != ''";
            values = [targetId];
        } else {
            return res.status(400).json({ error: "بيانات الإرسال غير متوافقة أو نوع المستلم خاطئ" });
        }

        // تنفيذ الاستعلام لجلب توكنات التطبيقات النشطة
        const result = await pool.query(query, values);
        
        // استخلاص وتنظيف التوكنات (التخلص من المسافات الفارغة والتكرار)
        const rawTokens = result.rows.map(row => row.fcm_token?.trim()).filter(Boolean);
        const tokens = [...new Set(rawTokens)];

        if (tokens.length === 0) {
            return res.status(404).json({ error: "تنبيه: لم يتم العثور على أي توكنات FCM نشطة لهذه الفئة!" });
        }

        let successCount = 0;
        let failureCount = 0;

        // إرسال الإشعارات على دفعات (مجموعة 500 كحد أقصى لكل نداء لفايربيز)
        for (let i = 0; i < tokens.length; i += 500) {
            const chunk = tokens.slice(i, i + 500);
            
            const message = {
                notification: { title, body },
                  // 🔔 بيانات خاصة بالويب لفتح صفحة تفاصيل الإشعار
    data: {
        notif_title: String(title),
        notif_body: String(body)
    },
                tokens: chunk,
                // إعدادات مخصصة لأندرويد لتشغيل شاشة التنبيه الفوري بهزاز وصوت مرتفع الأهمية
                android: {
                    priority: 'high',
                    notification: {
                        channelId: 'high_importance_channel',
                        clickAction: 'FLUTTER_NOTIFICATION_CLICK',
                        sound: 'default'
                    }
                },
                // إعدادات IOS لتفعيل الشارة الخارجية وصوت التنبيه
                apns: {
                    payload: {
                        aps: {
                            badge: 1,
                            sound: 'default'
                        }
                    }
                }
            };
            
            // تنفيذ الإرسال الآمن باستخدام مكتبة Messaging الموصى بها رسمياً
            const response = await getMessaging().sendEachForMulticast(message);
            successCount += response.successCount;
            failureCount += response.failureCount;
        }

        console.log(`📢 تم إرسال الإشعارات الجماعية: نجح ${successCount} | فشل ${failureCount}`);
        res.status(200).json({ 
            status: "تم الإرسال بنجاح!", 
            message: `تم إرسال الإشعار لـ ${successCount} جهاز بنجاح. وفشل الإرسال لـ ${failureCount} جهاز.`, 
            sent: successCount, 
            failed: failureCount 
        });

    } catch (err) {
        console.error("❌ خطأ أثناء تنفيذ الإرسال الجماعي:", err);
        res.status(500).json({ error: "فشل الإرسال نتيجة خطأ داخلي بالسيرفر: " + err.message });
    }
});

// باقي المسارات (doctors, register-doctor, book-appointment...) تعمل كما هي تماماً دون تغيير




// ===============================
// Dynamic XML Sitemap
// ===============================
// ======================================================
// SEO SITEMAPS - دكتور EG
// ======================================================

const SITEMAP_BASE_URL = 'https://www.doctoreg.online';


// ======================================================
// تنظيف النص وتحويله إلى Slug
// ======================================================

const slugifyArabic = (text) => {
    if (!text) return '';

    return String(text)
        .replace(/[\/#?&\\:*"'<>|(),.]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');
};


// ======================================================
// إنشاء رابط صفحة الطبيب
// ======================================================

const generateDoctorSlug = (doc) => {
    if (!doc || !doc.id) return '';

    const titlePart = doc.title ? `${doc.title} ` : '';

    const rawText =
        `دكتور ${doc.name || ''} ${titlePart}${doc.specialty || ''}`.trim();

    const cleanSlug = slugifyArabic(rawText);

    return `${doc.id}-${encodeURIComponent(cleanSlug)}`;
};


// ======================================================
// دالة مساعدة لجلب الأطباء النشطين
// ======================================================

// ======================================================
// دالة جلب جميع الأطباء النشطين للسايت ماب
// باستخدام Pagination لتجاوز حد Supabase
// ======================================================

let cachedSitemapDoctors = null;
let cachedSitemapDoctorsAt = 0;
let sitemapDoctorsFetchPromise = null;
const SITEMAP_CACHE_TTL_MS = 10 * 60 * 1000; // تحديث الكاش كل 10 دقائق

const getActiveDoctorsForSitemap = async () => {
    const now = Date.now();

    // إذا الكاش ما زال صالحاً، أرجعه فوراً بدون أي استعلام لـ Supabase
    if (cachedSitemapDoctors && (now - cachedSitemapDoctorsAt) < SITEMAP_CACHE_TTL_MS) {
        return cachedSitemapDoctors;
    }

    // إذا كان هناك طلب جارٍ حالياً بالفعل، انتظر نفس الطلب بدلاً من تكراره
    if (sitemapDoctorsFetchPromise) {
        return sitemapDoctorsFetchPromise;
    }

    sitemapDoctorsFetchPromise = (async () => {
        try {
            const allDoctors = [];
            const pageSize = 500;
            let from = 0;

            while (true) {
                const { data, error } = await supabase
                    .from('doctors')
                    .select(`
                        id,
                        name,
                        title,
                        specialty,
                        additional_specialty,
                        city,
                        area,
                        fee,
                        address,
                        image_url,
                        sort_order,
                        featured,
                       rating,
                        rating_count,
                        is_suspended
                    `)
                    .eq('is_active', true)
                    .order('id', { ascending: true })
                    .range(from, from + pageSize - 1);

                if (error) {
                    throw error;
                }

                if (!data || data.length === 0) {
                    break;
                }

                allDoctors.push(...data);

                if (data.length < pageSize) {
                    break;
                }

                from += pageSize;
            }

            cachedSitemapDoctors = allDoctors;
            cachedSitemapDoctorsAt = Date.now();

            console.log(
                `✅ Sitemap: loaded ${allDoctors.length} active doctors`
            );

            return allDoctors;
        } finally {
            sitemapDoctorsFetchPromise = null;
        }
    })();

    return sitemapDoctorsFetchPromise;
};


// ======================================================
// دالة لإنشاء XML URL
// ======================================================

const createSitemapUrl = (
    loc,
    changefreq = 'weekly',
    priority = '0.8',
    lastmod = null
) => {

    let lastmodXml = '';

    if (lastmod) {
        const date = new Date(lastmod);

        if (!Number.isNaN(date.getTime())) {
            lastmodXml =
                `<lastmod>${date.toISOString()}</lastmod>`;
        }
    }

    const safeLoc = String(loc)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');

    return `
    <url>
        <loc>${safeLoc}</loc>
        ${lastmodXml}
        <changefreq>${changefreq}</changefreq>
        <priority>${priority}</priority>
    </url>`;
};


// ======================================================
// 1. SITEMAP INDEX
// https://www.doctoreg.online/sitemap.xml
// ======================================================

app.get('/sitemap.xml', (req, res) => {

    const sitemapIndex = `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">

    <sitemap>
        <loc>${SITEMAP_BASE_URL}/sitemap-doctors.xml</loc>
    </sitemap>

    <sitemap>
        <loc>${SITEMAP_BASE_URL}/sitemap-categories.xml</loc>
    </sitemap>

    <sitemap>
        <loc>${SITEMAP_BASE_URL}/sitemap-services.xml</loc>
    </sitemap>

    <sitemap>
    <loc>${SITEMAP_BASE_URL}/sitemap-articles.xml</loc>
</sitemap>

</sitemapindex>`;

    res.set('Content-Type', 'application/xml; charset=utf-8');
    res.send(sitemapIndex);
});


// ======================================================
// 2. DOCTORS SITEMAP
// صفحات الأطباء فقط
// ======================================================

app.get('/sitemap-doctors.xml', async (req, res) => {

    try {

        const doctors = await getActiveDoctorsForSitemap();

        const urls = [];

        doctors.forEach((doctor) => {

            const doctorSlug = generateDoctorSlug(doctor);

            if (!doctorSlug) return;

            urls.push(
                createSitemapUrl(
                    `${SITEMAP_BASE_URL}/dr/${doctorSlug}`,
                    'weekly',
                    '0.8'
                )
            );

        });

        const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;

        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.send(sitemap);

    } catch (error) {

        console.error('Doctors sitemap error:', error);

        res.status(500).send(
            'Error generating doctors sitemap'
        );
    }
});


// ======================================================
// 3. CATEGORIES SITEMAP
// تخصص + محافظة + منطقة
// ======================================================

app.get('/sitemap-categories.xml', async (req, res) => {

    try {

        const doctors = await getActiveDoctorsForSitemap();

        const categoryPages = new Set();

        doctors.forEach((doctor) => {

            // التخصص الأساسي والإضافي
            const specialties = [
                doctor.specialty,
                doctor.additional_specialty
            ]
                .filter(Boolean)
                .map(s => String(s).trim())
                .filter(Boolean);

            // إزالة التكرار إذا كان التخصصان متطابقين
            const uniqueSpecialties = [...new Set(specialties)];

            uniqueSpecialties.forEach((specialty) => {

                const specialtySlug = encodeURIComponent(
                    slugifyArabic(specialty)
                );

                // صفحة التخصص
                categoryPages.add(
                    `/doctors/${specialtySlug}`
                );

                // صفحة التخصص + المحافظة
                if (doctor.city) {

                    const citySlug = encodeURIComponent(
                        slugifyArabic(doctor.city)
                    );

                    categoryPages.add(
                        `/doctors/${specialtySlug}/${citySlug}`
                    );

                    // صفحة التخصص + المحافظة + المنطقة
                    if (doctor.area) {

                        const areaSlug = encodeURIComponent(
                            slugifyArabic(doctor.area)
                        );

                        categoryPages.add(
                            `/doctors/${specialtySlug}/${citySlug}/${areaSlug}`
                        );
                    }
                }
            });
        });

        const urls = [];

        categoryPages.forEach((path) => {

            urls.push(
                createSitemapUrl(
    `${SITEMAP_BASE_URL}${path}`,
    'weekly',
    '0.9',
    '2026-12-11T21:00:00.000Z'
)
            );

        });

        const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;

        res.set('Content-Type', 'application/xml; charset=utf-8');
        res.send(sitemap);

        console.log(
            `✅ Categories Sitemap: generated ${categoryPages.size} pages`
        );

    } catch (error) {

        console.error('Categories sitemap error:', error);

        res.status(500).send(
            'Error generating categories sitemap'
        );
    }
});

// ======================================================
// 4. SERVICES + MAIN PAGES SITEMAP
// ======================================================

app.get('/sitemap-services.xml', (req, res) => {

    const urls = [];


    // ==================================================
    // الصفحات الأساسية
    // ==================================================

    urls.push(
        createSitemapUrl(
            `${SITEMAP_BASE_URL}/`,
            'daily',
            '1.0',
            '2026-12-11T21:00:00.000Z'
        )
    );

    urls.push(
        createSitemapUrl(
            `${SITEMAP_BASE_URL}/search`,
            'daily',
            '0.9',
        )
    );

    urls.push(
        createSitemapUrl(
            `${SITEMAP_BASE_URL}/join`,
            'monthly',
            '0.5'
        )
    );

    urls.push(
        createSitemapUrl(
            `${SITEMAP_BASE_URL}/symptoms`,
            'weekly',
            '0.9'
        )
    );


    // ==================================================
    // صفحة الدكتور أيمن عجيب الخاصة
    // ==================================================

    const aymanSlug =
        encodeURIComponent(
            'دكتور-ايمن-عجيب-استشاري-مخ-وأعصاب-وعمود-فقري'
        );

    urls.push(
        createSitemapUrl(
            `${SITEMAP_BASE_URL}/dr/${aymanSlug}`,
            'weekly',
            '0.95'
        )
    );
// ==================================================
// صفحة استسقاء المخ عند الأطفال
// ==================================================

urls.push(
    createSitemapUrl(
        `${SITEMAP_BASE_URL}/conditions/pediatric-hydrocephalus`,
        'monthly',
        '0.85'
    )
);

    // ==================================================
    // صفحات الخدمات والمقالات
    // ==================================================

const servicesIds = [

    'spine-surgery',
    'nerve-entrapment',
    'disc-treatment',
    'back-pain',
    'migraine',
    'peripheral-neuropathy',
    'balance-disorders',
    'stroke-memory',
    'alzheimers',
    'movement-disorders',
    'multiple-sclerosis',
    'epilepsy',
    'development-delay',
    'adhd-autism',
    'memory-brain',
    'cerebral-palsy',

    // خدمات موجودة بالفعل في servicesData.js
    'syncope-intracranial-pressure',
    'idiopathic-intracranial-hypertension',

    // الخدمات الثلاث الجديدة
    'spinal-stenosis',
    'spondylolisthesis',
    'spinal-deformity'

];


    servicesIds.forEach((serviceId) => {

        urls.push(
            createSitemapUrl(
                `${SITEMAP_BASE_URL}/service/${serviceId}`,
                'monthly',
                '0.85'
            )
        );

    });


    const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.join('\n')}
</urlset>`;


    res.set(
        'Content-Type',
        'application/xml; charset=utf-8'
    );

    res.send(sitemap);
});


 // ======================================================
 // 5. MEDICAL ARTICLES SITEMAP
 // كل يوم معلومة - المقالات المنشورة فقط
 // ======================================================

 app.get('/sitemap-articles.xml', async (req, res) => {
   try {
     const result = await pool.query(`
       SELECT slug, published_at, updated_at
       FROM medical_articles
       WHERE status = 'published'
       ORDER BY published_at DESC NULLS LAST, id DESC
     `);

     const urls = [];

     // الصفحة الرئيسية لقسم كل يوم معلومة
     urls.push(`
       <url>
         <loc>${SITEMAP_BASE_URL}/medical-articles</loc>
       </url>
     `);

     // إضافة المقالات المنشورة
     result.rows.forEach((article) => {
       if (!article.slug) return;

       const articleUrl =
         `${SITEMAP_BASE_URL}/medical-articles/${encodeURIComponent(article.slug)}`;

       const modifiedDate =
         article.updated_at || article.published_at;

       const parsedDate = modifiedDate
         ? new Date(modifiedDate)
         : null;

       const lastmod =
         parsedDate && !Number.isNaN(parsedDate.getTime())
           ? `<lastmod>${parsedDate.toISOString()}</lastmod>`
           : '';

       urls.push(`
         <url>
           <loc>${articleUrl}</loc>
           ${lastmod}
         </url>
       `);
     });

     const sitemap = `<?xml version="1.0" encoding="UTF-8"?>
 <urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
 ${urls.join('\n')}
 </urlset>`;

     res.set('Content-Type', 'application/xml; charset=utf-8');
     res.send(sitemap);

   } catch (error) {
     console.error('❌ Articles sitemap error:', error);

     res.status(500).send(
       'Error generating articles sitemap'
     );
   }
 });

// ==========================================
// 🔐 تسجيل دخول الطبيب مباشرة من قاعدة البيانات
// ==========================================
const normalizeLoginDigits = (val) => {
    if (val === undefined || val === null) return '';
    return String(val)
        .replace(/[\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF\u00A0]/g, '')
        .trim()
        .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0));
};

const normalizeLoginCode = (val) => normalizeLoginDigits(val).replace(/\D/g, '');

const normalizeLoginPhone = (val) => {
    let digits = normalizeLoginDigits(val).replace(/\D/g, '');
    if (!digits) return '';
    if (digits.startsWith('0020')) digits = '0' + digits.slice(4);
    else if (digits.startsWith('20') && digits.length >= 12) digits = '0' + digits.slice(2);
    else if (digits.length === 10 && digits.startsWith('1')) digits = '0' + digits;
    return digits;
};

const normalizeLoginPassword = (val) => normalizeLoginDigits(val).trim();

// ==========================================
// 🔐 توقيع والتحقق من توكن الطبيب (للإعجاب والرد على التعليقات)
// ==========================================
const getDoctorTokenSecret = () =>
    process.env.DOCTOR_TOKEN_SECRET || process.env.ADMIN_PASSWORD || process.env.SUPABASE_KEY;

const signDoctorToken = (doctorId) => {
    const payload = Buffer.from(
        JSON.stringify({
            doctorId: Number(doctorId),
            exp: Date.now() + 30 * 24 * 60 * 60 * 1000 // صالح لمدة 30 يوماً
        })
    ).toString('base64url');

    const sig = crypto
        .createHmac('sha256', getDoctorTokenSecret())
        .update(payload)
        .digest('base64url');

    return `${payload}.${sig}`;
};

function requireDoctor(req, res, next) {
    try {
        const authHeader = req.headers.authorization || '';
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';

        if (!token || !token.includes('.')) {
            return res.status(401).json({ success: false, message: 'يرجى تسجيل الدخول كطبيب أولاً' });
        }

        const [payload, sig] = token.split('.');
        const expectedSig = crypto
            .createHmac('sha256', getDoctorTokenSecret())
            .update(payload)
            .digest('base64url');

        const suppliedBuf = Buffer.from(sig || '');
        const expectedBuf = Buffer.from(expectedSig);

        if (suppliedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(suppliedBuf, expectedBuf)) {
            return res.status(401).json({ success: false, message: 'جلسة الطبيب غير صالحة، أعد تسجيل الدخول' });
        }

        const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (!decoded?.doctorId || !decoded?.exp || decoded.exp < Date.now()) {
            return res.status(401).json({ success: false, message: 'انتهت جلسة الطبيب، أعد تسجيل الدخول' });
        }

        req.doctorId = Number(decoded.doctorId);
        next();
    } catch (err) {
        return res.status(401).json({ success: false, message: 'فشل التحقق من جلسة الطبيب' });
    }
}
app.post('/api/doctor/login', async (req, res) => {
    try {
        const cleanId = normalizeLoginCode(req.body?.id);
        const cleanMobile = normalizeLoginPhone(req.body?.mobile);
        const cleanPassword = normalizeLoginPassword(req.body?.password);

        const doctorId = parseInt(cleanId, 10);

        if (!Number.isInteger(doctorId) || !cleanMobile || !cleanPassword) {
            return res.status(400).json({
                success: false,
                message: 'يرجى إدخال كود الطبيب ورقم الموبايل وكلمة المرور'
            });
        }

        const result = await pool.query(
            'SELECT * FROM doctors WHERE id = $1 LIMIT 1',
            [doctorId]
        );

        if (result.rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: 'عذراً، كود الطبيب غير مسجل'
            });
        }

        const doc = result.rows[0];
        const dbMobile = normalizeLoginPhone(doc.mobile);
        const dbPersonalMobile = normalizeLoginPhone(doc.personal_mobile);
        const dbPassword = normalizeLoginPassword(doc.password);

        const mobileMatches = cleanMobile === dbMobile || (dbPersonalMobile && cleanMobile === dbPersonalMobile);
        const passwordMatches = cleanPassword === dbPassword;
        if (!mobileMatches || !passwordMatches) {
            return res.status(401).json({
                success: false,
                message: 'عذراً، رقم الموبايل أو كلمة المرور غير صحيحة'
            });
        }

        if (!doc.is_active) {
            return res.status(403).json({
                success: false,
                message: 'الحساب مسجل بالفعل ولكنه في انتظار تفعيل الإدارة'
            });
        }

        const { password: _, ...safeDoctor } = doc;
        const token = signDoctorToken(doc.id);

        return res.json({
            success: true,
            doctor: safeDoctor,
            token
        });
    } catch (err) {
        console.error('❌ خطأ في تسجيل دخول الطبيب:', err);
        return res.status(500).json({
            success: false,
            message: 'حدث خطأ في السيرفر أثناء تسجيل الدخول'
        });
    }
});

// ==========================================
// 🏥 ربط والتنقل بين فروع نفس الطبيب
// ==========================================
const mapDoctorBranchSummary = (doc) => ({
    id: doc.id,
    name: doc.name,
    specialty: doc.specialty || '',
    city: doc.city || '',
    area: doc.area || '',
    address: doc.address || '',
    mobile: doc.mobile || '',
    fee: doc.fee || ''
});

async function getAuthorizedDoctorBranches(doctorId) {
    const currentRes = await pool.query(
        'SELECT * FROM doctors WHERE id = $1 LIMIT 1',
        [Number(doctorId)]
    );

    if (currentRes.rows.length === 0) {
        return { current: null, branches: [] };
    }

    const current = currentRes.rows[0];
    const currentPersonal = normalizeLoginPhone(current.personal_mobile);
    const currentMobile = normalizeLoginPhone(current.mobile);
    const currentPassword = normalizeLoginPassword(current.password);

    const matchPhone =
        currentPersonal.length >= 10
            ? currentPersonal
            : currentMobile.length >= 10
            ? currentMobile
            : '';

    if (!matchPhone || !currentPassword) {
        return { current, branches: [current] };
    }

    const last10 = matchPhone.slice(-10);

    const candidatesRes = await pool.query(
        `SELECT * FROM doctors
         WHERE id = $1
            OR (
                is_active = TRUE
                AND RIGHT(REGEXP_REPLACE(COALESCE(personal_mobile, ''), '[^0-9]', '', 'g'), 10) = $2
            )
            OR (
                is_active = TRUE
                AND COALESCE(TRIM(personal_mobile), '') = ''
                AND RIGHT(REGEXP_REPLACE(COALESCE(mobile, ''), '[^0-9]', '', 'g'), 10) = $2
            )
         ORDER BY id ASC`,
        [current.id, last10]
    );

    const authorizedBranches = candidatesRes.rows.filter((doc) => {
        if (doc.id === current.id) return true;

        const docPersonal = normalizeLoginPhone(doc.personal_mobile);
        const docMobile = normalizeLoginPhone(doc.mobile);
        const docPassword = normalizeLoginPassword(doc.password);

        const phoneMatches = docPersonal
            ? docPersonal === matchPhone
            : docMobile === matchPhone;

        return phoneMatches && docPassword === currentPassword;
    });

    return { current, branches: authorizedBranches };
}

app.get('/api/doctor/branches', requireDoctor, async (req, res) => {
    try {
        const { branches } = await getAuthorizedDoctorBranches(req.doctorId);
        return res.json({
            success: true,
            branches: branches.map(mapDoctorBranchSummary)
        });
    } catch (err) {
        console.error('❌ خطأ في جلب فروع الطبيب:', err);
        return res.status(500).json({
            success: false,
            message: 'تعذر جلب فروع الطبيب حالياً'
        });
    }
});

app.post('/api/doctor/switch-branch', requireDoctor, async (req, res) => {
    try {
        const targetBranchId = Number(req.body?.branchId);
        if (!Number.isInteger(targetBranchId) || targetBranchId <= 0) {
            return res.status(400).json({
                success: false,
                message: 'كود الفرع غير صالح'
            });
        }

        const { branches } = await getAuthorizedDoctorBranches(req.doctorId);
        const targetBranch = branches.find((b) => Number(b.id) === targetBranchId);

        if (!targetBranch) {
            return res.status(403).json({
                success: false,
                message: 'غير مصرح بالانتقال إلى هذا الفرع'
            });
        }

        const { password: _, ...safeDoctor } = targetBranch;
        const newToken = signDoctorToken(targetBranch.id);

        return res.json({
            success: true,
            doctor: safeDoctor,
            token: newToken,
            branches: branches.map(mapDoctorBranchSummary)
        });
    } catch (err) {
        console.error('❌ خطأ في تبديل فرع الطبيب:', err);
        return res.status(500).json({
            success: false,
            message: 'تعذر الانتقال إلى الفرع حالياً'
        });
    }
});

// --- 2. قسم الأطباء (Doctors) ---

app.get('/doctors', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM doctors ORDER BY id DESC');
        const safeDoctors = result.rows.map(({ password, fcm_token, ...rest }) => rest);
        res.json(safeDoctors);
    } catch (err) {
        console.error("❌ خطأ في جلب الأطباء:", err);
        res.status(500).json({ error: "فشل جلب البيانات" });
    }
});

const sendTelegramAlert = async (doctorData) => {
    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;

    if (!token || !chatId) {
        console.warn('⚠️ إعدادات Telegram غير مكتملة');
        return;
    }

    const message = `
🔔 **تنبيه: طبيب جديد سجل الآن!** 🔔

👤 **الاسم:** د/ ${doctorData.name || 'غير معروف'}
🎓 **التخصص:** ${doctorData.specialty || 'غير محدد'}
📍 **المحافظة:** ${doctorData.city || 'غير محددة'}
📞 **الموبايل:** ${doctorData.personal_mobile || doctorData.mobile || 'غير متاح'}

يرجى مراجعة لوحة التحكم لتفعيل الحساب.
    `;

    try {
        await axios.post(
            `https://api.telegram.org/bot${token}/sendMessage`,
            {
                chat_id: chatId,
                text: message,
                parse_mode: 'Markdown'
            }
        );

        console.log('✅ تم إرسال تنبيه تسجيل الطبيب بنجاح');

    } catch (error) {
        console.error(
            '❌ فشل إرسال تنبيه Telegram:',
            error.response?.data || error.message
        );
    }
};

// 🔢 تحويل الأرقام العربية والفارسية إلى أرقام إنجليزية
const normalizeFee = (value) => {
    if (value === undefined || value === null) {
        return null;
    }

    let fee = String(value).trim();

    // تحويل الأرقام العربية ٠١٢٣٤٥٦٧٨٩
    fee = fee.replace(/[٠-٩]/g, (digit) => {
        return String(digit.charCodeAt(0) - 0x0660);
    });

    // تحويل الأرقام الفارسية ۰۱۲۳۴۵۶۷۸۹
    fee = fee.replace(/[۰-۹]/g, (digit) => {
        return String(digit.charCodeAt(0) - 0x06F0);
    });

    // إزالة المسافات
    fee = fee.replace(/\s+/g, '');

    // إزالة الفواصل العربية والإنجليزية
    fee = fee.replace(/[,،]/g, '');

    // لو الطبيب كتب جنيه / ج / EGP
    fee = fee.replace(/جنيه|ج|EGP/gi, '');

    fee = fee.trim();

    // لو القيمة أصبحت فارغة
    if (!fee) {
        return null;
    }

    // التأكد أن القيمة رقم صحيح أو عشري
    const numericFee = Number(fee);

    if (!Number.isFinite(numericFee)) {
        throw new Error(`سعر الكشف غير صالح: ${value}`);
    }

    return numericFee;
};

app.post('/register-doctor', upload.single('image'), async (req, res) => {
    try {
       const { 
    name,
    mobile,
    specialty,
    additional_specialty,
    fee,
    availability,
    address,
    personal_mobile,
    title,
    city,
    area,
    bio,
    password
} = req.body;
        const normalizedFee = normalizeFee(fee);
        
        let image_url = '';

        // 🌟 1. رفع الصورة مباشرة إلى Cloudinary باستخدام Buffer من الذاكرة
        if (req.file) {
            try {
                const uploadResult = await new Promise((resolve, reject) => {
                    const uploadStream = cloudinary.uploader.upload_stream(
                        {
                            folder: 'doctors',
                            transformation: [
                                { quality: 'auto', fetch_format: 'auto' } // ضغط ذكي وتحويل تلقائي لأفضل صيغة
                            ]
                        },
                        (error, result) => {
                            if (error) return reject(error);
                            resolve(result);
                        }
                    );
                    uploadStream.end(req.file.buffer);
                });

                image_url = uploadResult.secure_url;
                console.log("✅ تم رفع صورة الطبيب بنجاح على Cloudinary:", image_url);
            } catch (cloudErr) {
                console.error("❌ خطأ رفع الصورة على Cloudinary:", cloudErr.message);
                // لا نوقف عملية التسجيل إذا حدث خطأ بالصورة، يتم إكمال البيانات
            }
        }
        
        // 🌟 2. تخزين البيانات والرابط السحابي الجديد في قاعدة البيانات (PostgreSQL / Supabase)
        const query = `
            INSERT INTO doctors 
            (name, mobile, specialty, additional_specialty, fee, availability, address, personal_mobile, title, city, area, bio, password, image_url, is_active) 
            VALUES (        $1, $2, $3, $4, $5, $6, $7, $8,
        $9, $10, $11, $12, $13, $14, $15) 
            RETURNING *`;

       const cleanRegMobile = normalizeLoginPhone(mobile);
        const cleanRegPersonalMobile = normalizeLoginPhone(personal_mobile);
        const cleanRegPassword = normalizeLoginPassword(password) || '1234';

        // إرسال القيم الـ 14 بدقة
        const values = [
            String(name || '').trim(),                  // $1
            cleanRegMobile,                             // $2
            specialty,                                  // $3
            additional_specialty,                       // $4
            normalizedFee,                              // $5
            availability,                               // $6
            address,                                    // $7
            cleanRegPersonalMobile,                     // $8
            title,                                      // $9
            city,                                       // $10
            area,                                       // $11
            bio,                                        // $12
            cleanRegPassword,                           // $13
            image_url,                                  // $14 (رابط Cloudinary الآمن)
            false                                       // $15 (قيمة is_active الافتراضية في انتظار تفعيل الإدارة)
        ];

        const result = await pool.query(query, values);
        
        res.json({ 
            message: "تم إرسال الطلب بنجاح وفي انتظار تفعيل الإدارة", 
            doctor: result.rows[0] 
        });

        // 🌟 3. إرسال تنبيه تليجرام للإدارة
        await sendTelegramAlert(req.body);

    } catch (err) {
        console.error("❌ خطأ تسجيل دكتور:", err.message);
        res.status(500).json({ error: "فشل في تسجيل البيانات: " + err.message });
    }
});


// استقبال طلب الحجز من بروفايل د/ أيمن وإرسال رسالة Telegram فقط
app.post('/api/ayman-profile-booking', async (req, res) => {
    try {
        const { name, phone } = req.body;

        if (!name?.trim() || !phone?.trim()) {
            return res.status(400).json({
                success: false,
                message: 'الاسم ورقم الهاتف مطلوبان'
            });
        }

        const token = process.env.TELEGRAM_BOT_TOKEN;
        const chatId = process.env.TELEGRAM_CHAT_ID;

        if (!token || !chatId) {
            return res.status(500).json({
                success: false,
                message: 'إعدادات Telegram غير مكتملة'
            });
        }

        const message =
            `طلب حجز أونلاين جديد:\n` +
            `الاسم: ${name.trim()}\n` +
            `رقم الواتساب: ${phone.trim()}`;

        await axios.post(
            `https://api.telegram.org/bot${token}/sendMessage`,
            {
                chat_id: chatId,
                text: message
            }
        );

        return res.json({ success: true });

    } catch (error) {
        console.error(
            'فشل إرسال طلب حجز بروفايل أيمن إلى Telegram:',
            error.response?.data || error.message
        );

        return res.status(500).json({
            success: false,
            message: 'تعذر إرسال الطلب'
        });
    }
});


// استقبال طلب الحجز من صفحات السيرفيس وإرسال رسالة Telegram
app.post('/api/service-booking', async (req, res) => {
    try {
        const { name, phone, serviceTitle } = req.body;

        if (!name?.trim() || !phone?.trim() || !serviceTitle?.trim()) {
            return res.status(400).json({
                success: false,
                message: 'الاسم ورقم الهاتف واسم الخدمة مطلوبون'
            });
        }

        const token = process.env.TELEGRAM_BOT_TOKEN;
        const chatId = process.env.TELEGRAM_CHAT_ID;

        if (!token || !chatId) {
            return res.status(500).json({
                success: false,
                message: 'إعدادات Telegram غير مكتملة'
            });
        }

        const message =
            `طلب حجز موعد جديد من صفحة مقال (${serviceTitle.trim()}):\n` +
            `الاسم: ${name.trim()}\n` +
            `الموبايل/واتساب: ${phone.trim()}`;

        await axios.post(
            `https://api.telegram.org/bot${token}/sendMessage`,
            {
                chat_id: chatId,
                text: message
            }
        );

        return res.json({ success: true });

    } catch (error) {
        console.error(
            'فشل إرسال طلب حجز السيرفيس إلى Telegram:',
            error.response?.data || error.message
        );

        return res.status(500).json({
            success: false,
            message: 'تعذر إرسال الطلب'
        });
    }
});


// --- تحديث بيانات الطبيب مع الحفاظ على البيانات القديمة ---
app.put('/api/update-doctor/:id', upload.single('image'), async (req, res) => {
    const { id } = req.params;

    try {

        // =========================================================
        // 1. استخراج البيانات المرسلة
        // =========================================================
       const {
    name,
    specialty,
    additional_specialty,
    fee,
    availability,
    address,
    title,
    mobile,
    personal_mobile,
    city,
    area,
    bio,
    password
} = req.body;


        // =========================================================
        // 2. دالة لتحويل الحقول الفارغة إلى null
        //    حتى لا تمسح البيانات القديمة
        // =========================================================
        const VALID_CITIES = new Set([
    'القاهرة', 'الجيزة', 'الإسكندرية', 'القليوبية', 'الشرقية', 'الدقهلية',
    'الغربية', 'المنوفية', 'البحيرة', 'كفر الشيخ', 'الفيوم', 'بني سويف',
    'المنيا', 'أسيوط', 'سوهاج', 'قنا', 'الأقصر', 'أسوان',
    'البحر الأحمر', 'جنوب سيناء', 'شمال سيناء', 'مطروح', 'الوادي الجديد',
    'بورسعيد', 'الإسماعيلية', 'السويس', 'دمياط'
]);

const keepOldValue = (value) => {
    if (value === undefined || value === null) return null;
    const trimmed = String(value).trim();
    if (!trimmed || trimmed === 'undefined' || trimmed === 'null' || trimmed === 'الكل') {
        return null;
    }
    return trimmed;
};

const keepOldValidCity = (value) => {
    const clean = keepOldValue(value);
    if (!clean) return null;
    // لا تستبدل المحافظة القديمة إلا إذا كانت القيمة المرسلة محافظة حقيقية وليست عنواناً
    return VALID_CITIES.has(clean) ? clean : null;
};


        // =========================================================
        // 3. توحيد سعر الكشف
        //    يقبل 500 أو ٥٠٠ أو 1,000 أو ١٬٠٠٠
        // =========================================================
        let normalizedFee = null;

        if (
            fee !== undefined &&
            fee !== null &&
            String(fee).trim() !== ''
        ) {
            normalizedFee = String(fee).trim();

            // الأرقام العربية ٠١٢٣٤٥٦٧٨٩
            normalizedFee = normalizedFee.replace(/[٠-٩]/g, (digit) => {
                return String(digit.charCodeAt(0) - 0x0660);
            });

            // الأرقام الفارسية ۰۱۲۳۴۵۶۷۸۹
            normalizedFee = normalizedFee.replace(/[۰-۹]/g, (digit) => {
                return String(digit.charCodeAt(0) - 0x06F0);
            });

            // إزالة المسافات
            normalizedFee = normalizedFee.replace(/\s+/g, '');

            // إزالة الفواصل العربية والإنجليزية
            normalizedFee = normalizedFee.replace(/[,،٬]/g, '');

            // إزالة العملة إذا كتبها الطبيب
            normalizedFee = normalizedFee.replace(/جنيه|ج|EGP/gi, '');

            normalizedFee = normalizedFee.trim();

            const numericFee = Number(normalizedFee);

            if (!Number.isFinite(numericFee)) {
                return res.status(400).json({
                    error: `سعر الكشف غير صالح: ${fee}`
                });
            }

            normalizedFee = numericFee;
        }


        // =========================================================
        // 4. الصورة
        // =========================================================
        // لا نغير الصورة إذا لم يتم رفع صورة جديدة
        let newImageUrl = null;

        if (req.file) {

            try {

                const uploadResult = await new Promise((resolve, reject) => {

                    const uploadStream = cloudinary.uploader.upload_stream(
                        {
                            folder: 'doctors',
                            transformation: [
                                {
                                    quality: 'auto',
                                    fetch_format: 'auto'
                                }
                            ]
                        },

                        (error, result) => {
                            if (error) return reject(error);
                            resolve(result);
                        }
                    );

                    uploadStream.end(req.file.buffer);
                });

                newImageUrl = uploadResult.secure_url;

                console.log(
                    "✅ تم تحديث ورفع صورة الطبيب على Cloudinary:",
                    newImageUrl
                );

            } catch (cloudErr) {

                console.error(
                    "❌ خطأ أثناء رفع الصورة الجديدة:",
                    cloudErr.message
                );

                // لا نفشل التحديث كله بسبب الصورة
                newImageUrl = null;
            }
        }


        // =========================================================
        // 5. تحديث البيانات
        //
        // COALESCE تعني:
        // إذا أرسل الطبيب قيمة جديدة استخدمها
        // وإذا لم يرسل قيمة احتفظ بالقيمة القديمة
        // =========================================================
const query = `
    UPDATE doctors
    SET
        name = COALESCE($1, name),
        specialty = COALESCE($2, specialty),
        fee = COALESCE($3, fee),
        mobile = COALESCE($4, mobile),
        availability = COALESCE($5, availability),
        address = COALESCE($6, address),
        personal_mobile = COALESCE($7, personal_mobile),
        title = COALESCE($8, title),
        city = COALESCE($9, city),
        area = COALESCE($10, area),
        image_url = COALESCE($11, image_url),
        bio = COALESCE($12, bio),
        password = COALESCE($13, password),

        additional_specialty = CASE
            WHEN $14 = TRUE THEN NULLIF($15, '')
            ELSE additional_specialty
        END

    WHERE id = $16

    RETURNING *
`;

const values = [
    keepOldValue(name),                         // $1
    keepOldValue(specialty),                    // $2
    normalizedFee,                              // $3
    keepOldValue(mobile) ? normalizeLoginPhone(mobile) : null,                       // $4
    keepOldValue(availability),                 // $5
    keepOldValue(address),                      // $6
    keepOldValue(personal_mobile) ? normalizeLoginPhone(personal_mobile) : null,     // $7
    keepOldValue(title),                        // $8
    keepOldValidCity(city),                         // $9
    keepOldValue(area),                         // $10
    newImageUrl,                                // $11
    keepOldValue(bio),                          // $12
    keepOldValue(password) ? normalizeLoginPassword(password) : null,                // $13

    additional_specialty !== undefined,         // $14
    additional_specialty === undefined
        ? null
        : String(additional_specialty).trim(),  // $15

    id                                          // $16
];


        // =========================================================
        // 7. تنفيذ التحديث
        // =========================================================

        const result = await pool.query(query, values);


        // الطبيب غير موجود
        if (result.rows.length === 0) {

            return res.status(404).json({
                error: "الطبيب غير موجود"
            });

        }


        // =========================================================
        // 8. الرد
        // =========================================================

        res.json({
            success: true,
            message: "✅ تم تحديث البيانات بنجاح",
            doctor: result.rows[0]
        });


    } catch (err) {

        console.error(
            "❌ خطأ في تحديث بيانات الطبيب:",
            err
        );

        res.status(500).json({
            error: "فشل تحديث البيانات: " + err.message
        });

    }
});

app.delete('/delete-doctor/:id', requireAdmin, async (req, res) => {
    try {
        await pool.query('DELETE FROM doctors WHERE id = $1', [req.params.id]);
        res.json({ message: "تم الحذف بنجاح" });
    } catch (err) {
        res.status(500).json({ error: "فشل الحذف" });
    }
});

app.put('/toggle-doctor/:id', requireAdmin, async (req, res) => {
    try {
        const { status } = req.body;
        await pool.query('UPDATE doctors SET is_active = $1 WHERE id = $2', [status, req.params.id]);
        res.json({ message: "تم تحديث الحالة بنجاح" });
    } catch (err) {
        res.status(500).json({ error: "فشل تحديث الحالة" });
    }
});

app.put('/toggle-doctor-suspend/:id', requireAdmin, async (req, res) => {
    try {
        const isSuspended = Boolean(req.body?.suspended);
        await pool.query('UPDATE doctors SET is_suspended = $1 WHERE id = $2', [isSuspended, req.params.id]);
        cachedSitemapDoctors = null;
        cachedSitemapDoctorsAt = 0;
        res.json({ message: isSuspended ? "تم تعليق الحجز للطبيب بنجاح" : "تم إلغاء تعليق الطبيب بنجاح", is_suspended: isSuspended });
    } catch (err) {
        res.status(500).json({ error: "فشل تحديث حالة التعليق" });
    }
});

// ميزة تحديث ترتيب الطبيب من صفحة الإدارة
app.put('/update-doctor-order/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { sort_order } = req.body;

  const { data, error } = await supabase
    .from('doctors')
    .update({ sort_order: parseInt(sort_order) })
    .eq('id', id);

  if (error) {
    return res.status(400).json({ error: error.message });
  }
  res.json({ message: "تم تحديث الترتيب بنجاح" });
});

// API لتغيير حالة "التميز" من لوحة الإدارة
app.put('/update-doctor-featured/:id', requireAdmin, async (req, res) => {
  const { id } = req.params;
  const { featured } = req.body; 

  const { data, error } = await supabase
    .from('doctors')
    .update({ featured: featured }) 
    .eq('id', id);

  if (error) return res.status(400).json({ error: error.message });
  res.json({ message: "تم تحديث التميز" });
});

app.put('/update-appointment-status/:id', requireAdmin, async (req, res) => {
    const { id } = req.params;
    const { status } = req.body; 
    try {
        await pool.query(
            'UPDATE appointments SET status = $1 WHERE id = $2',
            [status, id]
        );
        res.json({ message: "تم تحديث حالة الحجز بنجاح" });
    } catch (err) {
        console.error(err.message);
        res.status(500).json({ error: "فشل تحديث حالة الحجز" });
    }
});
app.get('/test-version', (req, res) => {
    res.send("النسخة الجديدة تعمل بتاريخ اليوم!");
});
// --- مسار جديد للحجز المباشر بواسطة ID الدكتور ---
// 1. هنا بنستقبل الرقم من المتصفح وبنسميه id (اسم مؤقت)
app.get('/doctor-direct/:id', async (req, res) => {
    const doctorId = parseInt(req.params.id);

    // التحقق من أن المدخل رقم صحيح قبل استهلاك قاعدة البيانات
    if (isNaN(doctorId)) {
        return res.status(400).json({ error: "رقم الدكتور غير صحيح" });
    }

    try {
        const { data, error } = await supabase
            .from('doctors')
            .select('*')
            .eq('id', doctorId)
            .single();

        if (error || !data) {
            return res.status(404).json({ error: "الدكتور غير موجود" });
        }

        res.json(data);
    } catch (err) {
        console.error("❌ خطأ داخلي:", err);
        res.status(500).json({ error: "Internal Server Error" });
    }
});

// =========================================================================
// 🌟 دوال توليد الروابط وحقن كروت فيسبوك وواتساب (Social Meta & SEO)
// =========================================================================

// دالة توليد مسار الـ SEO العربي الكامل للطبيب
function getDoctorSeoPath(doctor, fallbackId) {
    const docId = doctor?.id || fallbackId;

    if (!docId) return '/search';

    const titlePart = doctor?.title ? `${doctor.title} ` : '';

    const rawText =
        `دكتور ${doctor?.name || ''} ${titlePart}${doctor?.specialty || ''}`.trim();

    const cleanSlug = rawText
        .replace(/[\/\#\?\&\\\:\*\"\'\<\>\|\(\)\,\.]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');

    return cleanSlug
        ? `/dr/${docId}-${encodeURIComponent(cleanSlug)}`
        : `/dr/${docId}`;
}

// 🌟 حقن بيانات SEO و Open Graph و Twitter لكل طبيب في HTML الأولي
function injectDoctorMetaTags(html, doctor, reqId, customSeoPath = null) {
  const doctorName = doctor.name || 'طبيب معتمد';
  const specialty = doctor.specialty || 'استشاري متخصص';
  const titlePrefix = doctor.title ? `${doctor.title} ` : 'طبيب استشاري ';
  const city = doctor.city || '';
  const area = doctor.area || '';
  const locationText = [area, city].filter(Boolean).join(' – ') || 'مصر';

  const fallbackImage =
    'https://images.unsplash.com/photo-1622253692010-333f2da6031d?w=1200&h=630&auto=format&fit=crop&q=80';

  let doctorPhoto = doctor.image_url || fallbackImage;

  // ضمان أن رابط الصورة مطلق
  try {
    doctorPhoto = new URL(doctorPhoto, 'https://www.doctoreg.online').href;
  } catch (e) {
    doctorPhoto = fallbackImage;
  }

  const seoPath = customSeoPath || getDoctorSeoPath(doctor, reqId);
  const canonicalUrl = new URL(
    seoPath,
    'https://www.doctoreg.online'
  ).href;

  const ogTitle = `دكتور ${doctorName} | ${titlePrefix}${specialty}`;
  const ogDescription =
    `📍 العيادة: ${locationText} | 📅 احجز موعدك الآن مباشرة عبر صفحة الطبيب الرسمية وتعرف على المواعيد المتاحة.`;

  // حماية محتوى الوسوم من كسر HTML
  const escapeHtml = (value) =>
    String(value).replace(/[&<>"']/g, (char) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;'
    }[char]));

  const safeTitle = escapeHtml(ogTitle);
  const safeDescription = escapeHtml(ogDescription);
  const safeImage = escapeHtml(doctorPhoto);
  const safeUrl = escapeHtml(canonicalUrl);

  let updatedHtml = html;

  // تحديث عنوان الصفحة
updatedHtml = updatedHtml.replace(
  /<title\b[^>]*>[\s\S]*?<\/title>/i,
  `<title>${safeTitle} | دكتور EG</title>`
);

  // إزالة الوسوم القديمة حتى لا تتكرر

  // إزالة وسوم Open Graph القديمة
  updatedHtml = updatedHtml.replace(
    /<meta\b(?=[^>]*\bproperty=["']og:)[^>]*>\s*/gi,
    ''
  );

  // إزالة وسوم Twitter القديمة
// إزالة جميع وسوم Twitter القديمة سواء كانت name أو property
updatedHtml = updatedHtml.replace(
  /<meta\b(?=[^>]*\b(?:name|property)=["']twitter:)[^>]*>\s*/gi,
  ''
);

  // إزالة وصف الصفحة القديم
  updatedHtml = updatedHtml.replace(
    /<meta\b(?=[^>]*\bname=["']description["'])[^>]*>\s*/gi,
    ''
  );

  // إزالة canonical القديم
  updatedHtml = updatedHtml.replace(
    /<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>\s*/gi,
    ''
  );


// ⭐ بناء Physician Schema + التقييمات لظهور النجوم والسعر في جوجل
  const physicianSchema = {
    "@context": "https://schema.org",
    "@type": "Physician",
    "name": `دكتور ${doctorName}`,
    "url": canonicalUrl,
    "image": doctorPhoto,
    "medicalSpecialty": specialty,
    "description": ogDescription,
    ...(doctor.fee ? { "priceRange": `${doctor.fee} EGP` } : {}),
    ...(doctor.mobile ? { "telephone": String(doctor.mobile) } : {}),
    "address": {
      "@type": "PostalAddress",
      "streetAddress": doctor.address || locationText,
      "addressLocality": area || city || "مصر",
      "addressRegion": city || "مصر",
      "addressCountry": "EG"
    }
  };

  if (Number(doctor.rating_count) > 0 && Number(doctor.rating) > 0) {
    physicianSchema.aggregateRating = {
      "@type": "AggregateRating",
      "ratingValue": Number(doctor.rating),
      "reviewCount": Number(doctor.rating_count),
      "bestRating": 5,
      "worstRating": 1
    };
  }

  const safePhysicianJson = JSON.stringify(physicianSchema).replace(/</g, '\\u003c');

  // بيانات الطبيب الخاصة بالمشاركة ومحركات البحث
  const metaTags = `
    <link rel="canonical" href="${safeUrl}" />
    <meta name="description" content="${safeDescription}" />

    <meta property="og:title" content="${safeTitle}" />
    <meta property="og:description" content="${safeDescription}" />
    <meta property="og:image" content="${safeImage}" />
    <meta property="og:image:secure_url" content="${safeImage}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="${safeTitle}" />
    <meta property="og:url" content="${safeUrl}" />
    <meta property="og:type" content="profile" />
    <meta property="og:site_name" content="دكتور EG" />

    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${safeTitle}" />
    <meta name="twitter:url" content="${safeUrl}" />
    <meta name="twitter:description" content="${safeDescription}" />
    <meta name="twitter:image" content="${safeImage}" />

    <script type="application/ld+json">${safePhysicianJson}</script>
  `;

const publicInitialDoctor = {
    id: doctor.id,
    name: doctor.name,
    title: doctor.title,
    specialty: doctor.specialty,
    additional_specialty: doctor.additional_specialty,
    city: doctor.city,
    area: doctor.area,
    address: doctor.address,
    fee: doctor.fee,
    mobile: doctor.mobile,
    availability: doctor.availability,
    bio: doctor.bio,
    image_url: doctor.image_url,
    rating: doctor.rating,
    rating_count: doctor.rating_count,
    is_suspended: doctor.is_suspended,
    featured: doctor.featured
  };
  const safeInitialDoctorJson = JSON.stringify(publicInitialDoctor).replace(/</g, '\\u003c');

// حقن ملخص الطبيب داخل root لقرأته فوراً من محركات البحث ثم يستبدله React تلقائياً
  const doctorSsrSnapshot = `
<div id="root">
  <main dir="rtl" lang="ar" style="max-width:960px;margin:0 auto;padding:24px;font-family:Arial,sans-serif;line-height:1.8;">
    <nav style="margin-bottom:10px;font-size:14px;">
      <a href="/">الرئيسية</a> / <a href="/doctors/${encodeURIComponent(slugifyArabic(specialty))}">أطباء ${escapeHtml(specialty)}</a>${city ? ` / <a href="/doctors/${encodeURIComponent(slugifyArabic(specialty))}/${encodeURIComponent(slugifyArabic(city))}">${escapeHtml(city)}</a>` : ''}
    </nav>
    <h1>دكتور ${escapeHtml(doctorName)}</h1>
    <p>${escapeHtml(titlePrefix)}${escapeHtml(specialty)} في ${escapeHtml(locationText)}</p>
    <p>${safeDescription}</p>
    ${doctor.bio ? `<section><h2>نبذة عن دكتور ${escapeHtml(doctorName)}</h2><p>${escapeHtml(doctor.bio)}</p></section>` : ''}
    ${doctor.address ? `<p>العنوان: ${escapeHtml(doctor.address)}</p>` : ''}
    ${doctor.availability ? `<p>مواعيد العمل: ${escapeHtml(doctor.availability)}</p>` : ''}
    ${doctor.fee ? `<p>سعر الكشف: ${escapeHtml(doctor.fee)} ج.م</p>` : ''}
  </main>
</div>`;

  updatedHtml = updatedHtml.replace(
    /<div\s+id=["']root["']\s*>\s*<\/div>/i,
    doctorSsrSnapshot
  );

  // إدراج البيانات داخل head قبل إغلاقه
  return updatedHtml.replace(
    /<\/head>/i,
    `${metaTags}\n    <script>window.__INITIAL_DOCTOR__ = ${safeInitialDoctorJson};</script>\n</head>`
  );
}


// 🌟 1. مسار الرابط فائق الاختصار للتعليقات
// // =========================================================================
// 🌟 1. مسار الروابط المختصرة للتعليقات والسوشيال ميديا (شامل د. أيمن عجيب + جميع الأطباء)
// =========================================================================
app.get(['/d/:slugOrId', '/ayman', '/d/ayman'], async (req, res, next) => {
  const rawParam = req.params.slugOrId || 'ayman';
  const id = String(rawParam).split('-')[0] || rawParam;

  const userAgent = (req.headers['user-agent'] || '').toLowerCase();
  const isCrawler = /facebookexternalhit|facebot|twitterbot|whatsapp|telegrambot|linkedinbot|slackbot|discordbot/i.test(userAgent);

  // -------------------------------------------------------------------------
  // 🌟 أ) إذا كان المطلوب هو البروفايل الشخصي لدكتور أيمن عجيب (/d/ayman أو /ayman)
  // -------------------------------------------------------------------------
  if (id.toLowerCase() === 'ayman' || req.path.toLowerCase().includes('ayman')) {
    const doctorName = "أيمن عجيب";
    const titlePrefix = "استشاري ";
    const specialty = "المخ والأعصاب والعمود الفقري";
    // رابط صورتك المعتمدة للكارت (نفس الصورة التي ظهرت بنجاح في فرع أكتوبر)
   // 🌟 جلب صورتك الشخصية الحقيقية من الطبيب رقم 40 في قاعدة البيانات
    let doctorPhoto = '';
    try {
      const aymanDb = await pool.query('SELECT image_url FROM doctors WHERE id = 40 LIMIT 1');
      if (aymanDb.rows && aymanDb.rows[0]?.image_url) {
        doctorPhoto = aymanDb.rows[0].image_url;
      }
    } catch (e) {
      console.warn("Could not fetch ayman photo from DB:", e.message);
    }

    if (!doctorPhoto) {
      const { data } = await supabase.from('doctors').select('image_url').eq('id', 40).maybeSingle();
      if (data?.image_url) doctorPhoto = data.image_url;
    } const fullSeoUrl = `https://www.doctoreg.online/dr/${encodeURIComponent("دكتور-ايمن-عجيب-استشاري-مخ-وأعصاب-وعمود-فقري")}`;

    const ogTitle = `دكتور ${doctorName} | ${titlePrefix}${specialty}`;
    const ogDescription = `📍 عيادات د. أيمن عجيب لجراحة المخ والأعصاب والعمود الفقري (فرع 6 أكتوبر - فرع شبرا). احجز موعدك أو أرسل استشارتك الطبية مباشرة.`;

    // إذا كان الطالب زاحف سوشيال ميديا (فيسبوك / واتساب):
    if (isCrawler) {
      const crawlerHtml = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <title>${ogTitle}</title>
  <meta name="description" content="${ogDescription}" />
  <meta property="og:title" content="${ogTitle}" />
  <meta property="og:description" content="${ogDescription}" />
  <meta property="og:image" content="${doctorPhoto}" />
  <meta property="og:image:secure_url" content="${doctorPhoto}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="https://www.doctoreg.online/d/ayman" />
  <meta property="og:type" content="profile" />
  <meta property="og:site_name" content="دكتور EG" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${ogTitle}" />
  <meta name="twitter:description" content="${ogDescription}" />
  <meta name="twitter:image" content="${doctorPhoto}" />
</head>
<body>
  <h1>${ogTitle}</h1>
  <p>${ogDescription}</p>
</body>
</html>`;

      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(crawlerHtml);
    }

    // إذا كان زائراً حقيقياً في المتصفح: تحويل 301 إلى الرابط العربي الكامل للـ SEO
    return res.redirect(301, fullSeoUrl);
  }

  // -------------------------------------------------------------------------
  // 🌟 ب) إذا كان المطلوب أي طبيب آخر عبر الـ ID الرقمي (/d/40, /d/1258...)
  // -------------------------------------------------------------------------
  try {
    let docData = null;
    try {
      const dbRes = await pool.query('SELECT * FROM doctors WHERE id = $1 LIMIT 1', [parseInt(id) || id]);
      if (dbRes.rows && dbRes.rows.length > 0) docData = dbRes.rows[0];
    } catch (e) {
      console.warn("DB query warning in /d/:", e.message);
    }

    if (!docData) {
      const { data } = await supabase.from('doctors').select('*').eq('id', parseInt(id) || id).maybeSingle();
      if (data) docData = data;
    }

    if (!docData) {
      docData = { id, name: 'طبيب معتمد' };
    }

    const doctorName = docData.name || 'طبيب معتمد';
    const specialty = docData.specialty || 'استشاري متخصص';
    const titlePrefix = docData.title ? `${docData.title} ` : 'طبيب استشاري ';
    const city = docData.city || '';
    const area = docData.area || '';
    const locationText = [area, city].filter(Boolean).join(' – ') || 'مصر';
    const doctorPhoto = docData.image_url || 'https://images.unsplash.com/photo-1622253692010-333f2da6031d?w=1200&h=630&auto=format&fit=crop&q=80';

    // إذا كان زاحف فيسبوك أو واتساب: إرسال الكارت بدون سعر الكشف
    if (isCrawler) {
      const ogTitle = `دكتور. ${doctorName} | ${titlePrefix}${specialty}`;
      const ogDescription = `📍 العيادة: ${locationText} | 📅 احجز موعدك الآن مباشرة عبر صفحة الطبيب الرسمية وتعرف على المواعيد المتاحة.`;

      const crawlerHtml = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <title>${ogTitle}</title>
  <meta name="description" content="${ogDescription}" />
  <meta property="og:title" content="${ogTitle}" />
  <meta property="og:description" content="${ogDescription}" />
  <meta property="og:image" content="${doctorPhoto}" />
  <meta property="og:image:secure_url" content="${doctorPhoto}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="https://www.doctoreg.online/d/${id}" />
  <meta property="og:type" content="profile" />
  <meta property="og:site_name" content="دكتور EG" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${ogTitle}" />
  <meta name="twitter:description" content="${ogDescription}" />
  <meta name="twitter:image" content="${doctorPhoto}" />
</head>
<body>
  <h1>${ogTitle}</h1>
  <p>${ogDescription}</p>
</body>
</html>`;

      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(crawlerHtml);
    }

    // إذا كان زائراً حقيقياً في المتصفح: تحويل 301 إلى رابط الـ SEO العربي الكامل
    const seoPath = getDoctorSeoPath(docData, id);
    return res.redirect(301, seoPath);

  } catch (err) {
    console.error('Error in /d/ route:', err);
    res.redirect(301, 'https://www.doctoreg.online/');
  }
});

// ======================================================
// SEO HTML لصفحات دليل الأطباء (SSR Snapshot + Rich Schemas)
// /doctors/:specialty/:city?/:area?
// ======================================================

let cachedFrontendShellHtml = null;
let cachedFrontendShellAt = 0;
const FRONTEND_SHELL_TTL_MS = 15 * 60 * 1000; // كاش لقالب Vercel لمدة 15 دقيقة لتسريع الزحف

const getFrontendShellHtml = async () => {
    const now = Date.now();
    if (cachedFrontendShellHtml && (now - cachedFrontendShellAt) < FRONTEND_SHELL_TTL_MS) {
        return cachedFrontendShellHtml;
    }

    const frontendResponse = await axios.get(
        'https://www.doctoreg.online/',
        { timeout: 15000 }
    );

    cachedFrontendShellHtml = frontendResponse.data;
    cachedFrontendShellAt = Date.now();
    return cachedFrontendShellHtml;
};

app.get(/^\/doctors\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?\/?$/, async (req, res) => {
    try {
        const specialtySlug = decodeURIComponent(req.params[0] || '');
        const citySlug = decodeURIComponent(req.params[1] || '');
        const areaSlug = decodeURIComponent(req.params[2] || '');

        // جلب الأطباء النشطين من الكاش
        const doctors = await getActiveDoctorsForSitemap();

        // مطابقة التخصص الأساسي أو الإضافي مع الرابط
        const getMatchedSpecialty = (doctor) => {
            const specialties = [
                doctor.specialty,
                doctor.additional_specialty
            ].filter(Boolean);

            return specialties.find(s =>
                slugifyArabic(s) === specialtySlug
            ) || '';
        };

        const matchingDoctors = doctors
            .filter(doctor => {
                const specialtyMatch = Boolean(getMatchedSpecialty(doctor));
                const cityMatch = !citySlug || slugifyArabic(doctor.city) === citySlug;
                const areaMatch = !areaSlug || slugifyArabic(doctor.area) === areaSlug;
                return specialtyMatch && cityMatch && areaMatch;
            })
            .sort((a, b) => {
                const orderA = a.sort_order ?? 999;
                const orderB = b.sort_order ?? 999;
                if (orderA !== orderB) return orderA - orderB;

                const featDiff = (b.featured ? 1 : 0) - (a.featured ? 1 : 0);
                if (featDiff !== 0) return featDiff;

                return (Number(b.rating) || 0) - (Number(a.rating) || 0);
            });

        if (matchingDoctors.length === 0) {
            return res.status(404).send('Page not found');
        }

        const specialty = getMatchedSpecialty(matchingDoctors[0]);
        const city = citySlug ? matchingDoctors[0].city : '';
        const area = areaSlug ? matchingDoctors[0].area : '';
        const docCount = matchingDoctors.length;

        const validFees = matchingDoctors
            .map(d => Number(d.fee))
            .filter(f => Number.isFinite(f) && f > 0);
        const minFee = validFees.length > 0 ? Math.min(...validFees) : null;
        const minFeePhrase = minFee ? ` (الكشف يبدأ من ${minFee} ج.م)` : '';

        const locationLabel = area
            ? `${area}، ${city}`
            : city
                ? city
                : 'مصر';

        let pageTitle;
        let pageDesc;
        let h1Title;

        if (area) {
            h1Title = `أفضل ${docCount} دكتور ${specialty} في ${area}، ${city}`;
            pageTitle = `${h1Title} - احجز أونلاين | دكتور EG`;
            pageDesc = `احجز الآن مع أفضل ${docCount} دكتور ${specialty} في ${area} (${city})${minFeePhrase}. قارن عناوين العيادات وتقييمات المرضى والمواعيد المتاحة واحجز مجاناً عبر دكتور EG.`;
        } else if (city) {
            h1Title = `أفضل ${docCount} دكتور ${specialty} في ${city}`;
            pageTitle = `${h1Title} - احجز أونلاين | دكتور EG`;
            pageDesc = `دليل أفضل ${docCount} دكتور ${specialty} في ${city}${minFeePhrase}. اطلع على بيانات العيادات وأسعار الكشف والتقييمات واحجز موعدك أونلاين مجاناً عبر دكتور EG.`;
        } else {
            h1Title = `أفضل ${docCount} دكتور ${specialty} في مصر`;
            pageTitle = `${h1Title} - دليل وحجز أونلاين | دكتور EG`;
            pageDesc = `ابحث واحجز مع أفضل ${docCount} دكتور ${specialty} في مصر${minFeePhrase}. تصفح العيادات في القاهرة والجيزة والإسكندرية وجميع المحافظات واحجز فوراً عبر دكتور EG.`;
        }

        let canonicalPath = `/doctors/${encodeURIComponent(slugifyArabic(specialty))}`;
        if (city) canonicalPath += `/${encodeURIComponent(slugifyArabic(city))}`;
        if (area) canonicalPath += `/${encodeURIComponent(slugifyArabic(area))}`;
        const canonicalUrl = `https://www.doctoreg.online${canonicalPath}`;

        let html = await getFrontendShellHtml();

        const escapeHtml = value => String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');

        const safeJsonLd = obj => JSON.stringify(obj).replace(/</g, '\\u003c');

        // 1. Breadcrumb Schema
        const breadcrumbItems = [
            { "@type": "ListItem", "position": 1, "name": "الرئيسية", "item": "https://www.doctoreg.online/" },
            { "@type": "ListItem", "position": 2, "name": "دليل الأطباء", "item": "https://www.doctoreg.online/search" },
            { "@type": "ListItem", "position": 3, "name": `أطباء ${specialty}`, "item": `https://www.doctoreg.online/doctors/${encodeURIComponent(slugifyArabic(specialty))}` }
        ];

        if (city) {
            breadcrumbItems.push({
                "@type": "ListItem",
                "position": 4,
                "name": `${specialty} في ${city}`,
                "item": `https://www.doctoreg.online/doctors/${encodeURIComponent(slugifyArabic(specialty))}/${encodeURIComponent(slugifyArabic(city))}`
            });
        }

        if (area) {
            breadcrumbItems.push({
                "@type": "ListItem",
                "position": 5,
                "name": `${specialty} في ${area}`,
                "item": canonicalUrl
            });
        }

        const breadcrumbSchema = {
            "@context": "https://schema.org",
            "@type": "BreadcrumbList",
            "itemListElement": breadcrumbItems
        };

        // 2. ItemList Schema لأول 20 طبيباً
        const topDoctors = matchingDoctors.slice(0, 20);
        const itemListSchema = {
            "@context": "https://schema.org",
            "@type": "ItemList",
            "name": h1Title,
            "numberOfItems": docCount,
            "itemListElement": topDoctors.map((doc, idx) => {
                const docUrl = `https://www.doctoreg.online/dr/${generateDoctorSlug(doc)}`;
                const docSchema = {
                    "@type": "Physician",
                    "name": `دكتور ${doc.name || ''}`.trim(),
                    "url": docUrl,
                    "medicalSpecialty": specialty,
                    ...(doc.fee ? { "priceRange": `${doc.fee} EGP` } : {}),
                    "address": {
                        "@type": "PostalAddress",
                        "streetAddress": doc.address || [doc.area, doc.city].filter(Boolean).join(' - ') || 'مصر',
                        "addressLocality": doc.area || doc.city || 'مصر',
                        "addressRegion": doc.city || 'مصر',
                        "addressCountry": "EG"
                    }
                };

                if (Number(doc.rating_count) > 0 && Number(doc.rating) > 0) {
                    docSchema.aggregateRating = {
                        "@type": "AggregateRating",
                        "ratingValue": Number(doc.rating),
                        "reviewCount": Number(doc.rating_count),
                        "bestRating": 5,
                        "worstRating": 1
                    };
                }

                return {
                    "@type": "ListItem",
                    "position": idx + 1,
                    "item": docSchema
                };
            })
        };

        // 3. FAQPage Schema (مطابقة للنص الظاهر في الـ SSR Snapshot)
        const faqItems = [
            {
                q: `كم يبلغ عدد أطباء ${specialty} المتاحين في ${locationLabel} على دكتور EG؟`,
                a: `يتوفر حالياً ${docCount} طبيب متخصص في ${specialty} في ${locationLabel} يمكنك الاختيار من بينهم وحجز موعدك أونلاين فوراً.`
            },
            {
                q: `كم سعر كشف دكتور ${specialty} في ${locationLabel}؟`,
                a: minFee
                    ? `تبدأ أسعار الكشف لدى أطباء ${specialty} في ${locationLabel} من ${minFee} ج.م، ويمكنك مقارنة سعر الكشف لكل طبيب قبل تأكيد الحجز.`
                    : `تختلف أسعار الكشف حسب الدرجة العلمية للطبيب وموقع العيادة في ${locationLabel}، ويمكنك الاطلاع على السعر المحدد داخل بطاقة كل طبيب.`
            },
            {
                q: `كيف أحجز موعداً مع أفضل دكتور ${specialty} في ${locationLabel}؟`,
                a: `اختر الطبيب المناسب من القائمة أدناه ثم اضغط على صفحته، حدد اليوم والساعة المتاحة، وأدخل اسمك ورقم هاتفك لتأكيد الحجز مجاناً والدفع في العيادة.`
            }
        ];

        const faqSchema = {
            "@context": "https://schema.org",
            "@type": "FAQPage",
            "mainEntity": faqItems.map(item => ({
                "@type": "Question",
                "name": item.q,
                "acceptedAnswer": {
                    "@type": "Answer",
                    "text": item.a
                }
            }))
        };

        // تنظيف الوسوم القديمة
        html = html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${escapeHtml(pageTitle)}</title>`);
        html = html.replace(/<meta\s+name=["']description["'][^>]*>/gi, '');
        html = html.replace(/<link\s+rel=["']canonical["'][^>]*>/gi, '');
        html = html.replace(/<meta\s+property=["']og:(title|description|url|image|type|site_name|locale)["'][^>]*>/gi, '');
        html = html.replace(/<meta\s+(?:name|property)=["']twitter:(card|url|title|description|image)["'][^>]*>/gi, '');

        const seoTags = `
    <meta name="description" content="${escapeHtml(pageDesc)}" />
    <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />

    <!-- Open Graph -->
    <meta property="og:type" content="website" />
    <meta property="og:locale" content="ar_EG" />
    <meta property="og:site_name" content="دكتور EG" />
    <meta property="og:title" content="${escapeHtml(pageTitle)}" />
    <meta property="og:description" content="${escapeHtml(pageDesc)}" />
    <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
    <meta property="og:image" content="https://www.doctoreg.online/logo512.png" />

    <!-- Twitter -->
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:url" content="${escapeHtml(canonicalUrl)}" />
    <meta name="twitter:title" content="${escapeHtml(pageTitle)}" />
    <meta name="twitter:description" content="${escapeHtml(pageDesc)}" />
    <meta name="twitter:image" content="https://www.doctoreg.online/logo512.png" />

    <!-- Structured Data -->
    <script type="application/ld+json">${safeJsonLd(breadcrumbSchema)}</script>
    <script type="application/ld+json">${safeJsonLd(itemListSchema)}</script>
    <script type="application/ld+json">${safeJsonLd(faqSchema)}</script>
`;

        html = html.replace('</head>', `${seoTags}\n</head>`);

        // 4. SSR HTML Snapshot لمحركات البحث (يستبدله React تلقائياً للمستخدم)
        const subLocations = !city
            ? [...new Set(matchingDoctors.map(d => d.city).filter(Boolean))]
            : !area
                ? [...new Set(matchingDoctors.map(d => d.area).filter(Boolean))]
                : [];

        const subLocationLinksHtml = subLocations.slice(0, 30).map(loc => {
            const href = !city
                ? `/doctors/${encodeURIComponent(slugifyArabic(specialty))}/${encodeURIComponent(slugifyArabic(loc))}`
                : `/doctors/${encodeURIComponent(slugifyArabic(specialty))}/${encodeURIComponent(slugifyArabic(city))}/${encodeURIComponent(slugifyArabic(loc))}`;
            return `<a href="${href}" style="display:inline-block;margin:4px;padding:6px 12px;background:#eff6ff;color:#1d4ed8;border-radius:8px;text-decoration:none;">أطباء ${escapeHtml(specialty)} في ${escapeHtml(loc)}</a>`;
        }).join('\n');

        const doctorsHtmlList = topDoctors.map(doc => {
            const docHref = `/dr/${generateDoctorSlug(doc)}`;
            const docLoc = [doc.area, doc.city].filter(Boolean).join('، ');
            return `
            <article style="border:1px solid #e2e8f0;padding:16px;border-radius:12px;margin-bottom:12px;background:#fff;">
                <h2 style="margin:0 0 6px;font-size:18px;">
                    <a href="${docHref}" style="color:#0f172a;text-decoration:none;">دكتور ${escapeHtml(doc.name)}</a>
                </h2>
                <p style="margin:4px 0;color:#475569;">${escapeHtml(doc.title || 'طبيب')} ${escapeHtml(specialty)}</p>
                ${docLoc ? `<p style="margin:4px 0;color:#334155;">📍 ${escapeHtml(docLoc)}${doc.address ? ` - ${escapeHtml(doc.address)}` : ''}</p>` : ''}
                ${doc.fee ? `<p style="margin:4px 0;color:#16a34a;font-weight:bold;">💰 سعر الكشف: ${escapeHtml(doc.fee)} ج.م</p>` : ''}
               ${doc.is_suspended
                    ? `<span style="display:inline-block;margin-top:8px;color:#b45309;font-weight:bold;">لا يمكن الحجز لهذا الدكتور من خلال الموقع الان</span>`
                    : `<a href="${docHref}" style="display:inline-block;margin-top:8px;color:#2563eb;font-weight:bold;">عرض المواعيد والحجز الآن</a>`
                }
            </article>`;
        }).join('\n');

        const faqHtml = faqItems.map(item => `
            <div style="margin-bottom:12px;">
                <h3 style="margin:0 0 4px;font-size:16px;color:#0f172a;">${escapeHtml(item.q)}</h3>
                <p style="margin:0;color:#475569;">${escapeHtml(item.a)}</p>
            </div>
        `).join('\n');

        const ssrSnapshot = `
<div id="root">
    <main dir="rtl" lang="ar" style="max-width:1100px;margin:0 auto;padding:20px;font-family:Arial,sans-serif;">
        <nav aria-label="Breadcrumb" style="font-size:13px;margin-bottom:12px;">
            <a href="/">الرئيسية</a> / <a href="/search">دليل الأطباء</a> / <span>${escapeHtml(h1Title)}</span>
        </nav>
        <h1 style="font-size:26px;color:#0f172a;margin:0 0 10px;">${escapeHtml(h1Title)}</h1>
        <p style="color:#334155;line-height:1.7;margin-bottom:18px;">${escapeHtml(pageDesc)}</p>
        ${subLocationLinksHtml ? `<section style="margin-bottom:20px;">${subLocationLinksHtml}</section>` : ''}
        <section aria-label="قائمة الأطباء">${doctorsHtmlList}</section>
        <section aria-label="أسئلة شائعة" style="margin-top:24px;padding:16px;background:#f8fafc;border-radius:12px;">
            <h2 style="font-size:20px;margin:0 0 12px;">أسئلة شائعة عن أطباء ${escapeHtml(specialty)} في ${escapeHtml(locationLabel)}</h2>
            ${faqHtml}
        </section>
    </main>
</div>`;

        html = html.replace(/<div\s+id=["']root["']\s*>\s*<\/div>/i, ssrSnapshot);

        res.set('Content-Type', 'text/html; charset=utf-8');
        res.set('Cache-Control', 'public, max-age=300');

        return res.status(200).send(html);

    } catch (error) {
        console.error('Doctors SEO route error:', error);
        return res.status(500).send('SEO page error');
    }
});


// =========================================================================
// 🌟 2. مسار روابط الأطباء الكاملة لدعم Bing وGoogle وفيسبوك وواتساب
// =========================================================================
app.get(['/dr/:slugOrId', '/doctor/:slugOrId'], async (req, res) => {
  let rawParam = '';
  try {
    rawParam = decodeURIComponent(req.params.slugOrId || '').trim();
  } catch {
    rawParam = String(req.params.slugOrId || '').trim();
  }

  const aymanProfileSlug = 'دكتور-ايمن-عجيب-استشاري-مخ-وأعصاب-وعمود-فقري';
  const aymanProfilePath = `/dr/${encodeURIComponent(aymanProfileSlug)}`;

  // 1. استخراج رقم الطبيب أولاً من بداية الرابط حتى لا يختلط بالاسم
  const leadingIdMatch = rawParam.match(/^(\d+)(?:-|$)/);
  const numericId = leadingIdMatch ? parseInt(leadingIdMatch[1], 10) : null;
  const isAymanCustomRoute = !numericId && rawParam.includes('ايمن-عجيب');

  try {
    const rawHtml = await getFrontendShellHtml();

    // إذا كان رابطاً عربياً بدون رقم يخص د. أيمن لكنه غير مطابق للرابط المعتمد -> 301 للرابط المعتمد
    if (isAymanCustomRoute && (req.path.startsWith('/doctor/') || rawParam !== aymanProfileSlug)) {
      return res.redirect(301, aymanProfilePath);
    }

    const parsedId = isAymanCustomRoute ? 40 : numericId;

    if (!Number.isInteger(parsedId) || parsedId <= 0) {
      const noIndexHtml = rawHtml.replace(
        /<\/head>/i,
        `<meta name="robots" content="noindex, nofollow" />\n</head>`
      );
      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(noIndexHtml);
    }

    let docData = null;
    try {
      const dbRes = await pool.query('SELECT * FROM doctors WHERE id = $1 LIMIT 1', [parsedId]);
      if (dbRes.rows && dbRes.rows.length > 0) docData = dbRes.rows[0];
    } catch (e) {
      console.warn('DB query warning in /dr/:', e.message);
    }

    if (!docData) {
      const { data } = await supabase.from('doctors').select('*').eq('id', parsedId).maybeSingle();
      if (data) docData = data;
    }

    if (!docData || docData.is_active === false) {
      const noIndexHtml = rawHtml.replace(
        /<\/head>/i,
        `<meta name="robots" content="noindex, nofollow" />\n</head>`
      );
      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(noIndexHtml);
    }

    // 2. إذا كان الرابط برقم طبيب (مثل 1433 أو 138 أو 427) والـ slug غير مطابق للرسمي -> 301 Redirect للرابط الرسمي
    if (!isAymanCustomRoute) {
      const expectedSeoPath = getDoctorSeoPath(docData, parsedId);
      const titlePart = docData?.title ? `${docData.title} ` : '';
      const rawText = `دكتور ${docData?.name || ''} ${titlePart}${docData?.specialty || ''}`.trim();
      const expectedCleanSlug = rawText
        .replace(/[\/\#\?\&\\\:\*\"\'\<\>\|\(\)\,\.]/g, '')
        .trim()
        .replace(/\s+/g, '-')
        .replace(/-+/g, '-');
      const expectedDecodedParam = expectedCleanSlug
        ? `${docData.id || parsedId}-${expectedCleanSlug}`
        : `${docData.id || parsedId}`;
      const hasTrailingSlash = req.path.length > 1 && req.path.endsWith('/');

      if (req.path.startsWith('/doctor/') || hasTrailingSlash || rawParam !== expectedDecodedParam) {
        return res.redirect(301, expectedSeoPath);
      }
    }

    const customHtml = injectDoctorMetaTags(
      rawHtml,
      docData,
      parsedId,
      isAymanCustomRoute ? aymanProfilePath : null
    );
    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    return res.status(200).send(customHtml);
  } catch (err) {
    console.error('Error in /dr/ meta:', err);
    res.set('Retry-After', '300');
    return res.status(503).send(
      '<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><meta name="robots" content="noindex"><title>جاري تحديث الصفحة</title></head><body><p>الخدمة مشغولة مؤقتاً، يرجى المحاولة بعد قليل.</p></body></html>'
    );
  }
});

// =========================================================================
// 🌟 3. مسار كروت المقالات والخدمات الطبية لفيسبوك وواتساب (/service/:serviceId)
// =========================================================================

// خريطة بيانات المقالات والخدمات للكروت والسوشيال ميديا
const servicesMetaMap = {
  'spine-surgery': {
    title: 'جراحات العمود الفقري الميكروسكوبية | علاج الانزلاق الغضروفي',
    desc: 'تعرف على أحدث طرق جراحات العمود الفقري الميكروسكوبية الدقيقة لعلاج الانزلاق الغضروفي وضغط الأعصاب وعرق النسا مع دكتور أيمن عجيب.',
    image: 'https://www.doctoreg.online/spine-surgery.png'
  },
  'nerve-entrapment': {
    title: 'علاج اختناق الأعصاب الطرفية وتنميل اليد والكتف',
    desc: 'أسباب وأعراض اختناق الأعصاب وتسليك العصب الأوسط والزندي بأحدث التقنيات الدقيقة مع دكتور أيمن عجيب.',
    image: 'https://www.doctoreg.online/nerve-entrapment.png'
  },
  'disc-treatment': {
    title: 'علاج الانزلاق الغضروفي القطني والعنقي بدون جراحة تقليدية',
    desc: 'تشخيص وعلاج الانزلاق الغضروفي العنقي والقطني وآلام الرقبة والظهر بأحدث البروتوكولات الطبية مع دكتور أيمن عجيب.',
    image: 'https://www.doctoreg.online/disc-treatment.png'
  },
  'back-pain': {
    title: 'علاج آلام أسفل الظهر وعرق النسا والتنميل',
    desc: 'أحدث وسائل علاج آلام الظهر الحادة والمزمنة وعرق النسا بدون جراحة وتحت إشراف استشاري جراحة المخ والأعصاب.',
    image: 'https://www.doctoreg.online/back-pain.png'
  },
  'migraine': {
    title: 'علاج الصداع النصفي والصداع المزمن وأنواعه',
    desc: 'دليلك الشامل لتشخيص وعلاج نوبات الصداع النصفي والصداع التوتري وأسبابه العصبية مع دكتور أيمن عجيب.',
    image: 'https://www.doctoreg.online/migraine.png'
  },
  'peripheral-neuropathy': {
    title: 'علاج التهاب الأعصاب الطرفية وحرقان وتنميل القدمين',
    desc: 'تشخيص وعلاج التهابات الأعصاب لمصابي السكري ونقص الفيتامينات وبرامج استعادة الإحساس الطبيعي بالأطراف.',
    image: 'https://www.doctoreg.online/peripheral-neuropathy.png'
  },
  'balance-disorders': {
    title: 'علاج الدوخة وعدم الاتزان والرعشة العصبية',
    desc: 'تشخيص أسباب الدوخة المتكررة وعدم التوازن واضطرابات المشي العصبية وطرق علاجها الفعالة.',
    image: 'https://images.unsplash.com/photo-1579684385127-1ef15d508118?w=1200&h=630&fit=crop&q=80'
  },
  'stroke-memory': {
    title: 'جلطات ونزيف المخ وطرق الوقاية والتأهيل العصبي',
    desc: 'التشخيص المبكر والعلاج الدوائي وبرامج التأهيل بعد جلطات الدماغ الحادة والمزمنة مع دكتور أيمن عجيب.',
    image: 'https://images.unsplash.com/photo-1559757175-5700dde675bc?w=1200&h=630&fit=crop&q=80'
  },
  'alzheimers': {
    title: 'علاج ضعف الذاكرة والنسيان والزهايمر المبكر',
    desc: 'أحدث الفحوصات والبرامج العلاجية لتنشيط الذاكرة وإبطاء تطور الزهايمر وأمراض الشيخوخة العصبية.',
    image: 'https://images.unsplash.com/photo-1584515979956-d9f6e5d09982?w=1200&h=630&fit=crop&q=80'
  },
  'movement-disorders': {
    title: 'علاج اضطرابات الحركة والشلل الرعاش والحركات اللاإرادية',
    desc: 'بروتوكولات دوائية وجراحية متطورة للسيطرة على مرض باركنسون (الشلل الرعاش) واضطرابات الجهاز العصبي الحركي.',
    image: 'https://images.unsplash.com/photo-1582719478250-c89cae4dc85b?w=1200&h=630&fit=crop&q=80'
  },
  'optic-pressure': {
    title: 'علاج ارتفاع ضغط المخ وارتشاح العصب البصري والإغماء',
    desc: 'تشخيص أسباب نوبات الإغماء المتكررة وعلاج ارتفاع ضغط السائل الدماغي لحماية النظر والعصب البصري.',
    image: 'https://images.unsplash.com/photo-1576091160399-112ba8d25d1d?w=1200&h=630&fit=crop&q=80'
  },
  'multiple-sclerosis': {
    title: 'علاج التصلب المتعدد (مرض MS) والاضطرابات المناعية',
    desc: 'متابعة وعلاج التصلب اللويحي المتعدد بأحدث العلاجات البيولوجية والمناعية لتقليل الانتكاسات.',
    image: 'https://images.unsplash.com/photo-1532938911079-1b06ac7ceec7?w=1200&h=630&fit=crop&q=80'
  },
  'epilepsy': {
    title: 'علاج التشنجات وزيادة كهرباء المخ والصرع',
    desc: 'تنظيم شحنات المخ الكهربائية وعلاج الصرع والتشنجات للأطفال والبالغين ومتابعة رسم المخ الدقيق.',
    image: 'https://images.unsplash.com/photo-1583912267670-6575ad4736e6?w=1200&h=630&fit=crop&q=80'
  },
  'adhd-autism': {
    title: 'فرط الحركة وتشتت الانتباه (ADHD) وطيف التوحد للأطفال',
    desc: 'تشخيص وعلاج اضطرابات الانتباه والنشاط الزائد وتعديل السلوك للأطفال مع استشاري المخ والأعصاب.',
    image: 'https://images.unsplash.com/photo-1502086223501-7ea6ecd79368?w=1200&h=630&fit=crop&q=80'
  },
  'cerebral-palsy': {
    title: 'علاج الشلل الدماغي وضمور العضلات عند الأطفال والبالغين',
    desc: 'خطط علاج متكاملة وتأهيل حركي وعصبي لحالات الشلل الدماغي وضمور العضلات لتعزيز القدرة على الحركة.',
    image: 'https://images.unsplash.com/photo-1579684385127-1ef15d508118?w=1200&h=630&fit=crop&q=80'
  },
  'idiopathic-intracranial-hypertension': {
    title: 'علاج ارتفاع ضغط المخ الحميد والورم الكاذب للمخ',
    desc: 'تشخيص ومتابعة ارتفاع ضغط المخ مجهول السبب والورم الكاذب، مع تقييم الصداع واضطرابات الرؤية وارتشاح العصب البصري وحماية النظر.',
    image: 'https://images.unsplash.com/photo-1583912267670-6575ad4736e6?w=1200&h=630&fit=crop&q=80'
  },
  'symptoms': {
    title: 'استشارات طبية مجانية | احكي أعراضك واعرف التخصص المناسب',
    desc: 'مش عارف تروح لأي دكتور؟ اكتب الأعراض التي تشعر بها وسيساعدك الفريق الطبي في تحديد التخصص المناسب وأفضل الأطباء المتاحين في محافظتك.',
    image: 'https://www.doctoreg.online/logo512.webp'
  },
  'consultations': {
    title: 'استشارات طبية مجانية | احكي أعراضك واعرف التخصص المناسب',
    desc: 'مش عارف تروح لأي دكتور؟ اكتب الأعراض التي تشعر بها وسيساعدك الفريق الطبي في تحديد التخصص المناسب وأفضل الأطباء المتاحين في محافظتك.',
    image: 'https://www.doctoreg.online/logo512.webp'
  },
};

// =========================================================================
// 🌟 مسار مشاركة المقالات والخدمات فائق الاختصار والجمال: /s/:serviceId
// =========================================================================
app.get('/s/:serviceId', async (req, res) => {
  const serviceId = req.params.serviceId || '';
  const userAgent = (req.headers['user-agent'] || '').toLowerCase();
  const isCrawler = /facebookexternalhit|facebot|twitterbot|whatsapp|telegrambot|linkedinbot|slackbot|discordbot/i.test(userAgent);

  // 1. تحديد الرابط المستهدف الحقيقي للزوار (صفحة الاستشارات مستقلة وباقي الخدمات تابعة لـ service/)
  const isSymptomsPage = serviceId === 'symptoms' || serviceId === 'consultations';
  const targetDestinationUrl = isSymptomsPage 
    ? 'https://www.doctoreg.online/symptoms'
    : `https://www.doctoreg.online/service/${serviceId}`;

  const serviceData = servicesMetaMap[serviceId] || {
    title: 'خدمات واستشارات جراحة المخ والأعصاب | دكتور أيمن عجيب',
    desc: 'دليل طبي شامل لتشخيص وعلاج أمراض المخ والأعصاب والعمود الفقري مع دكتور أيمن عجيب.',
    image: 'https://www.doctoreg.online/spine-surgery.png'
  };

  // 1. إذا كان زاحف فيسبوك أو واتساب: نعطيه كارت المقال بالعربي والصورة فوراً
  if (isCrawler) {
    const canonicalUrl = `https://www.doctoreg.online/s/${serviceId}`;
    const crawlerHtml = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <title>${serviceData.title}</title>
  <meta name="description" content="${serviceData.desc}" />
  <meta property="og:title" content="${serviceData.title}" />
  <meta property="og:description" content="${serviceData.desc}" />
  <meta property="og:image" content="${serviceData.image}" />
  <meta property="og:image:secure_url" content="${serviceData.image}" />
  <meta property="og:image:width" content="1200" />
  <meta property="og:image:height" content="630" />
  <meta property="og:url" content="${canonicalUrl}" />
  <meta property="og:type" content="article" />
  <meta property="og:site_name" content="عيادات دكتور أيمن عجيب" />
  <meta name="twitter:card" content="summary_large_image" />
  <meta name="twitter:title" content="${serviceData.title}" />
  <meta name="twitter:description" content="${serviceData.desc}" />
  <meta name="twitter:image" content="${serviceData.image}" />
</head>
<body>
  <h1>${serviceData.title}</h1>
  <p>${serviceData.desc}</p>
</body>
</html>`;

    res.set('Content-Type', 'text/html; charset=utf-8');
    return res.status(200).send(crawlerHtml);
  }

  // 2. إذا كان زائراً حقيقياً ضغط على الرابط: يتم تحويله لصفحة المقال على موقعك وتفتح فوراً
   // 4. إذا كان زائراً حقيقياً ضغط على الرابط: يتم تحويله 301 إلى الرابط المستهدف السليم فوراً
  return res.redirect(301, targetDestinationUrl);


  
});

 // ==========================================================
 // 📰 مشاركة المقالات الطبية - /a/:slug
 // ==========================================================

app.get('/a/:slug', async (req, res) => {
  const slug = req.params.slug;

  const articleUrl =
    `https://www.doctoreg.online/medical-articles/${encodeURIComponent(slug)}`;

  const shareUrl =
    `https://www.doctoreg.online/a/${encodeURIComponent(slug)}`;

  try {
    const result = await pool.query(
      `SELECT title, summary, seo_title,
              seo_description, image_url
       FROM medical_articles
       WHERE slug = $1 AND status = 'published'
       LIMIT 1`,
      [slug]
    );

    if (result.rows.length === 0) {
      return res.redirect(302, articleUrl);
    }

    const article = result.rows[0];

    const title = article.seo_title || article.title;

    const description =
      article.seo_description ||
      article.summary ||
      'اقرأ المقال الطبي على دكتور EG';

    const image =
      article.image_url ||
      'https://www.doctoreg.online/logo512.png';

    // حماية قيم HTML من الأحرف الخاصة
    const escapeHtml = (value) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const safeTitle = escapeHtml(title);
    const safeDescription = escapeHtml(description);
    const safeImage = escapeHtml(image);
    const safeShareUrl = escapeHtml(shareUrl);
    const safeArticleUrl = escapeHtml(articleUrl);

    // بطاقة مشاركة المقال
    const html = `<!DOCTYPE html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">

  <title>${safeTitle}</title>
  <meta name="description" content="${safeDescription}">

  <meta property="og:type" content="article">
  <meta property="og:site_name" content="دكتور EG">
  <meta property="og:locale" content="ar_EG">
  <meta property="og:title" content="${safeTitle}">
  <meta property="og:description" content="${safeDescription}">
  <meta property="og:image" content="${safeImage}">
  <meta property="og:image:secure_url" content="${safeImage}">
  <meta property="og:image:width" content="1344">
  <meta property="og:image:height" content="756">
  <meta property="og:url" content="${safeShareUrl}">

  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeTitle}">
  <meta name="twitter:description" content="${safeDescription}">
  <meta name="twitter:image" content="${safeImage}">

  <link rel="canonical" href="${safeArticleUrl}">
  <meta name="robots" content="noindex,follow">
</head>

<body>
  <h1>${safeTitle}</h1>
  <p>${safeDescription}</p>
  <p>
    <a href="${safeArticleUrl}">
      اقرأ المقال كاملًا على دكتور EG
    </a>
  </p>
</body>
</html>`;

    const userAgent =
      (req.headers['user-agent'] || '').toLowerCase();

    const isCrawler =
      /facebookexternalhit|facebot|twitterbot|whatsapp|telegrambot|linkedinbot|slackbot|discordbot/i
        .test(userAgent);

    // شبكات التواصل تحصل على صورة وعنوان المقال
    if (isCrawler) {
      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.status(200).send(html);
    }

   // الزائر العادي ومحركات البحث ينتقلون بشكل دائم للمقال الأصلي
    res.set('X-Robots-Tag', 'noindex, follow');
    return res.redirect(301, articleUrl);

  } catch (error) {
    console.error('خطأ مشاركة المقال:', error.message);

    return res.redirect(302, articleUrl);
  }
});

// ==========================================================
// 📰 SEO & SSR لصفحات المقالات الطبية (/medical-articles/:slug)
// يمسح وسوم الرئيسية ويحقن Canonical ومحتوى المقال مباشرة لمحركات البحث
// ==========================================================
app.get('/medical-articles/:slug', async (req, res) => {
  const slug = String(req.params.slug || '').trim();

  try {
    const rawHtml = await getFrontendShellHtml();

    const result = await pool.query(
      `SELECT id, title, slug, summary, content, specialty,
              image_url, author_name, reviewer_name, sources,
              seo_title, seo_description, published_at, updated_at
       FROM medical_articles
       WHERE slug = $1 AND status = 'published'
       LIMIT 1`,
      [slug]
    );

    if (result.rows.length === 0) {
      const noIndexHtml = rawHtml.replace(
        /<\/head>/i,
        `<meta name="robots" content="noindex, nofollow" />\n</head>`
      );
      res.set('Content-Type', 'text/html; charset=utf-8');
      return res.status(404).send(noIndexHtml);
    }

    const article = result.rows[0];
    const pageTitle = `${article.seo_title || article.title} | دكتور EG`;
    const pageDesc = (article.seo_description || article.summary || 'اقرأ المقال الطبي على دكتور EG')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 300);
    const articleUrl = `https://www.doctoreg.online/medical-articles/${encodeURIComponent(article.slug)}`;
    const imageUrl = article.image_url || 'https://www.doctoreg.online/logo512.png';

    const escapeHtml = (value) =>
      String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');

    const safeJsonLd = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');

    const articleSchema = {
      "@context": "https://schema.org",
      "@type": "Article",
      "mainEntityOfPage": {
        "@type": "WebPage",
        "@id": articleUrl
      },
      "headline": article.title,
      "description": pageDesc,
      "image": [imageUrl],
      ...(article.published_at ? { "datePublished": new Date(article.published_at).toISOString() } : {}),
      ...(article.updated_at || article.published_at
        ? { "dateModified": new Date(article.updated_at || article.published_at).toISOString() }
        : {}),
      "author": {
        "@type": "Person",
        "name": article.author_name || "فريق دكتور EG الطبي"
      },
      "publisher": {
        "@type": "Organization",
        "name": "دكتور EG",
        "url": "https://www.doctoreg.online",
        "logo": {
          "@type": "ImageObject",
          "url": "https://www.doctoreg.online/logo512.png"
        }
      },
      "inLanguage": "ar-EG"
    };

    let html = rawHtml;
    html = html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, `<title>${escapeHtml(pageTitle)}</title>`);
    html = html.replace(/<meta\b(?=[^>]*\bname=["']description["'])[^>]*>\s*/gi, '');
    html = html.replace(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>\s*/gi, '');
    html = html.replace(/<meta\b(?=[^>]*\bproperty=["']og:)[^>]*>\s*/gi, '');
    html = html.replace(/<meta\b(?=[^>]*\b(?:name|property)=["']twitter:)[^>]*>\s*/gi, '');

    const seoTags = `
    <link rel="canonical" href="${escapeHtml(articleUrl)}" />
    <meta name="description" content="${escapeHtml(pageDesc)}" />
    <meta property="og:type" content="article" />
    <meta property="og:locale" content="ar_EG" />
    <meta property="og:site_name" content="دكتور EG" />
    <meta property="og:title" content="${escapeHtml(article.seo_title || article.title)}" />
    <meta property="og:description" content="${escapeHtml(pageDesc)}" />
    <meta property="og:url" content="${escapeHtml(articleUrl)}" />
    <meta property="og:image" content="${escapeHtml(imageUrl)}" />
    <meta property="og:image:secure_url" content="${escapeHtml(imageUrl)}" />
    <meta property="og:image:width" content="1344" />
    <meta property="og:image:height" content="756" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(article.seo_title || article.title)}" />
    <meta name="twitter:description" content="${escapeHtml(pageDesc)}" />
    <meta name="twitter:url" content="${escapeHtml(articleUrl)}" />
    <meta name="twitter:image" content="${escapeHtml(imageUrl)}" />
    <script type="application/ld+json">${safeJsonLd(articleSchema)}</script>
    `;

    html = html.replace(/<\/head>/i, `${seoTags}\n</head>`);

    const contentHtml = String(article.content || '')
      .split(/\n{2,}/)
      .map(p => p.trim())
      .filter(Boolean)
      .map(p => `<p>${escapeHtml(p).replace(/\n/g, '<br/>')}</p>`)
      .join('\n');

    const ssrSnapshot = `
<div id="root">
  <main dir="rtl" lang="ar" style="max-width:900px;margin:0 auto;padding:24px;font-family:Arial,sans-serif;line-height:1.8;">
    <nav style="margin-bottom:12px;"><a href="/">الرئيسية</a> / <a href="/medical-articles">كل يوم معلومة</a></nav>
    <article>
      ${article.specialty ? `<p>${escapeHtml(article.specialty)}</p>` : ''}
      <h1>${escapeHtml(article.title)}</h1>
      ${article.summary ? `<p>${escapeHtml(article.summary)}</p>` : ''}
      ${contentHtml}
      ${article.author_name ? `<p><strong>كاتب المقال:</strong> ${escapeHtml(article.author_name)}</p>` : ''}
      ${article.sources ? `<p><strong>المصادر:</strong> ${escapeHtml(article.sources)}</p>` : ''}
    </article>
  </main>
</div>`;

    html = html.replace(/<div\s+id=["']root["']\s*>\s*<\/div>/i, ssrSnapshot);

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    return res.status(200).send(html);
  } catch (err) {
    console.error('❌ خطأ SSR المقال:', err.message);
   return res.status(500).send('Error loading article');
  }
});

// ==========================================================
// 👨‍⚕️ SEO & كارت السوشيال ميديا لصفحة انضمام الأطباء (/join)
// ==========================================================
app.get('/join', async (req, res) => {
  try {
    const rawHtml = await getFrontendShellHtml();
    const joinUrl = 'https://www.doctoreg.online/join';
    const joinTitle = 'انضم مجاناً كطبيب في منصة دكتور EG | عزز ظهور عيادتك على جوجل';
    const joinOgTitle = 'دكتور.. خلّي اسمك ظاهر أكثر على جوجل! انضم مجاناً إلى دكتور EG';
    const joinDesc = 'أنشئ صفحتك الطبية مجاناً في منصة دكتور EG، واستقبل حجوزات مرضاك بسهولة مع تنظيم مواعيد العيادة وظهور أقوى في نتائج البحث.';
    const joinImage = 'https://www.doctoreg.online/join-doctors-card.jpg';

    let html = rawHtml;
    html = html.replace(/<title\b[^>]*>[\s\S]*?<\/title>/i, `<title>${joinTitle}</title>`);
    html = html.replace(/<meta\b(?=[^>]*\bname=["']description["'])[^>]*>\s*/gi, '');
    html = html.replace(/<link\b(?=[^>]*\brel=["']canonical["'])[^>]*>\s*/gi, '');
    html = html.replace(/<meta\b(?=[^>]*\bproperty=["']og:)[^>]*>\s*/gi, '');
    html = html.replace(/<meta\b(?=[^>]*\b(?:name|property)=["']twitter:)[^>]*>\s*/gi, '');

    const seoTags = `
    <link rel="canonical" href="${joinUrl}" />
    <meta name="description" content="${joinDesc}" />
    <meta property="og:type" content="website" />
    <meta property="og:locale" content="ar_EG" />
    <meta property="og:site_name" content="دكتور EG" />
    <meta property="og:title" content="${joinOgTitle}" />
    <meta property="og:description" content="${joinDesc}" />
    <meta property="og:url" content="${joinUrl}" />
    <meta property="og:image" content="${joinImage}" />
    <meta property="og:image:secure_url" content="${joinImage}" />
    <meta property="og:image:alt" content="انضم مجاناً كطبيب في منصة دكتور EG" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${joinOgTitle}" />
    <meta name="twitter:description" content="${joinDesc}" />
    <meta name="twitter:url" content="${joinUrl}" />
    <meta name="twitter:image" content="${joinImage}" />
    `;

    html = html.replace(/<\/head>/i, `${seoTags}\n</head>`);

    res.set('Content-Type', 'text/html; charset=utf-8');
    res.set('Cache-Control', 'public, max-age=300');
    return res.status(200).send(html);
  } catch (err) {
    console.error('❌ خطأ SSR صفحة انضمام طبيب:', err.message);
    res.set('Retry-After', '300');
    return res.status(503).send('Service temporarily unavailable, please retry shortly.');
  }
});

// API لتحديث أو حفظ توكن الإشعارات للمريض عند تسجيل الدخول
app.post('/api/update-patient-token', async (req, res) => {
  const { mobile, fcm_token } = req.body;

  if (!mobile || !fcm_token) {
    return res.status(400).json({
      success: false,
      error: 'بيانات غير مكتملة'
    });
  }

  try {
    const result = await pool.query(
      `
      UPDATE appointments
      SET fcm_token = $1
      WHERE mobile = $2
      `,
      [fcm_token, mobile]
    );

    console.log(
      `📱 تم تحديث توكن المريض ${mobile} في ${result.rowCount} حجز`
    );

    res.json({
      success: true,
      updated_rows: result.rowCount,
      message:
        result.rowCount > 0
          ? 'تم تحديث التوكن بنجاح'
          : 'لا توجد حجوزات سابقة لهذا المريض، سيتم حفظ التوكن مع الحجز الجديد'
    });
  } catch (err) {
    console.error('❌ خطأ في تحديث توكن المريض:', err);

    res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء تحديث التوكن'
    });
  }
});

app.post('/book-appointment', async (req, res) => {
    const {
        doctor_id,
        doctor_name,
        patient_name: rawPatientName,
        mobile: rawMobile,
        appointment_date,
        appointment_time,
        price,
        fcm_token
    } = req.body;

    const cleanName = String(rawPatientName || '').replace(/\s+/g, ' ').trim();
    const extractLetters = (w) =>
        w.replace(/[\u064B-\u065F\u0670\u0640]/g, '').replace(/[^a-zA-Z\u0621-\u064A]/g, '');

    if (!cleanName) {
        return res.status(400).json({ error: 'اسم المريض مطلوب لإتمام الحجز (اكتب الاسم ثنائياً على الأقل)' });
    }
    if (/[0-9\u0660-\u0669\u06F0-\u06F9]/.test(cleanName)) {
        return res.status(400).json({ error: 'اسم غير صالح: يجب أن يحتوي الاسم على حروف فقط بدون أرقام' });
    }
    const nameParts = cleanName.split(' ').filter(Boolean);
    if (nameParts.length < 2) {
        return res.status(400).json({ error: 'اكتب الاسم ثنائياً على الأقل (الاسم الأول + اسم الأب)' });
    }
    if (nameParts.some((part) => extractLetters(part).length < 2)) {
        return res.status(400).json({ error: 'اسم غير صالح: كل اسم يجب أن يتكون من حرفين على الأقل' });
    }

    const normalizedDigits = String(rawMobile || '')
        .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
        .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06F0))
        .replace(/[\s\-()]/g, '');

    if (!normalizedDigits) {
        return res.status(400).json({ error: 'رقم الموبايل مطلوب للتواصل وتأكيد الحجز (11 رقم)' });
    }
    if (/[^0-9]/.test(normalizedDigits)) {
        return res.status(400).json({ error: 'رقم موبايل غير صالح: أدخل أرقاماً فقط' });
    }
    if (normalizedDigits.length !== 11) {
        return res.status(400).json({ error: 'رقم الموبايل يجب أن يتكون من 11 رقم بالضبط' });
    }
    if (!/^01[0125]\d{8}$/.test(normalizedDigits)) {
        return res.status(400).json({ error: 'رقم الموبايل غير صحيح — يجب أن يبدأ بـ 010 أو 011 أو 012 أو 015' });
    }

    const patient_name = cleanName;
    const mobile = normalizedDigits;

   try {
        if (doctor_id) {
            const docCheck = await pool.query(
                'SELECT is_suspended FROM doctors WHERE id = $1 LIMIT 1',
                [doctor_id]
            );
            if (docCheck.rows[0]?.is_suspended === true) {
                return res.status(403).json({
                    error: 'لا يمكن الحجز لهذا الدكتور من خلال الموقع الان'
                });
            }
        }

        const finalAppointmentTime =
            appointment_time ||
            req.body?.booking_time ||
            req.body?.time ||
            req.body?.slot ||
            null;

        // 1. حفظ الحجز في قاعدة البيانات
        const result = await pool.query(
            `INSERT INTO appointments 
            (doctor_id, doctor_name, patient_name, mobile, booking_date, appointment_time, price, status, fcm_token) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) 
            RETURNING *`,
            [doctor_id, doctor_name, patient_name, mobile, appointment_date, finalAppointmentTime, price, 'pending', fcm_token]
        );
 
        // 2. جلب التوكن الخاص بالطبيب
        const doctorRes = await pool.query('SELECT fcm_token FROM doctors WHERE id = $1', [doctor_id]);
        const fcmToken = doctorRes.rows[0]?.fcm_token;

        // 3. إرسال الإشعار إذا كان التوكن موجوداً
      // 3. إرسال الإشعار
if (fcmToken) {
    const message = {
        notification: {
            title: '🔔 حجز جديد',
            body: `المريض: ${patient_name} | التاريخ: ${appointment_date} | الساعة: ${appointment_time || 'غير محددة'}`
        },
        data: {
            notif_title: '🔔 حجز جديد',
            notif_body: `المريض: ${patient_name} | التاريخ: ${appointment_date} | الساعة: ${appointment_time || 'غير محددة'}`
        },
        token: fcmToken
    };
    
    try {
        console.log("🔄 محاولة إرسال الإشعار...");
       // استبدل السطر المسبب للخطأ بهذا السطر:
await getMessaging().send(message);
        console.log("✅ تم إرسال الإشعار للطبيب بنجاح");
    } catch (error) {
        console.error("❌ فشل إرسال الإشعار للأسباب التالية:", error);
        if (error.code === 'messaging/registration-token-not-registered' || error.code === 'messaging/invalid-registration-token') {
            console.log("⚠️ التوكين غير صالح، جاري حذفه من قاعدة البيانات...");
            try {
                // افترض أن 'pool' هو الاتصال بقاعدة البيانات الخاص بك
                await pool.query('UPDATE doctors SET fcm_token = NULL WHERE fcm_token = $1', [fcmToken]);
                console.log("✅ تم تنظيف التوكين التالف بنجاح");
            } catch (dbError) {
                console.error("❌ فشل حذف التوكين من الداتابيز:", dbError);
            }
        }
    }
}
 
        // ==========================================
    // في ملف server.js داخل مسار /book-appointment
// 🩺 إرسال إشعار تأكيد للمريض فوراً باستخدام الـ fcm_token المُرسل مع الطلب
// 🩺 إرسال إشعار تأكيد الحجز للمريض فوراً
try {

    // =========================================================
    // 1. الحصول على Web FCM Token الخاص بالمريض
    // =========================================================

    // نستخدم التوكن القادم مع طلب الحجز أولاً
    let targetPatientToken = fcm_token;

    // إذا لم يوجد توكن مع طلب الحجز،
    // نبحث عن آخر توكن محفوظ للمريض من الحجوزات السابقة
    if (!targetPatientToken && mobile) {

        const tokenSearch = await pool.query(
            `
            SELECT fcm_token
            FROM appointments
            WHERE mobile = $1
              AND fcm_token IS NOT NULL
              AND fcm_token != ''
            ORDER BY id DESC
            LIMIT 1
            `,
            [mobile]
        );

        if (tokenSearch.rows.length > 0) {

            targetPatientToken =
                tokenSearch.rows[0].fcm_token;

            console.log(
                "🔍 تم جلب توكن المريض الاحتياطي من قاعدة البيانات بنجاح"
            );
        }
    }


    // =========================================================
    // 2. جلب عنوان العيادة الخاصة بالطبيب صاحب الحجز
    // =========================================================

    let clinicAddress = '';

    try {

        const doctorInfo = await pool.query(
            `
            SELECT address
            FROM doctors
            WHERE id = $1
            LIMIT 1
            `,
            [doctor_id]
        );

        if (doctorInfo.rows.length > 0) {

            clinicAddress =
                doctorInfo.rows[0].address || '';

            console.log(
                "📍 تم جلب عنوان عيادة الطبيب بنجاح"
            );

        } else {

            console.log(
                "⚠️ لم يتم العثور على بيانات الطبيب للحصول على عنوان العيادة"
            );
        }

    } catch (addressErr) {

        console.error(
            "❌ خطأ أثناء جلب عنوان عيادة الطبيب:",
            addressErr.message
        );

        // لا نوقف عملية الإشعار إذا حدثت مشكلة في العنوان
        clinicAddress = '';
    }


    // =========================================================
    // 3. تجهيز عنوان ونص إشعار المريض
    // =========================================================

    const notificationTitle =
        '✅ تم تسجيل حجزك بنجاح';

    // ⚠️ مهم:
    // عنوان العيادة لا نضعه هنا حتى لا يظهر في Popup
    const notificationBody =
        `مرحباً ${patient_name}، تم تأكيد حجزك مع د. ${doctor_name} يوم ${appointment_date} الساعة ${appointment_time || 'غير محددة'}.`;


    // =========================================================
    // 4. إرسال إشعار المريض
    // =========================================================

    if (targetPatientToken) {

        const patientMessage = {

            // -------------------------------------------------
            // هذا الجزء يظهر في إشعار المتصفح / Popup
            // -------------------------------------------------
            notification: {

                title: notificationTitle,

                body: notificationBody
            },


            // -------------------------------------------------
            // هذه البيانات تصل إلى App.js و Service Worker
            // ويمكن استخدامها لفتح NotificationPage
            // -------------------------------------------------
            data: {

                notif_title:
                    notificationTitle,

                notif_body:
                    notificationBody,

                // ⭐ عنوان العيادة
                address:
                    String(clinicAddress || ''),

                // ⭐ وقت الحجز متاح أيضاً كبيانات مستقلة
                appointment_time:
                    String(appointment_time || ''),

                // ⭐ تاريخ الحجز
                appointment_date:
                    String(appointment_date || ''),

                // ⭐ الطبيب
                doctor_name:
                    String(doctor_name || '')
            },


            // -------------------------------------------------
            // توكن المريض
            // -------------------------------------------------
            token: targetPatientToken
        };


        // إرسال الإشعار باستخدام Firebase
        await getMessaging().send(patientMessage);


        console.log(
            "✅ تم إرسال إشعار تأكيد الحجز للمريض بنجاح فوراً"
        );

        console.log(
            "📍 عنوان العيادة المرسل مع الإشعار:",
            clinicAddress || 'غير متوفر'
        );


    } else {

        console.log(
            "⚠️ لم يتم إرسال إشعار للمريض لعدم توفر fcm_token مع الطلب أو في قاعدة البيانات"
        );
    }


} catch (patientErr) {

    console.error(
        "❌ فشل إرسال إشعار المريض:",
        patientErr.message
    );
}
        // ==========================================
// بعد إرسال إشعار الطبيب بنجاح، أضف هذا الجزء للأدمن:
const adminToken = process.env.ADMIN_FCM_TOKEN; // التوكن الخاص بك

if (adminToken) {
    const adminMessage = {
        notification: {
            title: 'تنبيه: حجز جديد في العيادة',
            body: `حجز جديد مع الطبيب: ${doctor_name} للمريض: ${patient_name}`
        },
        token: adminToken
    };

   try {
        await getMessaging().send(adminMessage);
        console.log("✅ تم إرسال إشعار للأدمن بنجاح");
    } catch (error) {
        console.error("❌ فشل إرسال إشعار الأدمن:", error.code || error.message);
    }
}

        // 4. إرسال تنبيه Telegram وانتظار اكتماله بأمان
        try {
            await sendBookingAlert({
                patient_name: patient_name,
                mobile: mobile,
                doctor_name: doctor_name,
                booking_date: appointment_date,
                appointment_time: appointment_time || req.body?.booking_time || req.body?.time || req.body?.slot || '',
                // كود الطبيب المرتبط بالحجز المحفوظ
                doctor_id: result.rows[0].doctor_id
            });
        } catch (tgErr) {
            console.error("❌ خطأ غير متوقع في sendBookingAlert:", tgErr.message);
        }

        res.json(result.rows[0]);
    } catch (err) {
        console.error("Error:", err.message);
        res.status(500).json({ error: err.message });
    }
});

app.get('/doctor-appointments/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query(
            'SELECT * FROM appointments WHERE doctor_id = $1 ORDER BY id DESC',
            [id]
        );
        res.json(result.rows);
    } catch (err) {
        console.error(err.message);
        res.status(500).send("Server Error");
    }
});

// =========================================================
// 🆕 أضف هذا الـ API الجديد لجلب سجل حجوزات المريض برقم هاتفه
// =========================================================
app.get('/api/patient-appointments/:mobile', async (req, res) => {
  const { mobile } = req.params;
  try {
    const result = await pool.query(
      'SELECT * FROM appointments WHERE mobile = $1 ORDER BY booking_date DESC, id DESC',
      [mobile]
    );
    res.json(result.rows);
  } catch (err) {
    console.error("Error fetching patient appointments:", err.message);
    res.status(500).json({ error: "فشل جلب سجل الحجوزات للمريض" });
  }
});
// =========================================================
// ⭐ نظام التقييمات الحقيقي وإضافة رأي المريض
// =========================================================
app.post('/api/rate-doctor', async (req, res) => {
  const { doctor_id, rating, comment, patient_name } = req.body;
  
  const numRating = parseFloat(rating);
  if (!doctor_id || isNaN(numRating) || numRating < 1 || numRating > 5) {
    return res.status(400).json({ error: "بيانات التقييم غير صالحة" });
  }

  try {
    // 1. جلب القيم الحالية للطبيب
    const docCheck = await pool.query('SELECT rating_sum, rating_count FROM doctors WHERE id = $1', [doctor_id]);
    
    if (docCheck.rows.length === 0) {
      return res.status(404).json({ error: "الطبيب غير موجود" });
    }

    const currentSum = parseFloat(docCheck.rows[0].rating_sum) || 0;
    const currentCount = parseInt(docCheck.rows[0].rating_count) || 0;

    // 2. حساب المتوسط الجديد
    const newCount = currentCount + 1;
    const newSum = currentSum + numRating;
    const newRating = Math.round((newSum / newCount) * 10) / 10; 

    // 3. تحديث جدول الأطباء
    await pool.query(
      'UPDATE doctors SET rating_sum = $1, rating_count = $2, rating = $3 WHERE id = $4',
      [newSum, newCount, newRating, doctor_id]
    );

    // 4. حفظ التعليق ورأي المريض في جدول المراجعات (إن وجد الجدول)
    try {
      await pool.query(
        'INSERT INTO doctor_reviews (doctor_id, patient_name, rating, comment) VALUES ($1, $2, $3, $4)',
        [doctor_id, patient_name?.trim() || 'مريض مجهول', numRating, comment?.trim() || '']
      );
    } catch (revErr) {
      console.warn("⚠️ لم يتم حفظ التعليق في جدول doctor_reviews (تأكد من إنشائه):", revErr.message);
    }

    res.json({ 
      message: "تم تسجيل تقييمك بنجاح! شكراً لك.", 
      rating: newRating,
      rating_count: newCount 
    });

  } catch (err) {
    console.error("Error rating doctor:", err);
    res.status(500).json({ error: "فشل في تسجيل التقييم، حاول مرة أخرى" });
  }
});

// 🌟 مسار جلب آراء وتقييمات الطبيب مرتبة من الأحدث للأقدم
app.get('/api/doctor-reviews/:id', async (req, res) => {
  const { id } = req.params;
  try {
    const reviews = await pool.query(
      'SELECT * FROM doctor_reviews WHERE doctor_id = $1 ORDER BY created_at DESC, id DESC LIMIT 50',
      [id]
    );
    res.json(reviews.rows);
  } catch (err) {
    console.warn("تعذر جلب المراجعات:", err.message);
    res.json([]);
  }
});

// ❤️ تبديل إعجاب الطبيب بتعليق مريض (متاح للطبيب صاحب الصفحة فقط)
app.post('/api/doctor-reviews/:reviewId/like', requireDoctor, async (req, res) => {
  const reviewId = parseInt(req.params.reviewId, 10);
  if (!Number.isInteger(reviewId)) {
    return res.status(400).json({ success: false, message: 'معرف التعليق غير صالح' });
  }

  try {
    const result = await pool.query(
      `UPDATE doctor_reviews
       SET doctor_liked = NOT COALESCE(doctor_liked, FALSE)
       WHERE id = $1 AND doctor_id = $2
       RETURNING *`,
      [reviewId, req.doctorId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'لم يتم العثور على التعليق أو لا تملك صلاحية تعديله'
      });
    }

    res.json({ success: true, review: result.rows[0] });
  } catch (err) {
    console.error('❌ خطأ في إعجاب الطبيب بالتعليق:', err);
    res.status(500).json({ success: false, message: 'حدث خطأ في السيرفر' });
  }
});

// 💬 إضافة أو تعديل أو حذف رد الطبيب على تعليق مريض
app.post('/api/doctor-reviews/:reviewId/reply', requireDoctor, async (req, res) => {
  const reviewId = parseInt(req.params.reviewId, 10);
  if (!Number.isInteger(reviewId)) {
    return res.status(400).json({ success: false, message: 'معرف التعليق غير صالح' });
  }

  const cleanReply = typeof req.body?.reply === 'string' ? req.body.reply.trim() : '';
  if (cleanReply.length > 1500) {
    return res.status(400).json({ success: false, message: 'الرد طويل جداً (الحد الأقصى 1500 حرف)' });
  }

  try {
    const result = cleanReply
      ? await pool.query(
          `UPDATE doctor_reviews
           SET doctor_reply = $1, doctor_reply_at = NOW()
           WHERE id = $2 AND doctor_id = $3
           RETURNING *`,
          [cleanReply, reviewId, req.doctorId]
        )
      : await pool.query(
          `UPDATE doctor_reviews
           SET doctor_reply = NULL, doctor_reply_at = NULL
           WHERE id = $1 AND doctor_id = $2
           RETURNING *`,
          [reviewId, req.doctorId]
        );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'لم يتم العثور على التعليق أو لا تملك صلاحية الرد عليه'
      });
    }

    res.json({ success: true, review: result.rows[0] });
  } catch (err) {
    console.error('❌ خطأ في حفظ رد الطبيب:', err);
    res.status(500).json({ success: false, message: 'حدث خطأ في السيرفر' });
  }
});

// ======================================================
// 📅 تنبيه Telegram عند حجز مريض جديد
// مع بيانات الطبيب والعيادة والمنطقة والتخصص
// ======================================================

const sendBookingAlert = async (bookingData) => {

    const token = process.env.TELEGRAM_BOT_TOKEN;
    const chatId = process.env.TELEGRAM_CHAT_ID;

    if (!token || !chatId) {
        console.warn('⚠️ إعدادات Telegram غير مكتملة');
        return;
    }

    try {

        // ==========================================
        // 1. تحديد كود الطبيب
        // ==========================================

        const doctorId = bookingData.doctor_id;

        let doctorInfo = null;

        // ==========================================
        // 2. جلب بيانات الطبيب من Supabase
        // ==========================================

        if (doctorId) {

            const { data, error } = await supabase
                .from('doctors')
                .select(`
                    id,
                    name,
                    specialty,
                    mobile,
                    personal_mobile,
                    area,
                    city,
                    address
                `)
                .eq('id', doctorId)
                .maybeSingle();

            if (error) {
                console.warn(
                    '⚠️ تعذر جلب بيانات الطبيب:',
                    error.message
                );
            } else {
                doctorInfo = data;
            }
        }

        // ==========================================
        // 3. تجهيز بيانات الرسالة
        // ==========================================

        const patientName =
            bookingData.patient_name || 'غير معروف';

        const patientMobile =
            bookingData.mobile ||
            bookingData.patient_mobile ||
            'غير متاح';

        const doctorName =
            doctorInfo?.name ||
            bookingData.doctor_name ||
            'غير محدد';

        const specialty =
            doctorInfo?.specialty || 'غير محدد';

        const clinicMobile =
            doctorInfo?.mobile || 'غير مسجل';

        const area =
            doctorInfo?.area || 'غير محددة';

        const city =
            doctorInfo?.city || 'غير محددة';

        const bookingDate =
            bookingData.booking_date ||
            bookingData.appointment_date ||
            'غير محدد';

        const bookingTime =
            bookingData.booking_time ||
            bookingData.appointment_time ||
            bookingData.time ||
            '';


// ==========================================
// 4. تجهيز رسالة Telegram
// ==========================================

const message = `
🌟 *DOCTOR EG | إشعار حجز جديد*

عزيزي الطبيب *د. ${doctorName}*،

يسعدنا إبلاغكم بأنه تم تسجيل حجز جديد في عيادتكم من خلال موقع دكتور.

🌐 https://www.doctoreg.online/

━━━━━━━━━━━━━━━━
📋 *بيانات الحجز*
━━━━━━━━━━━━━━━━

👤 اسم المريض: ${patientName}
📞 رقم هاتف المريض: ${patientMobile}

👨‍⚕️ اسم الطبيب: ${doctorName}
🆔 كود الطبيب: ${doctorInfo?.id || doctorId || 'غير محدد'}
🩺 التخصص: ${specialty}

🏥 هاتف العيادة: ${clinicMobile}
📍 المنطقة: ${area}
🏙️ المحافظة: ${city}

📅 تاريخ الحجز: ${bookingDate}
${bookingTime ? `⏰ موعد الحجز: ${bookingTime}` : ''}

━━━━━━━━━━━━━━━━

نرجو مراجعة الحجز والتأكد من تسجيل الموعد في جدول العيادة.

مع خالص تمنياتنا لكم بدوام النجاح والتوفيق 🌹

* EG فريق موقع دكتور*
`.trim();


       // ==========================================
        // 5. تجهيز أزرار الإرسال الفوري على واتساب وإرسال التنبيه
        // ==========================================

        const formatWhatsAppPhone = (raw) => {
            if (!raw) return '';
            const englishDigits = String(raw)
                .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
                .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06F0));

            const candidates = englishDigits.split(/[\/\\\n،,|]+|(?:\s+-\s+)/);
            for (const part of candidates) {
                let digits = part.replace(/\D/g, '');
                if (!digits) continue;
                if (digits.startsWith('00')) digits = digits.slice(2);
                if (digits.startsWith('0')) digits = `20${digits.slice(1)}`;
                else if (!digits.startsWith('20') && digits.length === 10 && digits.startsWith('1')) {
                    digits = `20${digits}`;
                }
                if (digits.length >= 10 && digits.length <= 15) {
                    return digits;
                }
            }
            return '';
        };

        const buildWhatsAppUrl = (phone) => {
            const fullUrl = `https://wa.me/${phone}?text=${encodeURIComponent(message)}`;
            // حماية ضد تجاوز حد طول الرابط المسموح في أزرار تليجرام
            if (fullUrl.length <= 2000) return fullUrl;

            const shortMessage =
                `🌟 *DOCTOR EG | إشعار حجز جديد*\n` +
                `د. ${doctorName}\n` +
                `👤 المريض: ${patientName}\n` +
                `📞 موبايل المريض: ${patientMobile}\n` +
                `📅 التاريخ: ${bookingDate}` +
                `${bookingTime ? `\n⏰ الموعد: ${bookingTime}` : ''}\n` +
                `https://www.doctoreg.online/`;

            return `https://wa.me/${phone}?text=${encodeURIComponent(shortMessage)}`;
        };

        const clinicWaPhone = formatWhatsAppPhone(doctorInfo?.mobile);
        const personalWaPhone = formatWhatsAppPhone(doctorInfo?.personal_mobile);

        const whatsappButtons = [];
        if (clinicWaPhone) {
            whatsappButtons.push({
                text: '📲 إرسال لواتساب العيادة',
                url: buildWhatsAppUrl(clinicWaPhone)
            });
        }
        if (personalWaPhone && personalWaPhone !== clinicWaPhone) {
            whatsappButtons.push({
                text: '📱 واتساب الطبيب الشخصي',
                url: buildWhatsAppUrl(personalWaPhone)
            });
        }

        const telegramPayload = {
            chat_id: chatId,
            text: message,
            parse_mode: 'Markdown',
            ...(whatsappButtons.length > 0 && {
                reply_markup: {
                    inline_keyboard: [whatsappButtons]
                }
            })
        };

     const sendTelegramRequest = async (payloadBody) => {
            let lastError = null;

            for (let attempt = 1; attempt <= 3; attempt++) {
                try {
                    const response = await axios.post(
                        `https://api.telegram.org/bot${token}/sendMessage`,
                        payloadBody,
                        { timeout: 10000 }
                    );

                    const result = response.data;
                    if (!result?.ok) {
                        const apiErr = new Error(
                            result?.description || 'فشل إرسال رسالة Telegram'
                        );
                        apiErr.isTelegramApiError = true;
                        throw apiErr;
                    }

                    return result;
                } catch (attemptErr) {
                    lastError = attemptErr;
                    const tgDesc = attemptErr.response?.data?.description;

                    if (attemptErr.isTelegramApiError || tgDesc) {
                        const apiErr = new Error(tgDesc || attemptErr.message);
                        apiErr.isTelegramApiError = true;
                        throw apiErr;
                    }

                    console.warn(
                        `⚠️ محاولة إرسال Telegram رقم ${attempt} فشلت (${attemptErr.code || attemptErr.message})`
                    );

                    if (attempt < 3) {
                        await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
                    }
                }
            }

            throw lastError;
        };
        try {
            await sendTelegramRequest(telegramPayload);
        } catch (primaryErr) {
            if (primaryErr.isTelegramApiError) {
                console.warn('⚠️ إعادة إرسال تنبيه Telegram بدون زراير/تنسيق:', primaryErr.message);
                await sendTelegramRequest({
                    chat_id: chatId,
                    text: message
                });
            } else {
                throw primaryErr;
            }
        }

        console.log(
            `✅ تم إرسال تنبيه الحجز للطبيب #${doctorId || 'غير محدد'}`
        );

    } catch (err) {

        console.error(
            '❌ فشل إرسال تنبيه Telegram بعد 3 محاولات:',
            err.cause?.code || err.message
        );

    }
};

app.post('/api/save-token', async (req, res) => {
    const { doctorId, fcmToken } = req.body;
    try {
        await pool.query(
            'UPDATE doctors SET fcm_token = $1 WHERE id = $2',
            [fcmToken, doctorId]
        );
        res.status(200).json({ message: "تم تحديث التوكن بنجاح" });
    } catch (err) {
        console.error("خطأ في حفظ التوكن:", err);
        res.status(500).json({ error: "فشل حفظ التوكن" });
    }
});

 
app.patch('/update-appointment/:id', async (req, res) => {
    try {
        const { status } = req.body;
        await pool.query('UPDATE appointments SET status = $1 WHERE id = $2', [status, req.params.id]);
        res.json({ message: "تم تحديث الحالة بنجاح" });
    } catch (err) {
        console.error("❌ خطأ تحديث الحالة:", err.message);
        res.status(500).json({ error: "فشل التحديث" });
    }
});

app.get('/appointments', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM appointments ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error("❌ خطأ جلب كل الحجوزات:", err.message);
        res.status(500).json({ error: "فشل جلب الحجوزات العامة" });
    }
});

// --- 4. تشغيل السيرفر ---
const PORT = process.env.PORT || 5000;

cron.schedule('0 * * * *', async () => {
    console.log('--- جاري تحديث الحجوزات التي تجاوزت 48 ساعة ---');
    try {
        const query = `
            UPDATE appointments 
            SET status = 'completed' 
            WHERE status = 'pending' 
            AND booking_date < NOW() - INTERVAL '48 hours'
        `;
        const result = await pool.query(query);
        if (result.rowCount > 0) {
            console.log(`✅ تم تحديث ${result.rowCount} حجز تلقائياً.`);
        }
    } catch (err) {
        console.error('❌ خطأ في نظام التحديث التلقائي:', err.message);
    }
});
// --- 5. نظام الاستشارات الطبية (تم تعريفهم مرة واحدة فقط) ---

// =========================================================
// 🩺 استقبال استفسار جديد من صفحة "احكي أعراضك"
// =========================================================
// =========================================================================
// --- 5. نظام الاستشارات الطبية المتكامل (القديم + الجديد "احكي أعراضك") ---
// =========================================================================

// 1️⃣ استقبال استفسار جديد (متوافق مع صفحتك الشخصية القديمة ومع صفحة الأعراض الجديدة)
app.post('/api/consultations', (req, res) => {

  consultationUpload(req, res, async (uploadError) => {

    if (uploadError) {
      return res.status(400).json({
        success: false,
        error: uploadError.message
      });
    }

    const { name, phone, question } = req.body || {};
    const files = req.files || [];

    if (typeof question !== 'string' || !question.trim()) {
      return res.status(400).json({
        success: false,
        error: 'من فضلك اكتب الأعراض أو الاستفسار أولاً.'
      });
    }

    if (question.length > 10000) {
      return res.status(400).json({
        success: false,
        error: 'نص الاستفسار طويل جدًا'
      });
    }

    if (files.some(f => !validConsultationImage(f.buffer))) {
      return res.status(400).json({
        success: false,
        error: 'إحدى الصور غير صالحة'
      });
    }

    const uploadedIds = [];

    try {
      for (const file of files) {
        const imageId = await uploadPrivateConsultationImage(
          file.buffer
        );
        uploadedIds.push(imageId);
      }

      const newRecord = {
        name: typeof name === 'string'
          ? name.trim().slice(0, 200) || 'مستخدم دكتور EG'
          : 'مستخدم دكتور EG',

        phone: typeof phone === 'string'
          ? phone.trim().slice(0, 30)
          : '',

        question: question.trim(),
        answer: '',
        status: 'pending',
        image_urls: uploadedIds
      };

      const { data, error } = await supabase
        .from('consultations')
        .insert([newRecord])
        .select('id, name, phone, question')
        .single();

      if (error) throw error;

      // تنبيه Telegram باستخدام متغيرات البيئة
      try {
        if (process.env.TELEGRAM_BOT_TOKEN &&
            process.env.TELEGRAM_CHAT_ID) {

          await axios.post(
            `https://api.telegram.org/bot${process.env.TELEGRAM_BOT_TOKEN}/sendMessage`,
            {
              chat_id: process.env.TELEGRAM_CHAT_ID,
              text:
                `🩺 استشارة طبية جديدة\n\n` +
                `الاسم: ${data.name}\n` +
                `الموبايل: ${data.phone}\n` +
                `الاستفسار: ${data.question}\n` +
                `صور الأشعة: ${uploadedIds.length}\n\n` +
                `يرجى فتح لوحة الإدارة للرد.`
            }
          );
        }
      } catch (telegramError) {
        console.warn(
          'فشل تنبيه Telegram:',
          telegramError.message
        );
      }

      return res.status(201).json({
        success: true,
        message: 'تم استلام استفسارك بنجاح',
        consultation_id: data.id,
        images_count: uploadedIds.length
      });

    } catch (error) {
      console.error('فشل حفظ الاستشارة:', error.message);

      // تنظيف الصور لو فشل الحفظ
      await Promise.allSettled(
        uploadedIds.map(id =>
          cloudinary.uploader.destroy(id, {
            resource_type: 'image',
            type: 'upload'
          })
        )
      );

      return res.status(500).json({
        success: false,
        error: 'تعذر إرسال الاستشارة، حاول مرة أخرى'
      });
    }
  });
});

// 2️⃣ جلب الاستشارات المنشورة للعامة لصفحة SymptomsPage و QandA
// ==================================================
// 🩺 الاستشارات المنشورة للعامة - بدون بيانات خاصة
// ==================================================

app.get('/api/consultations/answered', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('consultations')
      .select(`
        id,
        question,
        answer,
        specialty,
        doctor_id,
        created_at
      `)
      .eq('status', 'answered')
      .eq('is_published', true)
      .order('created_at', { ascending: false });

    if (error) throw error;

   const consultationsWithImages = (data || []).map(item => ({
  ...item,

  image_display_urls: (item.image_urls || []).map(publicId =>
    cloudinary.url(publicId, {
      secure: true,
      resource_type: 'image',
     type: 'upload'
    })
  )
}));

res.json(consultationsWithImages);

  } catch (error) {
    console.error(
      '❌ خطأ تحميل الاستشارات المنشورة:',
      error.message
    );

    res.status(500).json({
      error: 'فشل تحميل الاستشارات'
    });
  }
});

// 3️⃣ 🌟 [المسار المفقود الذي تسبب في المشكلة]: جلب كاااافة الاستشارات لصفحة الأدمن
app.get('/api/admin/consultations', requireAdmin, async (req, res) => {
    try {
        console.log("🔄 جاري جلب كافة الاستشارات للوحة الإدارة...");
        const { data, error } = await supabase
            .from('consultations')
            .select('*')
            .order('id', { ascending: false });

        if (error) {
            console.error("❌ خطأ Supabase في جلب استشارات الأدمن:", error.message);
            throw error;
        }

        console.log(`✅ تم جلب (${data?.length || 0}) استشارة للأدمن`);
        res.json(data || []);
    } catch (err) {
        console.error("❌ خطأ شامل في جلب استشارات الأدمن:", err);
        res.status(500).json({ error: "فشل جلب الاستشارات للأدمن" });
    }
});

// 4️⃣ تحديث والرد على الاستشارة من لوحة الإدارة (نسخة موحدة وشاملة بدون تكرار)
app.put('/api/admin/consultations/:id', requireAdmin, async (req, res) => {
    const consultationId = parseInt(req.params.id);
    const { answer, status, specialty, doctor_id, is_published } = req.body;

    if (isNaN(consultationId)) {
        return res.status(400).json({ error: "معرف الاستشارة غير صحيح" });
    }

    try {
        // تجهيز بيانات التحديث الأساسية التي تضمن النجاح دائماً
        const updatePayload = {
            answer: answer || '',
            status: status || 'pending'
        };

        // إذا كانت الحقول الجديدة متوفرة نمررها
        if (specialty !== undefined) updatePayload.specialty = specialty;
        if (doctor_id !== undefined) updatePayload.doctor_id = doctor_id ? parseInt(doctor_id) : null;
        if (is_published !== undefined) updatePayload.is_published = Boolean(is_published);

        const { data, error } = await supabase
            .from('consultations')
            .update(updatePayload)
            .eq('id', consultationId)
            .select();

        if (error) {
            console.error("❌ خطأ Supabase أثناء تحديث الاستشارة:", error.message);
            // محاولة احتياطية بالحقول الأساسية فقط (في حال لم تكن الأعمدة الجديدة مضافة في Supabase بعد)
            const fallback = await supabase
                .from('consultations')
                .update({ answer: answer || '', status: status || 'pending' })
                .eq('id', consultationId)
                .select();
            
            if (fallback.error) throw fallback.error;
            return res.json({ success: true, message: "تم تحديث الاستشارة بنجاح", updatedData: fallback.data[0] });
        }

        console.log(`✅ تم تحديث الاستشارة #${consultationId} بنجاح`);
        res.json({ success: true, message: "تم تحديث الاستشارة بنجاح!", updatedData: data[0] });

    } catch (err) {
        console.error("❌ فشل تحديث الاستشارة:", err.message);
        res.status(500).json({ error: "فشل تحديث الاستشارة", details: err.message });
    }
});

app.post('/talkjs-webhook', async (req, res) => {
    const event = req.body;
    const sender = event.data.sender;
    const participants = event.data.conversation.participants;
    const participantIds = Object.keys(participants);
    const receiverId = participantIds.find(id => id !== sender.id);

    console.log(`🔎 تفاصيل الحدث: المرسل=${sender.id}, المستقبل=${receiverId}`);

    try {
        // 1. محاولة البحث كطبيب (كما طلبت، لم نغير أي شيء هنا)
        const docRes = await pool.query('SELECT fcm_token FROM doctors WHERE id = $1', [receiverId]);
        
        if (docRes.rows.length > 0) {
            console.log("✅ المستقبل هو طبيب، جاري الإرسال...");
            await getMessaging().send({ 
                notification: { title: "رسالة جديدة", body: event.data.message.text }, 
                token: docRes.rows[0].fcm_token 
            });
        } 
        // 2. البحث كمريض (هنا التعديل للبحث في جدول المرضى الجديد)
        else {
            console.log(`🔍 المستقبل ليس طبيب (ID: ${receiverId})، جاري البحث في جدول المرضى...`);
            
            // البحث باستخدام الـ ID (إذا كنت ترسل الـ ID الرقمي لـ TalkJS) 
            // أو استخدم mobile = $1 إذا كنت ترسل رقم الموبايل
           // التعديل هنا: البحث باستخدام الـ mobile بدلاً من الـ id
const patientRes = await pool.query('SELECT fcm_token FROM patients WHERE mobile = $1 AND fcm_token IS NOT NULL LIMIT 1', [receiverId]);
            if (patientRes.rows.length > 0) {
                console.log("✅ المستقبل مريض (تم العثور عليه في جدول المرضى)، جاري الإرسال...");
                await getMessaging().send({ 
                    notification: { title: "رسالة جديدة", body: event.data.message.text }, 
                    token: patientRes.rows[0].fcm_token 
                });
            } else {
                console.log("❌ لم يتم العثور على المستقبل في جدول المرضى!");
            }
        }
    } catch (err) {
        console.error("❌ خطأ في الإرسال:", err);
    }

    res.status(200).send('OK');
});


// ⏰ ٢. نظام التذكير التلقائي اليومي بجدول المواعيد (الساعة 10:00 صباحاً بتوقيت مصر)
// ==========================================================

cron.schedule('0 12 * * *', async () => {
    console.log("--- ⏰ [cron] بدء فحص وإرسال تذكيرات المواعيد لليوم الحالي ---");

    const egyptDate = new Date().toLocaleString("en-CA", { timeZone: "Africa/Cairo" }).split(",")[0];
    
    try {
        // استعلام شامل يجلب كافة البيانات المطلوبة
        const query = `
            SELECT a.id, a.patient_name, a.fcm_token, a.booking_date, d.name as doctor_name
            FROM appointments a
            LEFT JOIN doctors d ON a.doctor_id = d.id
            WHERE a.status = 'pending' 
              AND a.fcm_token IS NOT NULL 
              AND a.fcm_token != ''
              AND TO_CHAR(a.booking_date, 'YYYY-MM-DD') = '${egyptDate}'
        `;

        const { rows } = await pool.query(query);
        console.log(`🔍 تم العثور على (${rows.length}) حجوزات تستحق التذكير.`);

        for (const row of rows) {
            try {
                // 1. تنسيق الوقت
                const timeString = row.booking_date ? new Date(row.booking_date).toLocaleTimeString('ar-EG', {
                    hour: '2-digit', minute: '2-digit', hour12: true
                }) : '';

                // 2. تجهيز الرسالة
                const message = {
                    token: row.fcm_token,
                    notification: {
                        title: '⏰ تذكير بموعد حجزك اليوم',
                        body: `عزيزي ${row.patient_name}، نذكرك بموعد حجزك اليوم بالعيادة مع دكتور ${row.doctor_name || 'الأخصائي'}. يسعدنا حضورك في الموعد المحدد!`
                    },
                    data: {
                        type: 'APPOINTMENT_REMINDER',
                        appointment_id: String(row.id),
                        click_action: 'FLUTTER_NOTIFICATION_CLICK'
                    },
                    android: {
                        priority: 'high',
                        notification: { channelId: 'high_importance_channel', sound: 'default' }
                    },
                    apns: {
                        payload: { aps: { sound: 'default', badge: 1 } }
                    }
                };

                // 3. الإرسال (باستخدام دالة getMessaging المعتمدة)
                await getMessaging().send(message);
                console.log(`✅ تم إرسال تذكير ناجح للمريض: ${row.patient_name}`);
                
            } catch (err) {
                console.error(`❌ فشل إرسال التذكير للمريض ${row.patient_name}:`, err.message);
            }
        }
    } catch (error) {
        console.error("❌ خطأ جماعي في وظيفة كرون جوب التذكير التلقائي:", error.message);
    }
}, {
    scheduled: true,
    timezone: "Africa/Cairo"
});

// ==========================================================
// 📰 كل يوم معلومة - جلب المقالات الطبية المنشورة
// ==========================================================

// المقالات العامة - كل يوم معلومة
app.get('/api/medical-articles', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                id,
                title,
                slug,
                summary,
                specialty,
                image_url,
                author_name,
                published_at
            FROM medical_articles
            WHERE status = 'published'
            
            ORDER BY published_at DESC NULLS LAST, id DESC
        `);

        res.json({
            success: true,
            articles: result.rows
        });

    } catch (error) {
        console.error('❌ خطأ جلب المقالات:', error.message);

        res.status(500).json({
            success: false,
            error: 'فشل تحميل المقالات الطبية'
        });
    }
});

// ==========================================================
// 🧠 بروفايل د. أيمن - جلب مقالات Neuro
// ==========================================================

app.get('/api/doctor-articles', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT
                id,
                title,
                slug,
                summary,
                specialty,
                image_url,
                author_name,
                published_at
            FROM medical_articles
            WHERE status = 'published'
              AND article_type = 'neuro'
            ORDER BY published_at DESC NULLS LAST, id DESC
        `);

        res.json({
            success: true,
            articles: result.rows
        });

    } catch (error) {
        console.error('❌ خطأ جلب مقالات الطبيب:', error.message);

        res.status(500).json({
            success: false,
            error: 'فشل تحميل مقالات الطبيب'
        });
    }
});

// ==========================================================
// 📰 كل يوم معلومة - جلب مقال منشور واحد
// ==========================================================

app.get('/api/medical-articles/:slug', async (req, res) => {
    try {
        const { slug } = req.params;

      

const result = await pool.query(
    `SELECT
        id, title, slug, summary, content,
        specialty, related_specialties,
        article_type,
        image_url, author_name,
        reviewer_name, sources, seo_title,
        seo_description, published_at, updated_at
     FROM medical_articles
     WHERE slug = $1 AND status = 'published'
     LIMIT 1`,
    [slug]
);



        if (result.rows.length === 0) {
            return res.status(404).json({
                success: false,
                error: 'المقال غير موجود أو لم يتم نشره بعد'
            });
        }

        res.json({
            success: true,
            article: result.rows[0]
        });

    } catch (error) {
        console.error('❌ خطأ جلب المقال:', error.message);

        res.status(500).json({
            success: false,
            error: 'فشل تحميل المقال'
        });
    }
});

// ==========================================================
// 💬 تعليقات المقالات الطبية (جلب + نشر فوري + رد وحذف للأدمن)
// ==========================================================

app.get('/api/medical-articles/:slug/comments', async (req, res) => {
  try {
    const { slug } = req.params;
    const articleRes = await pool.query(
      `SELECT id FROM medical_articles WHERE slug = $1 AND status = 'published' LIMIT 1`,
      [slug]
    );

    if (articleRes.rows.length === 0) {
      return res.json({ success: true, comments: [] });
    }

    const commentsRes = await pool.query(
      `SELECT id, article_id, author_name, comment, admin_reply, admin_reply_at, created_at
       FROM article_comments
       WHERE article_id = $1
       ORDER BY created_at DESC, id DESC`,
      [articleRes.rows[0].id]
    );

    return res.json({ success: true, comments: commentsRes.rows });
  } catch (error) {
    console.error('❌ خطأ جلب تعليقات المقال:', error.message);
    return res.status(500).json({ success: false, error: 'فشل تحميل التعليقات' });
  }
});

app.post('/api/medical-articles/:slug/comments', async (req, res) => {
  try {
    const { slug } = req.params;
    const cleanName = String(req.body?.author_name || '').trim();
    const cleanComment = String(req.body?.comment || '').trim();

    if (cleanName.length < 2) {
      return res.status(400).json({ success: false, error: 'يرجى كتابة الاسم (حرفين على الأقل)' });
    }
    if (cleanComment.length < 3) {
      return res.status(400).json({ success: false, error: 'يرجى كتابة تعليق لا يقل عن 3 أحرف' });
    }
    if (cleanName.length > 80 || cleanComment.length > 1500) {
      return res.status(400).json({ success: false, error: 'النص أطول من الحد المسموح' });
    }

    const articleRes = await pool.query(
      `SELECT id, title FROM medical_articles WHERE slug = $1 AND status = 'published' LIMIT 1`,
      [slug]
    );

    if (articleRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'المقال غير موجود' });
    }

    const inserted = await pool.query(
      `INSERT INTO article_comments (article_id, author_name, comment)
       VALUES ($1, $2, $3)
       RETURNING id, article_id, author_name, comment, admin_reply, admin_reply_at, created_at`,
      [articleRes.rows[0].id, cleanName, cleanComment]
    );

    res.status(201).json({
      success: true,
      message: 'تم نشر تعليقك بنجاح',
      comment: inserted.rows[0]
    });

    // إشعار تليجرام اختياري للإدارة عند وصول تعليق جديد
    try {
      const botToken = process.env.TELEGRAM_BOT_TOKEN;
      const chatId = process.env.TELEGRAM_CHAT_ID;
      if (botToken && chatId) {
        await axios.post(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          chat_id: chatId,
          text:
            `💬 تعليق جديد على مقال:\n` +
            `📰 ${articleRes.rows[0].title}\n` +
            `👤 الاسم: ${cleanName}\n` +
            `📝 التعليق: ${cleanComment}`
        });
      }
    } catch (tgErr) {
      console.warn('⚠️ تعذر إرسال تنبيه تليجرام لتعليق المقال:', tgErr.message);
    }
  } catch (error) {
    console.error('❌ خطأ إضافة تعليق:', error.message);
    return res.status(500).json({ success: false, error: 'تعذر نشر التعليق' });
  }
});

app.get('/api/admin/article-comments', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        c.id,
        c.article_id,
        c.author_name,
        c.comment,
        c.admin_reply,
        c.admin_reply_at,
        c.created_at,
        a.title AS article_title,
        a.slug AS article_slug
      FROM article_comments c
      INNER JOIN medical_articles a ON a.id = c.article_id
      ORDER BY (c.admin_reply IS NULL OR BTRIM(c.admin_reply) = '') DESC, c.created_at DESC, c.id DESC
    `);

    return res.json({ success: true, comments: result.rows });
  } catch (error) {
    console.error('❌ خطأ جلب تعليقات الإدارة:', error.message);
    return res.status(500).json({ success: false, error: 'فشل تحميل تعليقات المقالات' });
  }
});

app.put('/api/admin/article-comments/:commentId/reply', requireAdmin, async (req, res) => {
  try {
    const commentId = Number(req.params.commentId);
    if (!Number.isInteger(commentId) || commentId <= 0) {
      return res.status(400).json({ success: false, error: 'معرّف التعليق غير صحيح' });
    }

    const cleanReply = String(req.body?.reply || '').trim();
    if (cleanReply.length > 1500) {
      return res.status(400).json({ success: false, error: 'الرد طويل جداً' });
    }

    const result = await pool.query(
      `UPDATE article_comments
       SET
         admin_reply = NULLIF($1, ''),
         admin_reply_at = CASE WHEN NULLIF($1, '') IS NULL THEN NULL ELSE NOW() END
       WHERE id = $2
       RETURNING id, article_id, author_name, comment, admin_reply, admin_reply_at, created_at`,
      [cleanReply, commentId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'التعليق غير موجود' });
    }

    return res.json({ success: true, comment: result.rows[0] });
  } catch (error) {
    console.error('❌ خطأ الرد على تعليق المقال:', error.message);
    return res.status(500).json({ success: false, error: 'فشل حفظ الرد' });
  }
});

app.delete('/api/admin/article-comments/:commentId', requireAdmin, async (req, res) => {
  try {
    const commentId = Number(req.params.commentId);
    if (!Number.isInteger(commentId) || commentId <= 0) {
      return res.status(400).json({ success: false, error: 'معرّف التعليق غير صحيح' });
    }

    const result = await pool.query(
      `DELETE FROM article_comments WHERE id = $1 RETURNING id`,
      [commentId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'التعليق غير موجود' });
    }

    return res.json({ success: true, deletedId: commentId });
  } catch (error) {
    console.error('❌ خطأ حذف تعليق المقال:', error.message);
    return res.status(500).json({ success: false, error: 'فشل حذف التعليق' });
  }
});
 // ==========================================================
 // 🖼️ كل يوم معلومة - رفع صورة المقال إلى Cloudinary
 // ==========================================================

 const articleImageUpload = multer({
   storage: multer.memoryStorage(),
   limits: { fileSize: 5 * 1024 * 1024 },
   fileFilter: (req, file, cb) => {
     const allowed = ['image/jpeg', 'image/png', 'image/webp'];

     if (!allowed.includes(file.mimetype)) {
       return cb(new Error('نوع الصورة غير مسموح'));
     }

     cb(null, true);
   }
 }).single('image');

 app.post('/api/admin/medical-articles/upload-image', requireAdmin, (req, res) => {
   articleImageUpload(req, res, async (uploadError) => {
     if (uploadError) {
       return res.status(400).json({
         success: false,
         error: uploadError.message
       });
     }

     if (!req.file) {
       return res.status(400).json({
         success: false,
         error: 'لم يتم اختيار صورة'
       });
     }

     try {
       const imageUrl = await uploadBufferToCloudinary(
         req.file.buffer,
         'medical-articles'
       );

       return res.json({
         success: true,
         image_url: imageUrl
       });

     } catch (error) {
       console.error('❌ خطأ رفع صورة المقال:', error.message);

       return res.status(500).json({
         success: false,
         error: 'فشل رفع الصورة إلى Cloudinary'
       });
     }
   });
 });

 const consultationImagesUpload = multer({
    storage: multer.memoryStorage(),

    limits: {
        fileSize: 5 * 1024 * 1024,
        files: 3
    },

    fileFilter: (req, file, cb) => {
        const allowed = [
            'image/jpeg',
            'image/png',
            'image/webp'
        ];

        if (!allowed.includes(file.mimetype)) {
            return cb(new Error(
                'يسمح فقط بصور JPG أو PNG أو WebP'
            ));
        }

        cb(null, true);
    }
}).array('images', 3);
 
 // ==========================================================
 // 📰 كل يوم معلومة - حفظ ونشر المقال مع صورته
 // ==========================================================


function parseRelatedSpecialties(value) {
  let specialties = [];

  try {
    specialties = typeof value === 'string'
      ? JSON.parse(value)
      : (value ?? []);
  } catch {
    throw new Error('صيغة التخصصات المختارة غير صحيحة');
  }

  if (
    !Array.isArray(specialties) ||
    specialties.length > 2 ||
    specialties.some(
      s => typeof s !== 'string' || !s.trim()
    ) ||
    new Set(specialties.map(s => s.trim())).size !== specialties.length
  ) {
    throw new Error('يجب اختيار تخصصين مختلفين كحد أقصى');
  }

  return specialties.map(s => s.trim());
}


 app.post('/api/admin/medical-articles', requireAdmin, (req, res) => {

   articleImageUpload(req, res, async (uploadError) => {

     if (uploadError) {
       return res.status(400).json({
         success: false,
         error: uploadError.message
       });
     }

     try {
      const {
    title, slug, summary, content,
    specialty, author_name, reviewer_name,
    sources, seo_title, seo_description,
    status, related_specialties, article_type
} = req.body;
const articleType = article_type === 'neuro'
    ? 'neuro'
    : 'general';

       if (!title?.trim() || !slug?.trim() || !content?.trim()) {
         return res.status(400).json({
           success: false,
           error: 'عنوان المقال والرابط والمحتوى مطلوبون'
         });
       }

       const cleanSlug = slug.trim().toLowerCase();

       if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) {
         return res.status(400).json({
           success: false,
           error: 'رابط المقال غير صحيح'
         });
       }
       let relatedSpecialties;

try {
  relatedSpecialties = parseRelatedSpecialties(related_specialties);
} catch (err) {
  return res.status(400).json({
    success: false,
    error: err.message
  });
}
       const articleStatus =
         status === 'published' ? 'published' : 'draft';

       // التأكد من عدم وجود مقال بنفس الرابط
       const existing = await pool.query(
         'SELECT id FROM medical_articles WHERE slug = $1',
         [cleanSlug]
       );

       if (existing.rows.length > 0) {
         return res.status(409).json({
           success: false,
           error: 'يوجد مقال بنفس الرابط بالفعل'
         });
       }

       // رفع الصورة إلى Cloudinary
       let imageUrl = null;

       if (req.file) {
         imageUrl = await uploadBufferToCloudinary(
           req.file.buffer,
           'medical-articles'
         );
       }

       // حفظ المقال في Supabase

const result = await pool.query(
  `INSERT INTO medical_articles (
    title, slug, summary, content, specialty,
    image_url, author_name, reviewer_name,
    sources, seo_title, seo_description,
    status, published_at, related_specialties, article_type
  )
  VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9, $10, $11,
    $12, $13, $14::text[], $15
  )
  RETURNING id, title, slug, status, image_url,
            related_specialties`,
  [
    title.trim(),
    cleanSlug,
    summary || null,
    content.trim(),
    specialty || null,
    imageUrl,
    author_name || null,
    reviewer_name || null,
    sources || null,
    seo_title || null,
    seo_description || null,
    articleStatus,
    articleStatus === 'published' ? new Date() : null,
    relatedSpecialties,
    articleType
  ]
);


       return res.status(201).json({
         success: true,
         message: articleStatus === 'published'
           ? 'تم نشر المقال بنجاح'
           : 'تم حفظ المقال كمسودة',
         article: result.rows[0]
       });

     } catch (error) {
       console.error('❌ خطأ حفظ المقال:', error);

       return res.status(500).json({
         success: false,
         error: 'فشل حفظ المقال أو رفع الصورة'
       });
     }

   });

 });


 // ==========================================================
 // 📰 كل يوم معلومة - جلب جميع المقالات للإدارة
 // ==========================================================

 app.get('/api/admin/medical-articles', requireAdmin, async (req, res) => {
   try {
    
const result = await pool.query(`
  SELECT
    id, title, slug, summary, content, specialty,
    related_specialties,
    image_url, author_name, reviewer_name,
    sources, seo_title, seo_description,
    status, article_type, published_at, created_at, updated_at
  FROM medical_articles
  ORDER BY created_at DESC, id DESC
`);


     res.json({
       success: true,
       articles: result.rows
     });

   } catch (error) {
     console.error('❌ خطأ جلب مقالات الإدارة:', error.message);

     res.status(500).json({
       success: false,
       error: 'فشل تحميل مقالات الإدارة'
     });
   }
 });


// ==========================================================
// 📰 كل يوم معلومة - تعديل مقال موجود
// ==========================================================

app.put('/api/admin/medical-articles/:id', requireAdmin, (req, res) => {
  articleImageUpload(req, res, async (uploadError) => {
    if (uploadError) {
      return res.status(400).json({
        success: false,
        error: uploadError.message
      });
    }

    try {
      const articleId = Number(req.params.id);

      if (!Number.isSafeInteger(articleId) || articleId <= 0) {
        return res.status(400).json({
          success: false,
          error: 'رقم المقال غير صحيح'
        });
      }

      const {
        title, slug, summary, content, specialty,
        author_name, reviewer_name, sources,
        seo_title, seo_description, status,
        related_specialties, article_type
      } = req.body || {};

      if (!title?.trim() || !slug?.trim() || !content?.trim()) {
        return res.status(400).json({
          success: false,
          error: 'عنوان المقال والرابط والمحتوى مطلوبون'
        });
      }

    
const cleanSlug = slug.trim().toLowerCase();

if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(cleanSlug)) {
  return res.status(400).json({
    success: false,
    error: 'رابط المقال غير صحيح'
  });
}

// ✅ تجهيز التخصصات المختارة من لوحة الأدمن
let relatedSpecialties;

try {
  relatedSpecialties = parseRelatedSpecialties(related_specialties);
} catch (err) {
  return res.status(400).json({
    success: false,
    error: err.message
  });
}

const current = await pool.query(
  'SELECT id, image_url, published_at FROM medical_articles WHERE id = $1',
  [articleId]
);


      if (current.rows.length === 0) {
        return res.status(404).json({
          success: false,
          error: 'المقال غير موجود'
        });
      }

      const articleStatus = status === 'published' ? 'published' : 'draft';
      const articleType = article_type === 'neuro'
    ? 'neuro'
    : 'general';
      let imageUrl = current.rows[0].image_url;

      if (req.file) {
        imageUrl = await uploadBufferToCloudinary(
          req.file.buffer,
          'medical-articles'
        );
      }

     
const result = await pool.query(
  `UPDATE medical_articles SET
    title = $1,
    slug = $2,
    summary = $3,
    content = $4,
    specialty = $5,
    image_url = $6,
    author_name = $7,
    reviewer_name = $8,
    sources = $9,
    seo_title = $10,
    seo_description = $11,
    status = $12,
    published_at = CASE
      WHEN $12 = 'published'
      THEN COALESCE(published_at, NOW())
      ELSE published_at
    END,
    related_specialties = $14::text[],
    article_type = $15
  WHERE id = $13
RETURNING id, title, slug, status, image_url,
          related_specialties, article_type`,
  [
    title.trim(),
    cleanSlug,
    summary || null,
    content.trim(),
    specialty || null,
    imageUrl,
    author_name || null,
    reviewer_name || null,
    sources || null,
    seo_title || null,
    seo_description || null,
    articleStatus,
    articleId,
    relatedSpecialties,
    articleType
  ]
);


      res.json({
        success: true,
        article: result.rows[0]
      });

    } catch (error) {
      console.error('❌ خطأ تعديل المقال:', error.message);

      res.status(error.code === '23505' ? 409 : 500).json({
        success: false,
        error: error.code === '23505'
          ? 'رابط المقال مستخدم بالفعل'
          : 'فشل تعديل المقال'
      });
    }
  });
});


// ==========================================================
// 🗑️ كل يوم معلومة - حذف مقال
// ==========================================================

app.delete('/api/admin/medical-articles/:id', requireAdmin, async (req, res) => {
  try {
    const articleId = Number(req.params.id);

    if (!Number.isSafeInteger(articleId) || articleId <= 0) {
      return res.status(400).json({
        success: false,
        error: 'رقم المقال غير صحيح'
      });
    }

    const result = await pool.query(
      `DELETE FROM medical_articles
       WHERE id = $1
       RETURNING id, title, slug`,
      [articleId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'المقال غير موجود'
      });
    }

    return res.json({
      success: true,
      message: 'تم حذف المقال بنجاح',
      article: result.rows[0]
    });

  } catch (error) {
    console.error('❌ خطأ حذف المقال:', error.message);

    return res.status(500).json({
      success: false,
      error: 'فشل حذف المقال'
    });
  }
});

// ==========================================================
// 🧾 نظام المحاسبة - مسارات الفواتير
// ==========================================================

// إضافة عمود حالة المطالبة تلقائياً (افتراضياً: تمت المطالبة لكل فاتورة صادرة)
(async () => {
  try {
    await pool.query(`
      ALTER TABLE doctor_invoices
      ADD COLUMN IF NOT EXISTS is_claimed BOOLEAN NOT NULL DEFAULT TRUE
    `);
  } catch (err) {
    console.error('تنبيه إضافة عمود is_claimed:', err.message);
  }
})();

// 1) جلب الفواتير وحالة السداد
app.get('/api/accounting/invoices', requireAdmin, async (req, res) => {
  try {
    const doctorId = req.query.doctor_id
      ? Number(req.query.doctor_id)
      : null;

    const year = req.query.year
      ? Number(req.query.year)
      : null;

    const month = req.query.month
      ? Number(req.query.month)
      : null;

    if (
      (doctorId !== null && (!Number.isInteger(doctorId) || doctorId <= 0)) ||
      (year !== null && (!Number.isInteger(year) || year < 2000 || year > 2100)) ||
      (month !== null && (!Number.isInteger(month) || month < 1 || month > 12))
    ) {
      return res.status(400).json({
        success: false,
        error: 'بيانات البحث غير صحيحة'
      });
    }

    const result = await pool.query(`
      SELECT
        i.id,
        i.doctor_id,
        d.name AS doctor_name,
        i.invoice_year,
        i.invoice_month,
        i.invoice_total,
        i.status AS stored_status,
        i.issued_at,
        i.issued_by,
        i.notes,
        COALESCE(i.is_claimed, TRUE) AS is_claimed,

        COALESCE(p.paid_amount, 0) AS paid_amount,

        GREATEST(
          i.invoice_total - COALESCE(p.paid_amount, 0),
          0
        ) AS outstanding_amount,

        CASE
          WHEN i.status = 'void' THEN 'void'
          WHEN COALESCE(p.paid_amount, 0) >= i.invoice_total THEN 'paid'
          ELSE 'unpaid'
        END AS payment_status

      FROM doctor_invoices i

      LEFT JOIN doctors d
        ON d.id = i.doctor_id

      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(pa.allocated_amount), 0) AS paid_amount
        FROM payment_allocations pa
        INNER JOIN doctor_payments dp
          ON dp.id = pa.payment_id
        WHERE
          pa.invoice_id = i.id
          AND dp.status = 'confirmed'
      ) p ON TRUE

      WHERE
        ($1::INTEGER IS NULL OR i.doctor_id = $1)
        AND ($2::INTEGER IS NULL OR i.invoice_year = $2)
        AND ($3::INTEGER IS NULL OR i.invoice_month = $3)

      ORDER BY
        i.invoice_year DESC,
        i.invoice_month DESC,
        d.name ASC
    `, [doctorId, year, month]);

    return res.json({
      success: true,
      invoices: result.rows
    });

  } catch (error) {
    console.error('خطأ جلب الفواتير:', error.message);

    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء جلب الفواتير'
    });
  }
});

// 1.5) جلب آخر 6 فواتير للطبيب المسجل دخوله فقط (الأحدث أولاً)
app.get('/api/doctor/invoices', requireDoctor, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        i.id,
        i.doctor_id,
        i.invoice_year,
        i.invoice_month,
        i.invoice_total,
        i.status AS stored_status,
        i.issued_at,
        i.notes,

        COALESCE(p.paid_amount, 0) AS paid_amount,

        GREATEST(
          i.invoice_total - COALESCE(p.paid_amount, 0),
          0
        ) AS outstanding_amount,

        CASE
          WHEN i.status = 'void' THEN 'void'
          WHEN COALESCE(p.paid_amount, 0) >= i.invoice_total THEN 'paid'
          ELSE 'unpaid'
        END AS payment_status

      FROM doctor_invoices i

      LEFT JOIN LATERAL (
        SELECT
          COALESCE(SUM(pa.allocated_amount), 0) AS paid_amount
        FROM payment_allocations pa
        INNER JOIN doctor_payments dp
          ON dp.id = pa.payment_id
        WHERE
          pa.invoice_id = i.id
          AND dp.status = 'confirmed'
      ) p ON TRUE

      WHERE
        i.doctor_id = $1
        AND i.status <> 'void'

      ORDER BY
        i.invoice_year DESC,
        i.invoice_month DESC,
        i.issued_at DESC,
        i.id DESC

      LIMIT 6
    `, [req.doctorId]);

    return res.json({
      success: true,
      invoices: result.rows
    });
  } catch (error) {
    console.error('خطأ جلب فواتير الطبيب:', error.message);
    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء جلب الفواتير'
    });
  }
});
// 1.6) جلب تفاصيل فاتورة واحدة للطبيب المسجل دخوله لتحميلها PDF (الحجوزات المكتملة فقط)
app.get('/api/doctor/invoices/:invoiceId/details', requireDoctor, async (req, res) => {
  try {
    const invoiceId = Number(req.params.invoiceId);
    if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
      return res.status(400).json({ success: false, error: 'رقم الفاتورة غير صحيح' });
    }

    const invResult = await pool.query(`
      SELECT
        i.id,
        i.doctor_id,
        i.invoice_year,
        i.invoice_month,
        i.invoice_total,
        i.status AS stored_status,
        i.issued_at,
        i.notes,
        COALESCE(p.paid_amount, 0) AS paid_amount,
        GREATEST(i.invoice_total - COALESCE(p.paid_amount, 0), 0) AS outstanding_amount,
        CASE
          WHEN i.status = 'void' THEN 'void'
          WHEN COALESCE(p.paid_amount, 0) >= i.invoice_total THEN 'paid'
          ELSE 'unpaid'
        END AS payment_status
      FROM doctor_invoices i
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(pa.allocated_amount), 0) AS paid_amount
        FROM payment_allocations pa
        INNER JOIN doctor_payments dp ON dp.id = pa.payment_id
        WHERE pa.invoice_id = i.id AND dp.status = 'confirmed'
      ) p ON TRUE
      WHERE i.id = $1 AND i.doctor_id = $2 AND i.status <> 'void'
      LIMIT 1
    `, [invoiceId, req.doctorId]);

    if (invResult.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'الفاتورة غير موجودة' });
    }

    const invoice = invResult.rows[0];

    const docResult = await pool.query(`
      SELECT id, name, specialty, fee, city, area, mobile, personal_mobile
      FROM doctors
      WHERE id = $1
      LIMIT 1
    `, [req.doctorId]);

    const appsResult = await pool.query(`
      SELECT id, patient_name, booking_date, appointment_time, price, status
      FROM appointments
      WHERE doctor_id = $1
        AND LOWER(TRIM(COALESCE(status, ''))) = 'completed'
        AND EXTRACT(YEAR FROM booking_date) = $2
        AND EXTRACT(MONTH FROM booking_date) = $3
      ORDER BY booking_date ASC, id ASC
    `, [req.doctorId, Number(invoice.invoice_year), Number(invoice.invoice_month)]);

    return res.json({
      success: true,
      invoice,
      doctor: docResult.rows[0] || null,
      appointments: appsResult.rows
    });
  } catch (error) {
    console.error('خطأ جلب تفاصيل فاتورة الطبيب:', error.message);
    return res.status(500).json({ success: false, error: 'حدث خطأ أثناء جلب تفاصيل الفاتورة' });
  }
});

// 1.7) رفع نسخة PDF من الفاتورة على Cloudinary لإرفاق رابطها في واتساب
const invoicePdfUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (file.mimetype === 'application/pdf') return cb(null, true);
    cb(new Error('الملف يجب أن يكون بصيغة PDF فقط'));
  }
});

app.post(
  '/api/accounting/invoices/upload-pdf',
  requireAdmin,
  invoicePdfUpload.single('file'),
  async (req, res) => {
    try {
      if (!req.file || !req.file.buffer) {
        return res.status(400).json({ success: false, error: 'ملف PDF غير مرفق' });
      }

      const rawName = String(req.body?.filename || 'invoice')
        .replace(/[^a-zA-Z0-9_-]/g, '');
      const publicId = `${rawName || 'invoice'}_${Date.now()}.pdf`;

      const pdfUrl = await new Promise((resolve, reject) => {
        const uploadStream = cloudinary.uploader.upload_stream(
          {
            folder: 'invoices',
            resource_type: 'raw',
            public_id: publicId,
            overwrite: true
          },
          (error, result) => {
            if (error) return reject(error);
            resolve(result.secure_url);
          }
        );
        uploadStream.end(req.file.buffer);
      });

      return res.json({ success: true, url: pdfUrl });
    } catch (error) {
      console.error('خطأ رفع PDF الفاتورة:', error.message);
      return res.status(500).json({ success: false, error: 'فشل رفع ملف الفاتورة PDF' });
    }
  }
);

// 1.8) تحديث حالة المطالبة للفاتورة وحفظها في قاعدة البيانات
app.put('/api/accounting/invoices/:id/claim', requireAdmin, async (req, res) => {
  try {
    const invoiceId = Number(req.params.id);
    const isClaimed = Boolean(req.body?.is_claimed);

    if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
      return res.status(400).json({
        success: false,
        error: 'رقم الفاتورة غير صحيح'
      });
    }

    const result = await pool.query(
      `UPDATE doctor_invoices
       SET is_claimed = $1
       WHERE id = $2
       RETURNING id, is_claimed`,
      [isClaimed, invoiceId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        success: false,
        error: 'الفاتورة غير موجودة'
      });
    }

    return res.json({
      success: true,
      invoice: result.rows[0]
    });
  } catch (error) {
    console.error('خطأ تحديث حالة المطالبة:', error.message);
    return res.status(500).json({
      success: false,
      error: 'تعذر حفظ حالة المطالبة'
    });
  }
});

// 2) اعتماد فاتورة شهرية وحفظ قيمتها النهائية
app.post('/api/accounting/invoices/issue', requireAdmin, async (req, res) => {
  try {
    const {
      doctor_id,
      invoice_year,
      invoice_month,
      invoice_total,
      issued_by,
      notes
    } = req.body;

    const doctorId = Number(doctor_id);
    const year = Number(invoice_year);
    const month = Number(invoice_month);
    const amount = Number(invoice_total);

    if (!Number.isInteger(doctorId) || doctorId <= 0) {
      return res.status(400).json({
        success: false,
        error: 'رقم الطبيب غير صحيح'
      });
    }

    if (!Number.isInteger(year) || year < 2000 || year > 2100) {
      return res.status(400).json({
        success: false,
        error: 'السنة غير صحيحة'
      });
    }

    if (!Number.isInteger(month) || month < 1 || month > 12) {
      return res.status(400).json({
        success: false,
        error: 'الشهر غير صحيح'
      });
    }

    if (
      !Number.isFinite(amount) ||
      amount <= 0 ||
      Math.abs(amount * 100 - Math.round(amount * 100)) > 0.000001
    ) {
      return res.status(400).json({
        success: false,
        error: 'قيمة الفاتورة يجب أن تكون أكبر من صفر وبحد أقصى منزلتين عشريتين'
      });
    }

    const result = await pool.query(`
      INSERT INTO doctor_invoices (
        doctor_id,
        invoice_year,
        invoice_month,
        invoice_total,
        status,
        issued_at,
        issued_by,
        notes
      )
      VALUES ($1, $2, $3, $4, 'issued', NOW(), $5, $6)

      RETURNING *
    `, [
      doctorId,
      year,
      month,
      amount.toFixed(2),
      issued_by || null,
      notes || null
    ]);

    return res.status(201).json({
      success: true,
      message: 'تم اعتماد الفاتورة وحفظ قيمتها بنجاح',
      invoice: result.rows[0]
    });

  } catch (error) {
    console.error('خطأ اعتماد الفاتورة:', error.message);

    if (error.code === '23505') {
      return res.status(409).json({
        success: false,
        error: 'تم إصدار فاتورة لهذا الطبيب عن هذا الشهر من قبل'
      });
    }

    if (error.code === '23503') {
      return res.status(400).json({
        success: false,
        error: 'الطبيب المحدد غير موجود'
      });
    }

    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء اعتماد الفاتورة'
    });
  }
});

// ==========================================================
// 3) تسجيل دفعة مالية وربطها بفاتورة واحدة
// ==========================================================
app.post('/api/accounting/payments', requireAdmin, async (req, res) => {
  const {
    invoice_id,
    amount,
    payment_date,
    reference_number,
    notes,
    recorded_by
  } = req.body;

  const invoiceId = Number(invoice_id);
  const paymentAmount = Number(amount);

  // التحقق من رقم الفاتورة
  if (!Number.isInteger(invoiceId) || invoiceId <= 0) {
    return res.status(400).json({
      success: false,
      error: 'رقم الفاتورة غير صحيح'
    });
  }

  // التحقق من مبلغ التحويل
  if (
    !Number.isFinite(paymentAmount) ||
    paymentAmount <= 0 ||
    Math.abs(paymentAmount * 100 - Math.round(paymentAmount * 100)) > 0.000001
  ) {
    return res.status(400).json({
      success: false,
      error: 'مبلغ التحويل يجب أن يكون أكبر من صفر وبحد أقصى منزلتين عشريتين'
    });
  }

  // التحقق من التاريخ إذا تم إرساله
  if (payment_date && !/^\d{4}-\d{2}-\d{2}$/.test(payment_date)) {
    return res.status(400).json({
      success: false,
      error: 'تاريخ التحويل غير صحيح'
    });
  }

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // جلب الفاتورة وقفل سجلها أثناء تنفيذ عملية السداد
    const invoiceResult = await client.query(`
      SELECT id, doctor_id, invoice_total, status
      FROM doctor_invoices
      WHERE id = $1
      FOR UPDATE
    `, [invoiceId]);

    if (invoiceResult.rows.length === 0) {
      await client.query('ROLLBACK');

      return res.status(404).json({
        success: false,
        error: 'الفاتورة غير موجودة'
      });
    }

    const invoice = invoiceResult.rows[0];
    const invoiceTotal = Number(invoice.invoice_total);

    if (invoice.status === 'void') {
      await client.query('ROLLBACK');

      return res.status(400).json({
        success: false,
        error: 'لا يمكن تسجيل دفعة على فاتورة ملغاة'
      });
    }

    // التأكد من أن الفاتورة لم يتم سدادها من قبل
    const previousPayments = await client.query(`
      SELECT COALESCE(SUM(pa.allocated_amount), 0) AS paid_amount
      FROM payment_allocations pa
      INNER JOIN doctor_payments dp
        ON dp.id = pa.payment_id
      WHERE pa.invoice_id = $1
        AND dp.status = 'confirmed'
    `, [invoiceId]);

    const paidAmount = Number(previousPayments.rows[0].paid_amount);

    if (paidAmount >= invoiceTotal) {
      await client.query('ROLLBACK');

      return res.status(409).json({
        success: false,
        error: 'هذه الفاتورة مدفوعة بالفعل'
      });
    }

    // منع الدفعات الأقل من قيمة الفاتورة
    if (paymentAmount < invoiceTotal) {
      await client.query('ROLLBACK');

      return res.status(400).json({
        success: false,
        error: 'مبلغ التحويل يجب أن يساوي قيمة الفاتورة أو يزيد عليها'
      });
    }

    // لا نقبل وجود تخصيص سابق جزئي للفاتورة
    if (paidAmount > 0) {
      await client.query('ROLLBACK');

      return res.status(409).json({
        success: false,
        error: 'توجد حركة سداد سابقة على هذه الفاتورة، يرجى مراجعتها أولاً'
      });
    }

    // تسجيل مبلغ التحويل الفعلي
    const paymentResult = await client.query(`
      INSERT INTO doctor_payments (
        doctor_id,
        amount,
        payment_date,
        reference_number,
        notes,
        status,
        recorded_by
      )
      VALUES (
        $1,
        $2,
        COALESCE($3::DATE, CURRENT_DATE),
        $4,
        $5,
        'confirmed',
        $6
      )
      RETURNING *
    `, [
      invoice.doctor_id,
      paymentAmount.toFixed(2),
      payment_date || null,
      reference_number || null,
      notes || null,
      recorded_by || null
    ]);

    const payment = paymentResult.rows[0];

    // ربط الفاتورة بمبلغها فقط، حتى لو كان التحويل أكبر
    await client.query(`
      INSERT INTO payment_allocations (
        payment_id,
        invoice_id,
        allocated_amount
      )
      VALUES ($1, $2, $3)
    `, [
      payment.id,
      invoiceId,
      invoiceTotal.toFixed(2)
    ]);

    // تحديث حالة الفاتورة إلى مدفوعة بالكامل
    await client.query(`
      UPDATE doctor_invoices
      SET status = 'paid',
          updated_at = NOW()
      WHERE id = $1
    `, [invoiceId]);

    // تسجيل العملية في سجل المراجعة
    await client.query(`
      INSERT INTO accounting_audit_log (
        doctor_id,
        invoice_id,
        payment_id,
        action,
        old_value,
        new_value,
        reason,
        performed_by,
        performed_at
      )
      VALUES (
        $1,
        $2,
        $3,
        'payment_recorded',
        $4::JSONB,
        $5::JSONB,
        $6,
        $7,
        NOW()
      )
    `, [
      invoice.doctor_id,
      invoiceId,
      payment.id,
      JSON.stringify({
        invoice_status: invoice.status,
        paid_amount: 0
      }),
      JSON.stringify({
        invoice_status: 'paid',
        payment_amount: paymentAmount,
        allocated_amount: invoiceTotal
      }),
      'تسجيل دفعة كاملة للفاتورة',
      recorded_by || null
    ]);

    await client.query('COMMIT');

    return res.status(201).json({
      success: true,
      message: 'تم تسجيل الدفعة وسداد الفاتورة بالكامل بنجاح',
      payment,
      invoice: {
        id: invoiceId,
        status: 'paid',
        invoice_total: invoiceTotal
      }
    });

  } catch (error) {
    await client.query('ROLLBACK');

    console.error('خطأ تسجيل الدفعة:', error.message);

    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء تسجيل الدفعة'
    });

  } finally {
    client.release();
  }
});


// ==========================================================
// 💳 جلب سجل التحويلات مع بيانات الفاتورة والطبيب
// ==========================================================
app.get('/api/accounting/payments', requireAdmin, async (req, res) => {
  try {
    const doctorId = req.query.doctor_id
      ? Number(req.query.doctor_id)
      : null;

    if (
      doctorId !== null &&
      (!Number.isInteger(doctorId) || doctorId <= 0)
    ) {
      return res.status(400).json({
        success: false,
        error: 'رقم الطبيب غير صحيح'
      });
    }

    const result = await pool.query(`
      SELECT
        p.id AS payment_id,
        p.doctor_id,
        d.name AS doctor_name,

        p.amount AS actual_transfer_amount,
        p.payment_date,
        p.reference_number,
        p.notes AS payment_notes,
        p.status AS payment_status,
        p.created_at,
        p.recorded_by,

        i.id AS invoice_id,
        i.invoice_year,
        i.invoice_month,
        i.invoice_total,

        pa.allocated_amount

      FROM doctor_payments p

      INNER JOIN payment_allocations pa
        ON pa.payment_id = p.id

      INNER JOIN doctor_invoices i
        ON i.id = pa.invoice_id

      LEFT JOIN doctors d
        ON d.id = p.doctor_id

      WHERE
        ($1::INTEGER IS NULL OR p.doctor_id = $1)

      ORDER BY
        p.payment_date DESC,
        p.id DESC
    `, [doctorId]);

    return res.json({
      success: true,
      payments: result.rows
    });

  } catch (error) {
    console.error('خطأ جلب سجل التحويلات:', error.message);

    return res.status(500).json({
      success: false,
      error: 'حدث خطأ أثناء جلب سجل التحويلات'
    });
  }
});


// ==========================================================
// 📢 تكامل Facebook Pages عبر Meta Graph API (دكتور EG + العيادة)
// ==========================================================
// ملاحظة أمنية: تُقرأ جميع المفاتيح من متغيرات البيئة (.env) فقط ولا تُكتب داخل الكود.

const FB_GRAPH_VERSION = (process.env.FB_GRAPH_VERSION || 'v21.0').trim();
const FB_MIN_SCHEDULE_LEAD_SEC = 10 * 60; // Meta minimum: 10 minutes
const FB_MAX_SCHEDULE_LEAD_SEC = 30 * 24 * 60 * 60; // Meta maximum: 30 days
const FB_ADVISORY_LOCK_KEY = 789456123;

async function sendFacebookTelegramNotice(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chatId) return;
  try {
    await axios.post(
      `https://api.telegram.org/bot${token}/sendMessage`,
      { chat_id: chatId, text, disable_web_page_preview: true },
      { timeout: 10000 }
    );
  } catch (tgErr) {
    console.warn('⚠️ [FB Telegram] تعذر إرسال الإشعار:', tgErr.message);
  }
}

function getFacebookPageConfig(target) {
  const key = target === 'clinic' ? 'clinic' : target === 'doctoreg' ? 'doctoreg' : null;
  if (!key) return null;

  const pageId = key === 'clinic'
    ? (process.env.FB_CLINIC_PAGE_ID || '').trim()
    : (process.env.FB_DOCTOREG_PAGE_ID || '').trim();

  const accessToken = key === 'clinic'
    ? (process.env.FB_CLINIC_PAGE_TOKEN || '').trim()
    : (process.env.FB_DOCTOREG_PAGE_TOKEN || '').trim();

  const label = key === 'clinic'
    ? 'صفحة عيادة د. أيمن عجيب'
    : 'صفحة موقع دكتور EG';

  return {
    key,
    label,
    pageId,
    accessToken,
    configured: Boolean(pageId && accessToken)
  };
}

function parseScheduledUnixSeconds(input) {
  if (input === undefined || input === null || String(input).trim() === '') {
    return null;
  }

  let unixSec;
  if (typeof input === 'number' && Number.isFinite(input)) {
    unixSec = Math.floor(input > 1e12 ? input / 1000 : input);
  } else {
    const str = String(input).trim();
    if (/^\d+$/.test(str)) {
      const n = Number(str);
      unixSec = Math.floor(n > 1e12 ? n / 1000 : n);
    } else {
      const ms = Date.parse(str);
      if (Number.isNaN(ms)) {
        throw new Error('صيغة تاريخ الجدولة غير صحيحة (استخدم ISO مثل 2026-12-25T18:00:00+02:00)');
      }
      unixSec = Math.floor(ms / 1000);
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (unixSec < nowSec + FB_MIN_SCHEDULE_LEAD_SEC) {
    throw new Error('وقت الجدولة يجب أن يكون بعد 10 دقائق على الأقل من الآن');
  }
  if (unixSec > nowSec + FB_MAX_SCHEDULE_LEAD_SEC) {
    throw new Error('وقت الجدولة يجب ألا يتجاوز 30 يومًا من الآن (قيد Meta API)');
  }

  return unixSec;
}

function buildFacebookArticleMessage(article, target) {
  const articleUrl = `https://www.doctoreg.online/medical-articles/${encodeURIComponent(article.slug)}`;
  const bookingUrl = target === 'clinic'
    ? 'https://www.doctoreg.online/d/ayman'
    : (article.specialty
        ? `https://www.doctoreg.online/doctors/${encodeURIComponent(article.specialty.trim().replace(/\s+/g, '-'))}`
        : 'https://www.doctoreg.online/doctors');

  const lines = [
    `🩺 ${article.title}`,
    ''
  ];

  if (article.summary?.trim()) {
    lines.push(article.summary.trim(), '');
  }

  lines.push(`📖 اقرأ المقال كاملًا من هنا:\n${articleUrl}`, '');
  lines.push(
    target === 'clinic'
      ? `📅 لحجز كشف مع د. أيمن عجيب:\n${bookingUrl}`
      : `👨‍⚕️ لحجز موعد مع طبيب متخصص:\n${bookingUrl}`,
    ''
  );

  const hashtags = ['#دكتور_EG', '#صحتك_أهم', '#معلومات_طبية'];
  if (article.specialty?.trim()) {
    hashtags.push('#' + article.specialty.trim().replace(/\s+/g, '_'));
  }
  lines.push(hashtags.join(' '));
  lines.push('', '⚠️ هذا المحتوى للتوعية الصحية فقط ولا يغني عن استشارة الطبيب المختص.');

  return lines.join('\n');
}

async function publishToFacebookPage({ target, message, link = null, imageUrl = null, scheduledUnix = null, dryRun = false }) {
  const cfg = getFacebookPageConfig(target);
  if (!cfg) {
    const err = new Error('الصفحة المستهدفة غير صالحة (اختر doctoreg أو clinic)');
    err.statusCode = 400;
    throw err;
  }

  const cleanMessage = typeof message === 'string' ? message.trim() : '';
  if (!cleanMessage) {
    const err = new Error('نص المنشور مطلوب');
    err.statusCode = 400;
    throw err;
  }

  const usePhotoEndpoint = Boolean(imageUrl && /^https?:\/\//i.test(String(imageUrl).trim()));
  const edge = usePhotoEndpoint ? 'photos' : 'feed';
  const graphUrl = `https://graph.facebook.com/${FB_GRAPH_VERSION}/${encodeURIComponent(cfg.pageId || 'PAGE_ID_NOT_SET')}/${edge}`;

  const payload = usePhotoEndpoint
    ? {
        url: String(imageUrl).trim(),
        caption: cleanMessage
      }
    : {
        message: cleanMessage,
        ...(link && /^https?:\/\//i.test(String(link).trim()) ? { link: String(link).trim() } : {})
      };

  if (scheduledUnix !== null) {
    payload.published = false;
    payload.scheduled_publish_time = scheduledUnix;
  }

  if (dryRun) {
    return {
      dry_run: true,
      target: cfg.key,
      page_label: cfg.label,
      configured: cfg.configured,
      endpoint: graphUrl,
      mode: scheduledUnix !== null ? 'scheduled' : 'immediate',
      scheduled_iso: scheduledUnix !== null ? new Date(scheduledUnix * 1000).toISOString() : null,
      payload
    };
  }

 if (!cfg.configured) {
    const envPrefix = cfg.key === 'clinic' ? 'FB_CLINIC' : 'FB_DOCTOREG';
    const err = new Error(`إعدادات ${cfg.label} غير مكتملة. أضف ${envPrefix}_PAGE_ID و ${envPrefix}_PAGE_TOKEN في متغيرات البيئة.`);
    err.statusCode = 503;
    throw err;
  }

  // نستخدم توكن الصفحة الدائم (Never-Expiring Page Access Token) مباشرة من متغيرات البيئة
  const formParams = new URLSearchParams();
  Object.entries(payload).forEach(([k, v]) => formParams.append(k, String(v)));
  formParams.append('access_token', cfg.accessToken);

  try {
    const fbRes = await axios.post(graphUrl, formParams.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 20000
    });

    return {
      dry_run: false,
      target: cfg.key,
      page_label: cfg.label,
      mode: scheduledUnix !== null ? 'scheduled' : 'immediate',
      scheduled_iso: scheduledUnix !== null ? new Date(scheduledUnix * 1000).toISOString() : null,
      fb_post_id: fbRes.data?.post_id || fbRes.data?.id || null,
      fb_photo_id: usePhotoEndpoint ? (fbRes.data?.id || null) : null
    };
  } catch (apiErr) {
    // لا نطبع الـ access_token أو كامل تفاصيل الطلب في السجلات
    const metaError = apiErr.response?.data?.error;
    const safeMsg = metaError?.message || apiErr.message || 'فشل الاتصال بـ Meta Graph API';
    const err = new Error(`خطأ من فيسبوك: ${safeMsg}`);
    err.statusCode = apiErr.response?.status && apiErr.response.status >= 400 ? apiErr.response.status : 502;
    err.fbCode = metaError?.code || null;
    throw err;
  }
}

// 1) حالة ربط صفحات الفيسبوك (دون إرجاع أي مفاتيح سرية)
app.get('/api/admin/facebook/status', requireAdmin, (req, res) => {
  const doctoreg = getFacebookPageConfig('doctoreg');
  const clinic = getFacebookPageConfig('clinic');

  return res.json({
    success: true,
    graph_version: FB_GRAPH_VERSION,
    pages: {
      doctoreg: {
        label: doctoreg.label,
        configured: doctoreg.configured,
        page_id_set: Boolean(doctoreg.pageId),
        token_set: Boolean(doctoreg.accessToken)
      },
      clinic: {
        label: clinic.label,
        configured: clinic.configured,
        page_id_set: Boolean(clinic.pageId),
        token_set: Boolean(clinic.accessToken)
      }
    }
  });
});

// 2) نشر أو جدولة منشور مخصص على صفحة دكتور EG أو صفحة العيادة
app.post('/api/admin/facebook/publish', requireAdmin, async (req, res) => {
  try {
    const {
      target = 'doctoreg',
      message,
      link = null,
      image_url = null,
      scheduled_publish_time = null,
      dry_run = false
    } = req.body || {};

    let scheduledUnix = null;
    try {
      scheduledUnix = parseScheduledUnixSeconds(scheduled_publish_time);
    } catch (timeErr) {
      return res.status(400).json({ success: false, error: timeErr.message });
    }

    const result = await publishToFacebookPage({
      target,
      message,
      link,
      imageUrl: image_url,
      scheduledUnix,
      dryRun: Boolean(dry_run)
    });

    return res.json({
      success: true,
      result
    });
  } catch (error) {
    console.error('❌ خطأ نشر فيسبوك:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      error: error.message,
      fb_code: error.fbCode || null
    });
  }
});

// 3) نشر أو جدولة مقال محفوظ من قاعدة البيانات مباشرة على فيسبوك
app.post('/api/admin/facebook/publish-article/:id', requireAdmin, async (req, res) => {
  try {
    const articleId = Number(req.params.id);
    if (!Number.isSafeInteger(articleId) || articleId <= 0) {
      return res.status(400).json({ success: false, error: 'رقم المقال غير صحيح' });
    }

    const {
      target = 'doctoreg',
      custom_message = null,
      scheduled_publish_time = null,
      include_image = true,
      post_mode = 'photo',
      dry_run = false
    } = req.body || {};

    const dbRes = await pool.query(
      `SELECT id, title, slug, summary, specialty, image_url, status
       FROM medical_articles
       WHERE id = $1
       LIMIT 1`,
      [articleId]
    );

    if (dbRes.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'المقال غير موجود' });
    }

    const article = dbRes.rows[0];
    if (!dry_run && article.status !== 'published') {
      return res.status(400).json({
        success: false,
        error: 'لا يمكن نشر أو جدولة مقال مسودة (draft) فعليًا على فيسبوك لأن رابطه سيكون 404. انشر المقال على الموقع أولًا أو استخدم الاختبار (dry_run).'
      });
    }

    let scheduledUnix = null;
    try {
      scheduledUnix = parseScheduledUnixSeconds(scheduled_publish_time);
    } catch (timeErr) {
      return res.status(400).json({ success: false, error: timeErr.message });
    }

    const message = custom_message && String(custom_message).trim()
      ? String(custom_message).trim()
      : buildFacebookArticleMessage(article, target);

    const articleUrl = `https://www.doctoreg.online/medical-articles/${encodeURIComponent(article.slug)}`;
    const useLinkCard = post_mode === 'link';
    const imageUrl = !useLinkCard && include_image && article.image_url ? article.image_url : null;

    const result = await publishToFacebookPage({
      target,
      message,
      link: imageUrl ? null : articleUrl,
      imageUrl,
      scheduledUnix,
      dryRun: Boolean(dry_run)
    });

    // منع إعادة نشر نفس المقال تلقائيًا في نفس الليلة بعد نشره يدويًا
    if (!dry_run && scheduledUnix === null) {
      const fbPostId = result.fb_post_id || result.fb_photo_id || null;
      if (target === 'doctoreg') {
        try {
          await ensureFacebookAutoPublishSchema();
          await pool.query(
            `UPDATE medical_articles
             SET
               fb_auto_posted_at = NOW(),
               fb_auto_post_count = COALESCE(fb_auto_post_count, 0) + 1,
               fb_last_post_id = $2
             WHERE id = $1`,
            [article.id, fbPostId]
          );
          await pool.query(
            `INSERT INTO fb_scheduler_state (key, last_run_at, last_article_id)
             VALUES ('doctoreg_articles', NOW(), $1)
             ON CONFLICT (key)
             DO UPDATE SET
               last_run_at = EXCLUDED.last_run_at,
               last_article_id = EXCLUDED.last_article_id`,
            [article.id]
          );
        } catch (trackErr) {
          console.warn('⚠️ [FB Manual] تم النشر لكن تعذر تحديث سجل الجدولة:', trackErr.message);
        }
      } else if (target === 'clinic') {
        try {
          await ensureFacebookClinicAutoPublishSchema();
          await pool.query(
            `UPDATE medical_articles
             SET
               fb_clinic_auto_posted_at = NOW(),
               fb_clinic_auto_post_count = COALESCE(fb_clinic_auto_post_count, 0) + 1,
               fb_clinic_last_post_id = $2
             WHERE id = $1`,
            [article.id, fbPostId]
          );
          await pool.query(
            `INSERT INTO fb_scheduler_state (key, last_run_at, last_article_id)
             VALUES ('clinic_page', NOW(), $1)
             ON CONFLICT (key)
             DO UPDATE SET
               last_run_at = EXCLUDED.last_run_at,
               last_article_id = EXCLUDED.last_article_id`,
            [article.id]
          );
        } catch (trackErr) {
          console.warn('⚠️ [FB Clinic Manual] تم النشر لكن تعذر تحديث سجل جدولة العيادة:', trackErr.message);
        }
      }
    }

    return res.json({
      success: true,
      article: {
        id: article.id,
        title: article.title,
        slug: article.slug,
        status: article.status
      },
      message_preview: message,
      result
    });
  } catch (error) {
    console.error('❌ خطأ نشر مقال على فيسبوك:', error.message);
    return res.status(error.statusCode || 500).json({
      success: false,
      error: error.message,
      fb_code: error.fbCode || null
    });
  }
});

// ==========================================================
// 🤖 النشر التلقائي الدوري للمقالات على صفحة فيسبوك دكتور EG
// ==========================================================
let fbAutoPublishColumnsReady = false;
let fbAutoPublishRunning = false;

async function ensureFacebookAutoPublishSchema() {
  if (fbAutoPublishColumnsReady) return;
  await pool.query(`
    ALTER TABLE medical_articles
    ADD COLUMN IF NOT EXISTS fb_auto_posted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS fb_auto_post_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS fb_last_post_id TEXT,
    ADD COLUMN IF NOT EXISTS fb_skip_auto_post BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS fb_scheduler_state (
      key TEXT PRIMARY KEY,
      last_run_at TIMESTAMPTZ,
      last_article_id INTEGER
    )
  `);
  fbAutoPublishColumnsReady = true;
}

function getCairoClock(date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Cairo',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(date);

  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const dateStr = `${map.year}-${map.month}-${map.day}`;
  const hour = Number(map.hour === '24' ? 0 : map.hour);
  return { dateStr, hour };
}

function getCairoDaysDiff(fromDate, toDate = new Date()) {
  const fromStr = getCairoClock(new Date(fromDate)).dateStr;
  const toStr = getCairoClock(new Date(toDate)).dateStr;
  const fromMs = Date.parse(`${fromStr}T00:00:00Z`);
  const toMs = Date.parse(`${toStr}T00:00:00Z`);
  return Math.round((toMs - fromMs) / 86400000);
}

async function runFacebookAutoPublishCycle({ force = false, dryRun = false } = {}) {
  if (fbAutoPublishRunning) {
    return { skipped: true, reason: 'already_running' };
  }

  const cfg = getFacebookPageConfig('doctoreg');
  if (!cfg || !cfg.configured) {
    return { skipped: true, reason: 'facebook_not_configured' };
  }

  fbAutoPublishRunning = true;
  let lockClient = null;
  let lockAcquired = false;
  try {
    await ensureFacebookAutoPublishSchema();

    // قفل PostgreSQL لمنع تكرار النشر إذا عملت نسختان من السيرفر أثناء Deploy على Render
    if (!dryRun) {
      lockClient = await pool.connect();
      const lockRes = await lockClient.query(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [FB_ADVISORY_LOCK_KEY]
      );
      lockAcquired = Boolean(lockRes.rows[0]?.locked);
      if (!lockAcquired) {
        return { skipped: true, reason: 'locked_by_another_instance' };
      }
    }

    const targetCairoHour = Math.min(
      23,
      Math.max(0, Number(process.env.FB_AUTO_POST_CAIRO_HOUR || 20))
    );
    const cairoNow = getCairoClock(new Date());

    if (!force) {
      if (cairoNow.hour < targetCairoHour) {
        return { skipped: true, reason: 'before_target_hour', cairoHour: cairoNow.hour };
      }

      const stateRes = await pool.query(
        `SELECT last_run_at FROM fb_scheduler_state WHERE key = 'doctoreg_articles' LIMIT 1`
      );
      const lastRunAt = stateRes.rows[0]?.last_run_at || null;
      if (lastRunAt) {
        const daysSinceLast = getCairoDaysDiff(lastRunAt, new Date());
        if (daysSinceLast < 2) {
          return { skipped: true, reason: 'interval_not_reached', daysSinceLast };
        }
      }
    }

    // الأولوية للمقالات الجديدة غير المنشورة على فيسبوك أولاً، ثم الأقدم نشراً عند التكرار
    const nextRes = await pool.query(`
      SELECT
        id, title, slug, summary, specialty, image_url, status,
        published_at, created_at, fb_auto_posted_at, fb_auto_post_count
      FROM medical_articles
      WHERE status = 'published'
        AND COALESCE(fb_skip_auto_post, FALSE) = FALSE
      ORDER BY
        fb_auto_posted_at ASC NULLS FIRST,
        COALESCE(published_at, created_at) DESC,
        id DESC
      LIMIT 1
    `);

    if (nextRes.rows.length === 0) {
      return { skipped: true, reason: 'no_published_articles' };
    }

    const article = nextRes.rows[0];
    const message = buildFacebookArticleMessage(article, 'doctoreg');
    const articleUrl = `https://www.doctoreg.online/medical-articles/${encodeURIComponent(article.slug)}`;
    const imageUrl = article.image_url ? article.image_url : null;

    const result = await publishToFacebookPage({
      target: 'doctoreg',
      message,
      link: imageUrl ? null : articleUrl,
      imageUrl,
      dryRun: Boolean(dryRun)
    });

    if (!dryRun) {
      const fbPostId = result.fb_post_id || result.fb_photo_id || null;
      await pool.query(
        `UPDATE medical_articles
         SET
           fb_auto_posted_at = NOW(),
           fb_auto_post_count = COALESCE(fb_auto_post_count, 0) + 1,
           fb_last_post_id = $2
         WHERE id = $1`,
        [article.id, fbPostId]
      );

      await pool.query(
        `INSERT INTO fb_scheduler_state (key, last_run_at, last_article_id)
         VALUES ('doctoreg_articles', NOW(), $1)
         ON CONFLICT (key)
         DO UPDATE SET
           last_run_at = EXCLUDED.last_run_at,
           last_article_id = EXCLUDED.last_article_id`,
        [article.id]
      );

      console.log(`✅ [FB AutoPublish] تم نشر المقال #${article.id} (${article.title}) على صفحة دكتور EG`);
      await sendFacebookTelegramNotice(
        `✅ تم النشر التلقائي على صفحة دكتور EG\nالمقال: ${article.title}\nرقم المنشور: ${fbPostId || 'غير متاح'}\nالرابط: ${articleUrl}`
      );
    }

    return {
      skipped: false,
      dry_run: Boolean(dryRun),
      article: {
        id: article.id,
        title: article.title,
        slug: article.slug,
        was_new: !article.fb_auto_posted_at
      },
      result
    };
  } catch (err) {
    if (!dryRun) {
      await sendFacebookTelegramNotice(
        `❌ فشل النشر التلقائي على صفحة دكتور EG\nالسبب: ${err.message}`
      );
    }
    throw err;
  } finally {
    if (lockClient) {
      if (lockAcquired) {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [FB_ADVISORY_LOCK_KEY]).catch(() => {});
      }
      lockClient.release();
    }
    fbAutoPublishRunning = false;
  }
}

// تهيئة أعمدة وجدول النشر التلقائي عند بدء تشغيل السيرفر
ensureFacebookAutoPublishSchema().catch((err) => {
  console.error('⚠️ تعذر تهيئة جدول النشر التلقائي لفيسبوك:', err.message);
});

// فحص كل ساعة (الدقيقة 15) لضمان التنفيذ عند الساعة 8 مساءً بتوقيت القاهرة يوم بعد يوم
cron.schedule('15 * * * *', async () => {
  try {
    await runFacebookAutoPublishCycle();
  } catch (err) {
    console.error('❌ [FB AutoPublish] خطأ أثناء النشر التلقائي:', err.message);
  }
});

// فحص حالة جدول النشر التلقائي والمقال التالي في الدور (للأدمن)
app.get('/api/admin/facebook/auto-publish/status', requireAdmin, async (req, res) => {
  try {
    await ensureFacebookAutoPublishSchema();
    const cfg = getFacebookPageConfig('doctoreg');
    const [stateRes, countsRes, nextRes] = await Promise.all([
      pool.query(`SELECT last_run_at, last_article_id FROM fb_scheduler_state WHERE key = 'doctoreg_articles' LIMIT 1`),
      pool.query(`
        SELECT
          COUNT(*) FILTER (WHERE status = 'published' AND COALESCE(fb_skip_auto_post, FALSE) = FALSE)::int AS total_published,
          COUNT(*) FILTER (WHERE status = 'published' AND COALESCE(fb_skip_auto_post, FALSE) = FALSE AND fb_auto_posted_at IS NULL)::int AS never_posted_count
        FROM medical_articles
      `),
      pool.query(`
        SELECT id, title, slug, fb_auto_posted_at, fb_auto_post_count
        FROM medical_articles
        WHERE status = 'published'
          AND COALESCE(fb_skip_auto_post, FALSE) = FALSE
        ORDER BY fb_auto_posted_at ASC NULLS FIRST, COALESCE(published_at, created_at) DESC, id DESC
        LIMIT 1
      `)
    ]);

    return res.json({
      success: true,
      configured: Boolean(cfg?.configured),
      last_run_at: stateRes.rows[0]?.last_run_at || null,
      last_article_id: stateRes.rows[0]?.last_article_id || null,
      counts: countsRes.rows[0] || { total_published: 0, never_posted_count: 0 },
      next_article: nextRes.rows[0] || null
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// تشغيل دورة نشر يدوياً أو تجريبياً (للأدمن)
app.post('/api/admin/facebook/auto-publish/run-now', requireAdmin, async (req, res) => {
  try {
    const { dry_run = false, force = true } = req.body || {};
    const outcome = await runFacebookAutoPublishCycle({
      force: Boolean(force),
      dryRun: Boolean(dry_run)
    });
    return res.json({ success: true, ...outcome });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

// ==========================================================
// 🏥 النشر التلقائي الدوري لصفحة العيادة الشخصية (د. أيمن عجيب)
// يجمع بين مقالات المخ والأعصاب (neuro) وبوستات العيادة التوعوية
// الموعد الافتراضي: كل يومين الساعة 9:00 مساءً بتوقيت القاهرة
// ==========================================================
const FB_CLINIC_ADVISORY_LOCK_KEY = 789456124;
let fbClinicAutoPublishSchemaReady = false;
let fbClinicAutoPublishRunning = false;

async function ensureFacebookClinicAutoPublishSchema() {
  if (fbClinicAutoPublishSchemaReady) return;
  await ensureFacebookAutoPublishSchema();
  await pool.query(`
    ALTER TABLE medical_articles
    ADD COLUMN IF NOT EXISTS fb_clinic_auto_posted_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS fb_clinic_auto_post_count INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN IF NOT EXISTS fb_clinic_last_post_id TEXT,
    ADD COLUMN IF NOT EXISTS fb_clinic_skip_auto_post BOOLEAN NOT NULL DEFAULT FALSE
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS fb_clinic_post_history (
      post_key TEXT PRIMARY KEY,
      topic TEXT,
      posted_at TIMESTAMPTZ,
      post_count INTEGER NOT NULL DEFAULT 0,
      last_fb_post_id TEXT
    )
  `);
  fbClinicAutoPublishSchemaReady = true;
}

function loadClinicTipPosts() {
  const candidates = [
    path.join(__dirname, 'clinic-facebook-posts.json'),
    path.join(__dirname, '..', 'social-media', 'clinic-facebook-posts.json')
  ];
  for (const filePath of candidates) {
    if (fs.existsSync(filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (Array.isArray(raw)) {
          return raw.filter((p) => p && p.id && p.message && String(p.message).trim());
        }
      } catch (err) {
        console.warn(`⚠️ [FB Clinic] تعذر قراءة ملف بوستات العيادة (${filePath}):`, err.message);
      }
    }
  }
  return [];
}

async function getClinicQueueSnapshot() {
  await ensureFacebookClinicAutoPublishSchema();

  const [neuroRes, historyRes] = await Promise.all([
    pool.query(`
      SELECT
        id, title, slug, summary, specialty, image_url, status,
        published_at, created_at,
        fb_clinic_auto_posted_at, fb_clinic_auto_post_count
      FROM medical_articles
      WHERE status = 'published'
        AND article_type = 'neuro'
        AND COALESCE(fb_clinic_skip_auto_post, FALSE) = FALSE
      ORDER BY
        fb_clinic_auto_posted_at ASC NULLS FIRST,
        COALESCE(published_at, created_at) DESC,
        id DESC
    `),
    pool.query(`
      SELECT post_key, posted_at, post_count
      FROM fb_clinic_post_history
    `)
  ]);

  const neuroArticles = neuroRes.rows;
  const historyMap = new Map(historyRes.rows.map((r) => [r.post_key, r]));
  const tipPosts = loadClinicTipPosts().map((p) => {
    const h = historyMap.get(p.id);
    return {
      ...p,
      posted_at: h?.posted_at || null,
      post_count: h?.post_count || 0
    };
  });

  // 1) الأولوية لمقالات المخ والأعصاب الجديدة التي لم تُنشر بعد على صفحة العيادة
  const unpostedNeuro = neuroArticles.find((a) => !a.fb_clinic_auto_posted_at);
  // 2) بعدها بوستات العيادة التوعوية التي لم تُنشر بعد
  const unpostedTip = tipPosts.find((p) => !p.posted_at);

  let nextItem = null;
  if (unpostedNeuro) {
    nextItem = { kind: 'neuro_article', item: unpostedNeuro, was_new: true };
  } else if (unpostedTip) {
    nextItem = { kind: 'clinic_tip', item: unpostedTip, was_new: true };
  } else {
    // 3) إعادة تدوير الأقدم نشرًا باستمرار (Evergreen)
    const allCandidates = [
      ...neuroArticles.map((a) => ({
        kind: 'neuro_article',
        item: a,
        was_new: false,
        ts: a.fb_clinic_auto_posted_at ? new Date(a.fb_clinic_auto_posted_at).getTime() : 0
      })),
      ...tipPosts.map((p) => ({
        kind: 'clinic_tip',
        item: p,
        was_new: false,
        ts: p.posted_at ? new Date(p.posted_at).getTime() : 0
      }))
    ];
    allCandidates.sort((a, b) => a.ts - b.ts);
    if (allCandidates.length > 0) {
      const chosen = allCandidates[0];
      nextItem = { kind: chosen.kind, item: chosen.item, was_new: false };
    }
  }

  return {
    counts: {
      neuro_total: neuroArticles.length,
      neuro_never_posted: neuroArticles.filter((a) => !a.fb_clinic_auto_posted_at).length,
      clinic_tips_total: tipPosts.length,
      clinic_tips_never_posted: tipPosts.filter((p) => !p.posted_at).length
    },
    nextItem
  };
}

async function runFacebookClinicAutoPublishCycle({ force = false, dryRun = false } = {}) {
  if (fbClinicAutoPublishRunning) {
    return { skipped: true, reason: 'already_running' };
  }

  const cfg = getFacebookPageConfig('clinic');
  if (!cfg || !cfg.configured) {
    return { skipped: true, reason: 'clinic_facebook_not_configured' };
  }

  fbClinicAutoPublishRunning = true;
  let lockClient = null;
  let lockAcquired = false;
  try {
    await ensureFacebookClinicAutoPublishSchema();

    if (!dryRun) {
      lockClient = await pool.connect();
      const lockRes = await lockClient.query(
        'SELECT pg_try_advisory_lock($1) AS locked',
        [FB_CLINIC_ADVISORY_LOCK_KEY]
      );
      lockAcquired = Boolean(lockRes.rows[0]?.locked);
      if (!lockAcquired) {
        return { skipped: true, reason: 'locked_by_another_instance' };
      }
    }

    const targetCairoHour = Math.min(
      23,
      Math.max(0, Number(process.env.FB_CLINIC_AUTO_POST_CAIRO_HOUR || 21))
    );
    const intervalDays = Math.max(
      1,
      Number(process.env.FB_CLINIC_AUTO_POST_INTERVAL_DAYS || 2)
    );
    const cairoNow = getCairoClock(new Date());

    if (!force) {
      if (cairoNow.hour < targetCairoHour) {
        return { skipped: true, reason: 'before_target_hour', cairoHour: cairoNow.hour };
      }

      const stateRes = await pool.query(
        `SELECT last_run_at FROM fb_scheduler_state WHERE key = 'clinic_page' LIMIT 1`
      );
      const lastRunAt = stateRes.rows[0]?.last_run_at || null;
      if (lastRunAt) {
        const daysSinceLast = getCairoDaysDiff(lastRunAt, new Date());
        if (daysSinceLast < intervalDays) {
          return { skipped: true, reason: 'interval_not_reached', daysSinceLast, intervalDays };
        }
      }
    }

    const { nextItem } = await getClinicQueueSnapshot();
    if (!nextItem) {
      return { skipped: true, reason: 'no_clinic_content_available' };
    }

    let message;
    let link = null;
    let imageUrl = null;
    let titleLabel;
    let refId = null;

    if (nextItem.kind === 'neuro_article') {
      const article = nextItem.item;
      titleLabel = article.title;
      refId = article.id;
      message = buildFacebookArticleMessage(article, 'clinic');
      const articleUrl = `https://www.doctoreg.online/medical-articles/${encodeURIComponent(article.slug)}`;
      imageUrl = article.image_url ? article.image_url : null;
      link = imageUrl ? null : articleUrl;
    } else {
      const tip = nextItem.item;
      titleLabel = tip.topic || tip.id;
      message = String(tip.message).trim();
      imageUrl = tip.image_url && /^https?:\/\//i.test(tip.image_url) ? tip.image_url : null;
      link = imageUrl ? null : (tip.link || 'https://www.doctoreg.online/d/ayman');
    }

    const result = await publishToFacebookPage({
      target: 'clinic',
      message,
      link,
      imageUrl,
      dryRun: Boolean(dryRun)
    });

    if (!dryRun) {
      const fbPostId = result.fb_post_id || result.fb_photo_id || null;

      if (nextItem.kind === 'neuro_article') {
        await pool.query(
          `UPDATE medical_articles
           SET
             fb_clinic_auto_posted_at = NOW(),
             fb_clinic_auto_post_count = COALESCE(fb_clinic_auto_post_count, 0) + 1,
             fb_clinic_last_post_id = $2
           WHERE id = $1`,
          [nextItem.item.id, fbPostId]
        );
      } else {
        await pool.query(
          `INSERT INTO fb_clinic_post_history (post_key, topic, posted_at, post_count, last_fb_post_id)
           VALUES ($1, $2, NOW(), 1, $3)
           ON CONFLICT (post_key)
           DO UPDATE SET
             topic = EXCLUDED.topic,
             posted_at = NOW(),
             post_count = fb_clinic_post_history.post_count + 1,
             last_fb_post_id = EXCLUDED.last_fb_post_id`,
          [nextItem.item.id, titleLabel, fbPostId]
        );
      }

      await pool.query(
        `INSERT INTO fb_scheduler_state (key, last_run_at, last_article_id)
         VALUES ('clinic_page', NOW(), $1)
         ON CONFLICT (key)
         DO UPDATE SET
           last_run_at = EXCLUDED.last_run_at,
           last_article_id = EXCLUDED.last_article_id`,
        [refId]
      );

      console.log(`✅ [FB Clinic AutoPublish] تم نشر (${nextItem.kind}: ${titleLabel}) على صفحة العيادة`);
      await sendFacebookTelegramNotice(
        `✅ تم النشر التلقائي على صفحة عيادة د. أيمن عجيب\nالنوع: ${nextItem.kind === 'neuro_article' ? 'مقال مخ وأعصاب' : 'بوست توعوي للعيادة'}\nالعنوان: ${titleLabel}\nرقم المنشور: ${fbPostId || 'غير متاح'}`
      );
    }

    return {
      skipped: false,
      dry_run: Boolean(dryRun),
      kind: nextItem.kind,
      title: titleLabel,
      was_new: nextItem.was_new,
      message_preview: message,
      result
    };
  } catch (err) {
    if (!dryRun) {
      await sendFacebookTelegramNotice(
        `❌ فشل النشر التلقائي على صفحة عيادة د. أيمن عجيب\nالسبب: ${err.message}`
      );
    }
    throw err;
  } finally {
    if (lockClient) {
      if (lockAcquired) {
        await lockClient.query('SELECT pg_advisory_unlock($1)', [FB_CLINIC_ADVISORY_LOCK_KEY]).catch(() => {});
      }
      lockClient.release();
    }
    fbClinicAutoPublishRunning = false;
  }
}

// تهيئة جداول وأعمدة النشر التلقائي لصفحة العيادة عند بدء التشغيل
ensureFacebookClinicAutoPublishSchema().catch((err) => {
  console.error('⚠️ تعذر تهيئة جدول النشر التلقائي لصفحة العيادة:', err.message);
});

// فحص كل ساعة (الدقيقة 35) لضمان التنفيذ عند الساعة 9 مساءً بتوقيت القاهرة كل يومين
cron.schedule('35 * * * *', async () => {
  try {
    await runFacebookClinicAutoPublishCycle();
  } catch (err) {
    console.error('❌ [FB Clinic AutoPublish] خطأ أثناء النشر التلقائي:', err.message);
  }
});

// حالة جدول النشر التلقائي لصفحة العيادة والمنشور التالي في الدور
app.get('/api/admin/facebook/clinic-auto-publish/status', requireAdmin, async (req, res) => {
  try {
    await ensureFacebookClinicAutoPublishSchema();
    const cfg = getFacebookPageConfig('clinic');
    const [stateRes, snapshot] = await Promise.all([
      pool.query(`SELECT last_run_at, last_article_id FROM fb_scheduler_state WHERE key = 'clinic_page' LIMIT 1`),
      getClinicQueueSnapshot()
    ]);

    const next = snapshot.nextItem;
    return res.json({
      success: true,
      configured: Boolean(cfg?.configured),
      cairo_hour: Math.min(23, Math.max(0, Number(process.env.FB_CLINIC_AUTO_POST_CAIRO_HOUR || 21))),
      interval_days: Math.max(1, Number(process.env.FB_CLINIC_AUTO_POST_INTERVAL_DAYS || 2)),
      last_run_at: stateRes.rows[0]?.last_run_at || null,
      last_article_id: stateRes.rows[0]?.last_article_id || null,
      counts: snapshot.counts,
      next_item: next
        ? {
            kind: next.kind,
            title: next.kind === 'neuro_article' ? next.item.title : (next.item.topic || next.item.id),
            id: next.item.id,
            was_new: next.was_new
          }
        : null
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

// تشغيل دورة نشر العيادة يدويًا أو تجريبيًا (للأدمن)
app.post('/api/admin/facebook/clinic-auto-publish/run-now', requireAdmin, async (req, res) => {
  try {
    const { dry_run = false, force = true } = req.body || {};
    const outcome = await runFacebookClinicAutoPublishCycle({
      force: Boolean(force),
      dryRun: Boolean(dry_run)
    });
    return res.json({ success: true, ...outcome });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

app.listen(PORT, () => {
    console.log(`
    🚀 ==========================================
    ✅ السيرفر شغال بنجاح على بورت ${PORT}
    📸 نظام رفع الصور مفعل
    🛡️ الاتصال بـ PostgreSQL السحابي جاهز
    =============================================
    `);
});