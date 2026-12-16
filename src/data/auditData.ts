import type { AuditFinding, RequirementRow } from '../types';

export const REQUIREMENTS_MATRIX: RequirementRow[] = [
  {
    requirement: 'رابط فيديو مباشر يعرض خيارين: تحميل أو مشاهدة',
    originalStatus: 'partial',
    originalNote: 'موجود، لكنه يتعطل عند وجود رموز مثل _ أو * في العنوان أو داخل المجموعات.',
    currentNote: 'مُنفّذ مع تهريب HTML تلقائي، ودعم خاص للمحادثات الخاصة والمجموعات.',
  },
  {
    requirement: 'المشاهدة تبث الفيديو وتعرضه مباشرة',
    originalStatus: 'partial',
    originalNote: 'يعمل لـ MP4 البسيط فقط؛ يفشل مع بث m3u8/HLS ومع الروابط المحمية بـ CORS أو Referer.',
    currentNote: 'مشغل فعلي يدعم HLS عبر hls.js مع وكيل بث يدعم Range والتقديم والترجيع تلقائياً.',
  },
  {
    requirement: 'رابط موقع متعدد الفيديوهات يعرض قائمة قابلة للتصفح',
    originalStatus: 'fail',
    originalNote: 'يقتطع أول 25 فيديو فقط دون تقسيم صفحات، ولا يوجد زر «رجوع للقائمة» بعد اختيار فيديو.',
    currentNote: 'قائمة حتى 150 فيديو مع تقسيم صفحات (السابق / التالي)، بحث في الويب، وزر رجوع يحفظ الصفحة.',
  },
  {
    requirement: 'التحميل بخيارين فقط: متوسط الجودة أو عالي الجودة',
    originalStatus: 'pass',
    originalNote: 'محصور فعلاً في medium (480p) و high (1080p)، لكنه لم يذكر ضرورة تثبيت ffmpeg.',
    currentNote: 'محصور بدقة في متوسطة (حتى 480p) وعالية (حتى 1080p) فقط مع تحويل ffmpeg للروابط المباشرة.',
  },
  {
    requirement: 'قبول أي رابط HTTP/HTTPS من أي موقع',
    originalStatus: 'partial',
    originalNote: 'ينهار المعالج وتبقى رسالة الانتظار معلّقة إذا أعاد الموقع 403 أو 404 أو انتهت المهلة.',
    currentNote: 'محرك هجين من 4 مراحل مع معالجة كاملة للأخطاء وفتح الصفحة كمتصفح دائماً دون توقف.',
  },
  {
    requirement: 'تنقية وإصلاح الأسماء والأخطاء الإملائية (clean_and_fix_query)',
    originalStatus: 'pass',
    originalNote: 'أُضيف في التحديث الثاني مع NFKC وإزالة الرموز وقاموس التصحيحات وتقليل تكرار الحروف.',
    currentNote: 'مُطبّق بالكامل في الخادم والبوت والويب ونسخة Python (فلم→فيلم، مترجمم→مترجم، مسلسسل→مسلسل، موسم→سيزون، إلخ) مع عرض الاسم بعد الإصلاح.',
  },
  {
    requirement: 'البحث الشامل بالاسم وداخل موقع محدد + فتح الدومين المباشر',
    originalStatus: 'partial',
    originalNote: 'اعتمد كود التحديث على DDGS فقط مع ytsearch15، لكن html/text في DDG قد يتعرض لحجب 202 على خوادم السحابة.',
    currentNote: 'يدعم البحث الشامل (فيديو DuckDuckGo + بحث ويب + ytsearch15)، والبحث داخل موقع (site: / | / رابط + نص)، وفتح الدومينات (مثل vimeo.com) مع زر «فتح وتصفح الموقع بالكامل».',
  },
  {
    requirement: 'أولوية النسخ المترجمة تلقائياً (prefer_translated)',
    originalStatus: 'partial',
    originalNote: 'المطابقة الحرفية لـ ar أو sub كانت تُصنّف كلمات مثل car أو subscribe خطأً كمترجمة.',
    currentNote: 'مُفعّل افتراضياً وقابل للتبديل (/translated وزر مباشر)، مع مطابقة حدود الكلمات للرموز الإنجليزية وفحص الترجمات المدمجة والوصف.',
  },
  {
    requirement: 'وضع الخصوصية، توجيه البروكسي، وقراءة الإعدادات من ملف .env',
    originalStatus: 'fail',
    originalNote: 'لم يتضمن الكود وسيطاً للصور أو MP4 أو دعماً لبروكسي خارجي أو قائمة مستخدمين مسموحين أو تحميل .env تلقائياً.',
    currentNote: 'يمرّر البحث والصور المصغّرة وبث MP4/HLS والتحميل عبر وسيط الخادم مع دعم HTTP/HTTPS/SOCKS4/5/5h وتبديل تلقائي عند التعطل، وحماية قائمة تيليجرام ورمز دخول اختياري، وقراءة .env تلقائياً دون أي أسرار ثابتة في الكود.',
  },
];

export const AUDIT_FINDINGS: AuditFinding[] = [
  {
    id: 'token-exposure',
    severity: 'critical',
    category: 'الأمان والتهيئة',
    location: 'BOT_TOKEN / BASE_URL',
    title: 'تعريض التوكن الحقيقي ووضع قيم ثابتة داخل الكود',
    problem:
      'تم لصق توكن البوت الحقيقي في نص الرسالة مباشرة، كما يعتمد الكود على نص ثابت بدل قراءته من متغيرات البيئة، ومعه رابط BASE_URL وهمي (your-app-name.onrender.com) يجعل زر المشاهدة معطلاً تماماً.',
    fix: 'يجب إلغاء التوكن القديم فوراً عبر @BotFather باستخدام الأمر /revoke ثم حفظ التوكن الجديد في المتغيرات السرية فقط. في التنفيذ الفعلي يُقرأ التوكن ورابط التطبيق من الخادم حصراً ولا يُحفظ في أي ملف.',
  },
  {
    id: 'markdown-crash',
    severity: 'critical',
    category: 'ثبات البوت',
    location: 'start() / handle_url() / show_video_options()',
    title: 'استخدام Markdown القديم يكسر الرسائل عند أي عنوان فيه رموز',
    problem:
      'استخدام parse_mode="Markdown" يتسبب في خطأ من تيليجرام فور احتواء عنوان أي فيديو على شرطة سفلية (_) أو نجمة (*) أو قوس مربع ([)، كما أن دالة start كتبت **نص** بدون تمرير parse_mode فتظهر النجمات كنص خام.',
    fix: 'التحويل الكامل إلى parse_mode="HTML" مع تمرير جميع العناوين والروابط ورسائل الخطأ عبر دالة تهريب للنصوص (escapeHtml / html.escape).',
  },
  {
    id: 'unhandled-scrape',
    severity: 'critical',
    category: 'معالجة الأخطاء',
    location: 'scrape_page_videos() / handle_url()',
    title: 'انهيار المعالج وبقاء رسالة «جاري فحص الرابط» معلّقة',
    problem:
      'تستدعي handle_url الدالة extract_any_url بدون try/except. وعندما يفشل yt-dlp ثم يرجع الموقع خطأ 403 أو 404 أو تنتهي المهلة، يرفع resp.raise_for_status() استثناءً غير معالج فيتوقف البوت دون حتى إظهار خيار فتح الرابط.',
    fix: 'تغليف جميع مراحل الفحص بمعالجة أخطاء منظمة وتحديث رسالة الحالة دائماً، مع الانتقال السلس لخيار فتح الرابط في المتصفح عند تعذر القراءة التلقائية.',
  },
  {
    id: 'no-hls-support',
    severity: 'critical',
    category: 'المشغل والبث',
    location: 'PLAYER_HTML (<video>)',
    title: 'عدم تشغيل روابط البث المباشر .m3u8 (HLS) في أغلب المتصفحات',
    problem:
      'الكود يستخرج روابط .m3u8 لكنه يضعها مباشرة داخل وسم <video src="...">، بينما لا تدعم متصفحات Chrome وAndroid ونسخة سطح المكتب من تيليجرام تشغيل HLS مباشرة بدون مكتبة مساعدة، كما يمنع العديد من المواقع التشغيل بدون Referer.',
    fix: 'دمج مكتبة hls.js في المشغل المصغر مع دعم وكيل بث آمن على الخادم يدعم طلبات Range (التقديم والترجيع) ويعيد كتابة مقاطع قوائم m3u8 بروابط موقّعة مؤقتة.',
  },
  {
    id: 'no-pagination',
    severity: 'critical',
    category: 'مطابقة المطلوب',
    location: 'handle_url() / show_video_options()',
    title: 'غياب التصفح بالصفحات وعدم وجود زر «رجوع للقائمة»',
    problem:
      'المطلوب هو تصفح القائمة والتنقل فيها بحرية، لكن الكود يكتفي بأول 25 فيديو فقط ويحذف الباقي، وعند الضغط على فيديو يتم مسح القائمة بدون زر رجوع، ما يجبر المستخدم على إعادة إرسال الرابط كل مرة.',
    fix: 'تخزين القائمة الكاملة (حتى 150 فيديو) وعرضها مقسمة إلى صفحات (8 فيديوهات لكل صفحة في تيليجرام و12 في الويب) مع أزرار السابق/التالي وزر «العودة إلى القائمة» الذي يعيدك لنفس الصفحة.',
  },
  {
    id: 'blocking-loop',
    severity: 'critical',
    category: 'الأداء والتزامن',
    location: 'extract_any_url() / download_video_file()',
    title: 'تجميد البوت بالكامل أثناء الفحص أو التحميل',
    problem:
      'تعمل مكتبة python-telegram-bot 21 بأسلوب غير متزامن (asyncio)، لكن الكود يستدعي yt-dlp وrequests بشكل متزامن مباشر داخل دوال async، ما يجمّد البوت لجميع المستخدمين طوال مدة أي تحميل.',
    fix: 'في الخادم الفعلي (Node/TypeScript) تعمل جميع عمليات التشغيل والشبكة بشكل غير متزامن مع سقف 6 تحميلات متزامنة. وفي النسخة المصححة بلغة Python تم نقلها عبر asyncio.to_thread.',
  },
  {
    id: 'internal-network-safety',
    severity: 'critical',
    category: 'حماية الخادم',
    location: 'scrape_page_videos() / yt-dlp options',
    title: 'السماح بفحص عناوين الشبكة الداخلية وتعطيل التحقق من الشهادات',
    problem:
      'يجلب الخادم أي رابط يرسله المستخدم مباشرة دون رفض العناوين المحلية أو الخاصة (مثل localhost و127.0.0.1 وعناوين بيانات الخادم السحابي 169.254.169.254)، كما يمرر nocheckcertificate: True ما يعطّل فحص شهادات الأمان HTTPS.',
    fix: 'التحقق من صيغة الرابط وحل عنوان النطاق ورفض كافة العناوين الخاصة والمحلية عند كل طلب وكل إعادة توجيه (بحد أقصى 5)، وتقييد بروتوكولات yt-dlp إلى http/https/m3u8 مع إبقاء فحص الشهادات مفعلاً.',
  },
  {
    id: 'webapp-in-groups',
    severity: 'medium',
    category: 'توافق تيليجرام',
    location: 'WebAppInfo في الأزرار المضمّنة',
    title: 'رفض زر WebAppInfo عند استخدام البوت داخل المجموعات',
    problem:
      'لا يسمح تيليجرام بأزرار web_app داخل لوحات المفاتيح المضمّنة في المجموعات أو القنوات (تعمل فقط في المحادثات الخاصة)، وإرسالها في مجموعة يرجع خطأً فورياً.',
    fix: 'فحص نوع المحادثة تلقائياً: استخدام web_app في المحادثة الخاصة، والتحويل تلقائياً إلى زر رابط عادي (url) في المجموعات والقنوات.',
  },
  {
    id: 'file-collision-leak',
    severity: 'medium',
    category: 'إدارة الملفات والذاكرة',
    location: 'URL_CACHE / downloads/%(id)s / open()',
    title: 'تراكم الذاكرة وتصادم أسماء الملفات وترك الملف مفتوحاً',
    problem:
      'القاموس URL_CACHE ينمو بلا حد أو مدة انتهاء، واستخدام اسم %(id)s.%(ext)s يسبب تصادماً إذا حمّل مستخدمان نفس الفيديو معاً، وفتح الملف عبر open() بدون with يترك المقبض مفتوحاً.',
    fix: 'ذاكرة مؤقتة بسقف أقصى ومدة انتهاء 30 دقيقة، ومجلد مؤقت مستقل بمعرّف UUID لكل عملية تحميل يُحذف تلقائياً داخل finally بعد إغلاق الملف.',
  },
  {
    id: 'flat-playlist-urls',
    severity: 'medium',
    category: 'دقة الاستخراج',
    location: 'extract_flat="in_playlist" / scrape_page_videos()',
    title: 'الروابط النسبية في القوائم وعدم قراءة وسوم OpenGraph وJSON-LD',
    problem:
      'مع extract_flat قد يرجع yt-dlp معرّف الفيديو فقط (مثل dQw4w9WgXcQ) بدل الرابط الكامل. كما أغفل فاحص HTML وسوم og:video وبيانات JSON-LD وإطارات iframe المضمّنة والروابط ذات الشرطات المائلة المهربة داخل JSON.',
    fix: 'تطبيع معرّفات القوائم إلى روابط كاملة صحيحة، وتوسيع الفاحص ليشمل OpenGraph وTwitter stream وJSON-LD (VideoObject) ووسوم iframe المعروفة وفك تهريب \\/ قبل البحث.',
  },
  {
    id: 'ffmpeg-and-size',
    severity: 'medium',
    category: 'جودة التحميل',
    location: 'download_video_file()',
    title: 'الحاجة إلى ffmpeg والتعامل مع حد 50 MB في تيليجرام',
    problem:
      'دمج مسار الفيديو مع الصوت يتطلب تثبيت ffmpeg (لم يُذكر في خطوات النشر). كما أن اختيار 1080p يتجاوز حد 50 MB كثيراً دون تقديم بديل تحميل مباشر عبر المتصفح.',
    fix: 'التحقق من وجود ffmpeg تلقائياً واستخدامه لدمج المسارات وتصغير الروابط المباشرة إلى 480p عند اختيار الجودة المتوسطة. وإذا تجاوز الملف 49 MB في تيليجرام يظهر زر تحميل مباشر عبر المتصفح.',
  },
  {
    id: 'pass-hybrid',
    severity: 'pass',
    category: 'البنية العامة',
    location: 'extract_any_url()',
    title: 'فكرة المحرك الهجين مطابقة للمطلوب',
    problem: 'الجمع بين yt-dlp للمنصات المدعومة ثم فحص HTML المباشر ثم خيار فتح الصفحة كمتصفح هو الاختيار المعماري الصحيح.',
    fix: 'تم الإبقاء على نفس المبدأ وتعزيزه بمرحلة سريعة لملفات الفيديو المباشرة ومعالجة آمنة لجميع المسارات.',
  },
  {
    id: 'pass-two-qualities',
    severity: 'pass',
    category: 'مطابقة المطلوب',
    location: 'dl_menu / download_video_file()',
    title: 'حصر التحميل في جودتين فقط (متوسطة وعالية)',
    problem: 'التزم الكود المرسل بالشرط الدقيق بعرض خياري الجودة المتوسطة والعالية فقط دون إضافة خيارات زائدة.',
    fix: 'تم الحفاظ على هذا الشرط الصارم في الواجهة، وفي المشغل المصغر، وفي بوت تيليجرام، وفي التحقق البرمجي على الخادم.',
  },
  {
    id: 'pass-direct-options',
    severity: 'pass',
    category: 'تجربة المستخدم',
    location: 'show_video_options()',
    title: 'وضوح تدفق المشاهدة والتحميل للفيديو الواحد',
    problem: 'عرض زرين أساسيين (مشاهدة وتحميل) فور التعرف على رابط فيديو واحد يطابق الوصف المطلوب مباشرة.',
    fix: 'تم اعتماده في كل من البوت وتطبيق الويب مع إضافة خيار الرجوع للقائمة عند القدوم من صفحة متعددة الفيديوهات.',
  },
];

export const FIXED_REQUIREMENTS_TXT = `python-telegram-bot==21.6
python-dotenv==1.0.1
yt-dlp>=2025.1.15
flask==3.1.0
waitress==3.0.2
requests==2.32.3
PySocks==1.7.1
beautifulsoup4==4.12.3
duckduckgo-search>=7.0.0
`;

export const FIXED_DOCKERFILE = `FROM python:3.11-slim

# تثبيت ffmpeg الضروري لدمج الفيديو والصوت وضبط الجودة المتوسطة
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg \\
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY bot.py .

# تأكد من ضبط BOT_TOKEN و BASE_URL من لوحة المتغيرات السرية في الاستضافة
ENV PORT=8080
CMD ["python", "bot.py"]
`;

export { FIXED_BOT_PY } from './fixedBotPy';
